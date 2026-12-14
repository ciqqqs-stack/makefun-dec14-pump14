// Pump.fun 6H Paper Sprint (Dec 14) — selective momentum, capital first.
//
// Why this shape
// --------------
// Qualification needs net PnL > 0 after every fee, and ranking is raw net
// PnL on a future 6-hour window nobody has seen. That combination punishes
// gambling and rewards a repeatable edge with bounded losses:
//
//   * A fresh bonding curve starts with ~30 SOL of virtual reserve, so a
//     coin entered while its *real* reserve is still 1–7 SOL has a
//     mechanical floor not far below entry (price can only fall back
//     toward launch), while the upside is a multiple if buyers keep
//     coming. Entering late, after the reserve has run up, flips that
//     asymmetry — so late entries are refused however hot the flow looks.
//   * Fees are ~125 bps per side plus a fixed per-order charge, so churn
//     is a slow bleed. Positions are built in at most a handful of slices
//     (the harness caps each buy at 1% of real reserve), winners are not
//     scalped, and there is no re-entry into a mint once traded.
//   * Most launches die. The entry filter therefore demands evidence, not
//     hope: broad participation (>= 7 distinct buyers, no whale over 45%
//     of buy volume), buy-dominated flow that is accelerating rather than
//     fading, real net SOL inflow in the last ~120 slots, a price that
//     has lifted off launch but is neither vertical (>2.1x) nor already
//     retracing hard from its peak, and a creator who has not sold.
//   * Exits protect the qualifying bar first: creator sell = immediate
//     exit, -25% hard stop, flow-reversal and stagnation exits recycle
//     dead capital, half the position is banked near +90%, and the rest
//     rides a trailing exit so the occasional runner pays for the many
//     small bounded losses.
//
// Portfolio guardrails: at most 5 open positions (harness cap), stakes
// scale with entry quality and shrink as equity drawdown grows, entries
// halt 8% under starting capital, the last 0.5 SOL is never spent, and
// everything is flattened by the bot itself before the window ends. A
// pacing sleeve loosens filters late only if the 20-coin round-trip
// minimum (>= 0.01 SOL each) is genuinely at risk.
//
// Determinism: no clock, no environment, no Math.random. Elapsed time is
// derived from replay timestamps/slots and candidate ordering has a
// mint-string tie-break, so two executions produce identical orders.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- entry filters ---------------------------------------------------------
const ENTRY_AGE_MAX_SLOTS = 500; // ~3-4 minutes after creation
const ENTRY_RESERVE_MIN_SOL = 0.8; // below this the 1% size cap is dust
const ENTRY_RESERVE_MAX_SOL = 7.0; // above this the launch floor is far away
const ENTRY_MIN_BUYERS = 7; // distinct buyers seen so far
const ENTRY_MIN_BUY_SHARE_SHORT = 0.72; // buy share, last SHORT_WINDOW slots
const ENTRY_MIN_BUY_SHARE_LONG = 0.6; // buy share, last LONG_WINDOW slots
const ENTRY_MIN_NET_INFLOW_SOL = 0.25; // net buy SOL in the short window
const ENTRY_MAX_WHALE_SHARE = 0.45; // largest single buyer / total buy volume
const ENTRY_MAX_PRICE_MULT = 2.1; // vs launch price: never chase vertical
const ENTRY_MIN_PRICE_MULT = 1.03; // some lift already: not a dead launch
const ENTRY_MIN_PEAK_KEEP = 0.82; // price still near its peak, not dumping
const SHORT_WINDOW = 120;
const LONG_WINDOW = 600;
const MIN_BUY_SOL = 0.012; // every round trip stays above the 0.01 SOL bar
const FIRST_SLICE_FRACTION = 0.55; // of target stake, subject to the size cap

// ---- sizing / accumulation --------------------------------------------------
const TARGET_MIN_SOL = 0.1;
const TARGET_MAX_SOL = 0.26;
const MAX_BUYS_PER_MINT = 5; // fewer slices = less fixed-fee drag
const ADD_GAP_SLOTS = 6;
const ADD_RESERVE_MAX_SOL = 9.0;
const ADD_MIN_BUY_SHARE = 0.58; // short-window share stays buy-dominated
const ADD_PRICE_CEILING = 1.15; // x first-fill price: never average up far
const ADD_AGE_MAX_SLOTS = 750;

// ---- exits ------------------------------------------------------------------
const STOP_MULT = 0.75; // hard stop at -25% of cost
const TAKE_PROFIT_MULT = 1.9; // bank half near +90% …
const TAKE_PROFIT_FRACTION = 0.5;
const TRAIL_ARM_MULT = 1.5; // … trail the rest once up +50%
const TRAIL_KEEP = 0.74; // exit on a 26% give-back from the peak
const REVERSAL_SELL_SHARE = 0.65; // recent flow flipped sell-dominated …
const REVERSAL_MAX_MULT = 1.3; // … while barely in profit: leave early
const STAGNATION_SLOTS = 750; // ~5 min without +22%: recycle the slot
const STAGNATION_GAIN = 1.22;
const MAX_HOLD_SLOTS = 10_800; // ~72 min absolute cap
const DEAD_SLOTS = 1_800; // no trades at all and not winning: drop it

// ---- window / portfolio risk -------------------------------------------------
const ENTRY_UNTIL_HOURS = 5.5; // no fresh risk in the last half hour
const FLATTEN_AT_HOURS = 5.82; // exit ourselves before the harness flatten
const CASH_FLOOR_SOL = 0.5; // never spend the last 0.5 SOL
const DRAWDOWN_HALT = 0.08; // stop entering 8% under starting capital
// Graduated de-risking: stake multiplier by equity drawdown band.
const DRAWDOWN_BANDS: ReadonlyArray<readonly [number, number]> = [
  [0.06, 0.45],
  [0.035, 0.65],
  [0.015, 0.85],
];

// ---- risk-adjusted sizing & profit locking -----------------------------------
// Revision: the first version sized purely on flow share, buyer breadth and
// reserve depth, and let a position that had been up +35-49% round-trip all
// the way back through breakeven because the trailing exit only arms at
// +50%. Two gaps followed from that. (1) An entry could score well while
// being fragile: one buyer near the 45% whale cap, barely the minimum net
// inflow, or a price already stretched toward the 2.1x chase ceiling — all
// raise the chance that the exit, not the entry, decides the result, so
// they should shrink the stake rather than merely pass/fail a filter.
// (2) Winners between the stagnation gain (+22%) and the trail arm (+50%)
// had no protection at all. The helpers below close both gaps without
// changing any entry filter: the same coins are bought, marginal ones are
// simply bought smaller, and a proven gain is locked before it evaporates.
const PROFIT_LOCK_ARM_MULT = 1.35; // peak gain that earns downside protection
const PROFIT_LOCK_FLOOR_MULT = 1.08; // …exit if it fades back to +8%
const RUNNER_PEAK_MULT = 2.5; // peak beyond which give-back tolerance shrinks
const RUNNER_TRAIL_KEEP = 0.8; // 20% give-back (vs 26%) once up +150%
const MID_PEAK_MULT = 2.0;
const MID_TRAIL_KEEP = 0.77; // 23% give-back once up +100%
// Net inflow (SOL, short window) at which the inflow term saturates: the
// 0.25 SOL filter minimum is evidence of life, ~1.2 SOL is evidence of a
// crowd, and beyond that extra inflow says little about the next minutes.
const INFLOW_SATURATION_SOL = 1.2;

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

interface EntryQualityInput {
  shortShare: number; // buy share of recent flow, 0..1
  buyers: number; // distinct buyers seen so far
  reserveSol: number; // real quote reserve at entry
  netInflowSol: number; // buy minus sell SOL, short window
  whaleShare: number; // largest buyer / total buy volume, 0..1
  priceMult: number | null; // price vs launch, null when launch unseen
}

/**
 * Entry quality in [0,1], used only for sizing (filters decide eligibility).
 * Flow and breadth keep the largest weights — they were the original signal —
 * while inflow strength, whale cleanliness and price extension each get a
 * smaller vote so a fragile-but-passing entry is sized down, not skipped:
 * skipping would also cost round-trip guardrail progress, whereas a smaller
 * stake keeps the option on a runner with a bounded loss if it was a mirage.
 */
function entryQuality(q: EntryQualityInput): number {
  const breadth = clamp01(Math.min(q.buyers, 24) / 24);
  // Depth sweet spot near 3.5 SOL reserve: thinner means the 1% size cap
  // and fees dominate, deeper means the launch floor is already far below.
  const depth = 1 - clamp01(Math.abs(q.reserveSol - 3.5) / 3.5);
  const inflow = clamp01(q.netInflowSol / INFLOW_SATURATION_SOL);
  // 1 when flow is fully dispersed, 0 at the whale filter cap.
  const cleanliness = clamp01(1 - q.whaleShare / ENTRY_MAX_WHALE_SHARE);
  // 1 near the minimum lift, 0 at the chase ceiling; neutral when the
  // launch price was never observed and extension cannot be judged.
  const extension =
    q.priceMult === null
      ? 0.5
      : clamp01(
          1 - (q.priceMult - ENTRY_MIN_PRICE_MULT) / (ENTRY_MAX_PRICE_MULT - ENTRY_MIN_PRICE_MULT),
        );
  return (
    0.3 * clamp01(q.shortShare) +
    0.2 * breadth +
    0.14 * depth +
    0.14 * inflow +
    0.12 * cleanliness +
    0.1 * extension
  );
}

/** Target stake for a fresh entry, before the harness 1%-of-reserve cap. */
function targetStakeSol(quality: number, drawdownScale: number): number {
  const base = TARGET_MIN_SOL + (TARGET_MAX_SOL - TARGET_MIN_SOL) * clamp01(quality);
  return base * drawdownScale;
}

/** Stake multiplier for the current equity drawdown (see DRAWDOWN_BANDS). */
function drawdownStakeScale(drawdown: number): number {
  for (const [band, scale] of DRAWDOWN_BANDS) {
    if (drawdown >= band) return scale;
  }
  return 1;
}

/**
 * Trailing-exit keep ratio by peak multiple. A coin that has already
 * doubled has both more profit to protect and, on a bonding curve, further
 * to fall before the launch floor matters, so tolerance tightens in steps
 * instead of giving back a flat 26% of an ever-larger peak.
 */
function trailingKeep(peakMult: number): number {
  if (peakMult >= RUNNER_PEAK_MULT) return RUNNER_TRAIL_KEEP;
  if (peakMult >= MID_PEAK_MULT) return MID_TRAIL_KEEP;
  return TRAIL_KEEP;
}

/**
 * Profit lock for the unprotected band below the trailing arm: once a
 * position has peaked at +35% or better, fading back to +8% means the move
 * failed — bank the remainder instead of riding it to the -25% stop. Peaks
 * at or above the trail arm are left to the trailing exit, which triggers
 * earlier than this floor for any peak above ~1.46x.
 */
function profitLockExit(peakMult: number, mult: number): boolean {
  return (
    peakMult >= PROFIT_LOCK_ARM_MULT &&
    peakMult < TRAIL_ARM_MULT &&
    mult <= PROFIT_LOCK_FLOOR_MULT
  );
}

// ---- guardrail pacing ---------------------------------------------------------
// The harness requires a >=0.01 SOL round trip on at least 20 coins and
// max drawdown <= 50%. The main sleeve normally clears 20 on its own; the
// filters loosen a notch only when the projected pace is behind, and a
// small-stake fast-exit sleeve switches on late only if still short.
const ROUND_TRIP_TARGET = 20;
const LOOSEN_AFTER_HOURS = 2.0;
const QUOTA_AFTER_HOURS = 3.75;
const QUOTA_UNTIL_HOURS = 5.35;
const QUOTA_STAKE_SOL = 0.025;
const QUOTA_HOLD_SLOTS = 300;

const BUY_SLIPPAGE_BPS = 700; // refuse a spike during the 2-slot latency
const SELL_SLIPPAGE_BPS = 10_000; // a rejected exit is worse than any price
const RETRY_COOLDOWN_SLOTS = 30;
const MAX_ATTEMPTS_PER_MINT = 3;

interface FlowTick {
  slot: number;
  isBuy: boolean;
  sol: number;
}

interface MintStats {
  createdSlot: number;
  creator: string | null;
  creatorSold: boolean;
  buyers: Set<string>;
  buyVolumeByUser: Map<string, number>;
  totalBuySol: number;
  ticks: FlowTick[]; // last LONG_WINDOW slots, oldest first
  lastTradeSlot: number;
  launchPrice: number; // lamports per token at creation (0 if unseen)
  peakPrice: number; // highest curve price observed since creation
}

interface PositionMeta {
  sleeve: 'main' | 'quota';
  entrySlot: number;
  peakMult: number;
  buys: number;
  lastBuySlot: number;
  entryPrice: number; // lamports per token at first fill
  targetSol: number;
  totalBuyLamports: bigint; // gross buys, for the round-trip guardrail
  bankedProfit: boolean; // partial take-profit already taken
}

export function createStrategy(): Bot {
  const stats = new Map<string, MintStats>();
  const meta = new Map<string, PositionMeta>();
  const everBought = new Set<string>(); // filled buys: never re-enter a mint
  const roundTripped = new Set<string>();
  const attempts = new Map<string, { count: number; lastSlot: number }>();
  let firstSlot: number | null = null;
  let firstTimestamp: number | null = null;
  let lastTimestamp: number | null = null;

  function statsFor(mint: string, slot: number): MintStats {
    let s = stats.get(mint);
    if (s === undefined) {
      s = {
        createdSlot: slot,
        creator: null,
        creatorSold: false,
        buyers: new Set(),
        buyVolumeByUser: new Map(),
        totalBuySol: 0,
        ticks: [],
        lastTradeSlot: slot,
        launchPrice: 0,
        peakPrice: 0,
      };
      stats.set(mint, s);
    }
    return s;
  }

  /** Buy/sell SOL volume over the last `window` slots. */
  function flowWindow(
    s: MintStats,
    slot: number,
    window: number,
  ): { buy: number; sell: number } {
    let buy = 0;
    let sell = 0;
    for (let i = s.ticks.length - 1; i >= 0; i--) {
      const t = s.ticks[i];
      if (t.slot < slot - window) break;
      if (t.isBuy) buy += t.sol;
      else sell += t.sol;
    }
    return { buy, sell };
  }

  function buyShare(s: MintStats, slot: number, window: number): number {
    const { buy, sell } = flowWindow(s, slot, window);
    return buy + sell > 0 ? buy / (buy + sell) : 0;
  }

  /** Largest single buyer's share of all buy volume seen (whale check). */
  function whaleShare(s: MintStats): number {
    if (s.totalBuySol <= 0) return 1;
    let top = 0;
    for (const v of s.buyVolumeByUser.values()) if (v > top) top = v;
    return top / s.totalBuySol;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot === null) firstSlot = slot;
      const feeRate =
        (state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback) /
        10_000;
      const capitalSol = Number(state.hello.capital.lamports) / LAMPORTS;

      // ---- fold fills into position metadata ------------------------------
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') {
          everBought.add(f.mint);
          const tokens = Number(f.token_amount);
          const existing = meta.get(f.mint);
          if (existing === undefined) {
            meta.set(f.mint, {
              sleeve: 'main',
              entrySlot: f.slot,
              peakMult: 1,
              buys: 1,
              lastBuySlot: f.slot,
              entryPrice: tokens > 0 ? Number(f.quote_lamports) / tokens : 0,
              targetSol: TARGET_MIN_SOL,
              totalBuyLamports: BigInt(f.quote_lamports),
              bankedProfit: false,
            });
          } else {
            existing.buys += 1;
            existing.lastBuySlot = f.slot;
            existing.totalBuyLamports += BigInt(f.quote_lamports);
            if (existing.entryPrice === 0 && tokens > 0) {
              existing.entryPrice = Number(f.quote_lamports) / tokens;
              existing.entrySlot = f.slot;
            }
          }
        } else {
          const m = meta.get(f.mint);
          if (m !== undefined && m.totalBuyLamports >= BigInt(Math.floor(0.01 * LAMPORTS))) {
            roundTripped.add(f.mint);
          }
          if (!state.positions.has(f.mint)) meta.delete(f.mint);
        }
      }

      // ---- fold events into per-mint stats --------------------------------
      const touched = new Set<string>();
      for (const e of batch.events) {
        const ts = e.block_time ?? (e.timestamp !== undefined ? Number(e.timestamp) : null);
        if (ts !== null && Number.isFinite(ts) && ts > 0) {
          if (firstTimestamp === null) firstTimestamp = ts;
          if (lastTimestamp === null || ts > lastTimestamp) lastTimestamp = ts;
        }
        if (e.event === 'CreateEvent') {
          const s = statsFor(e.mint, e.slot);
          s.createdSlot = e.slot;
          s.creator = e.creator;
          const vt = Number(e.virtual_token_reserves);
          if (vt > 0) {
            s.launchPrice = Number(e.virtual_quote_reserves) / vt;
            if (s.launchPrice > s.peakPrice) s.peakPrice = s.launchPrice;
          }
        } else if (e.event === 'TradeEvent') {
          const s = statsFor(e.mint, e.slot);
          if (s.creator === null) s.creator = e.creator;
          const vt = Number(e.virtual_token_reserves);
          const vq = Number(e.virtual_quote_reserves);
          if (vt > 0 && vq > 0) {
            const px = vq / vt;
            if (px > s.peakPrice) s.peakPrice = px;
            if (s.launchPrice === 0) {
              // First sighting via a trade: approximate launch price from
              // the standard 30 SOL virtual reserve only if reserves look
              // fresh; otherwise leave 0 and skip the multiple filter.
              const vqSol = vq / LAMPORTS;
              if (vqSol >= 29 && vqSol <= 34) s.launchPrice = (30 * LAMPORTS) / vt;
            }
          }
          const sol = Number(e.quote_amount) / LAMPORTS;
          if (!e.is_buy && e.user === s.creator) s.creatorSold = true;
          if (e.is_buy) {
            if (s.buyers.size < 256) s.buyers.add(e.user);
            s.buyVolumeByUser.set(e.user, (s.buyVolumeByUser.get(e.user) ?? 0) + sol);
            s.totalBuySol += sol;
          }
          s.ticks.push({ slot: e.slot, isBuy: e.is_buy, sol });
          while (s.ticks.length > 0 && s.ticks[0].slot < slot - LONG_WINDOW) s.ticks.shift();
          s.lastTradeSlot = e.slot;
          touched.add(e.mint);
        }
      }
      // Bound memory: forget long-dead mints we do not hold.
      if (stats.size > 4_000) {
        for (const [mint, s] of stats) {
          if (stats.size <= 3_000) break;
          if (!state.positions.has(mint) && slot - s.lastTradeSlot > 9_000) stats.delete(mint);
        }
      }

      const elapsedHours =
        firstTimestamp !== null && lastTimestamp !== null && lastTimestamp > firstTimestamp
          ? (lastTimestamp - firstTimestamp) / 3_600
          : (slot - (firstSlot ?? slot)) / 9_000;

      const priceOf = (mint: string): number => {
        const c = state.curves.get(mint);
        if (c === undefined || c.virtual_token_reserves === 0n) return 0;
        return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
      };
      const reserveSol = (mint: string): number => {
        const c = state.curves.get(mint);
        return c === undefined ? 0 : Number(c.real_quote_reserves) / LAMPORTS;
      };

      // ---- equity / graduated de-risking -----------------------------------
      let equitySol = Number(state.cash) / LAMPORTS;
      for (const [mint, holding] of state.positions) {
        equitySol += (Number(holding.token_amount) * priceOf(mint) * (1 - feeRate)) / LAMPORTS;
      }
      const drawdown = capitalSol > 0 ? 1 - equitySol / capitalSol : 0;
      const stakeScale = drawdownStakeScale(drawdown);
      const entriesAllowed = elapsedHours < ENTRY_UNTIL_HOURS && drawdown < DRAWDOWN_HALT;

      const orders: OrderInput[] = [];
      const pendingMints = new Set<string>();
      const pendingSells = new Set<string>();
      for (const p of state.pending.values()) {
        pendingMints.add(p.order.mint);
        if (p.order.side === 'sell') pendingSells.add(p.order.mint);
      }
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // ---- exits first ------------------------------------------------------
      for (const [mint, holding] of state.positions) {
        if (orders.length >= maxOrders) break;
        if (pendingSells.has(mint)) continue;
        const m = meta.get(mint);
        const s = stats.get(mint);
        const cost = Number(holding.cost_lamports);
        const value = Number(holding.token_amount) * priceOf(mint) * (1 - feeRate);
        const mult = cost > 0 ? value / cost : 1;
        const heldSlots = m === undefined ? 0 : slot - m.entrySlot;
        if (m !== undefined && mult > m.peakMult) m.peakMult = mult;

        let sellAll = false;
        let sellFraction = 0;
        if (elapsedHours >= FLATTEN_AT_HOURS) sellAll = true;
        else if (s?.creatorSold) sellAll = true; // creator dump: out now
        else if (m?.sleeve === 'quota') {
          sellAll = heldSlots >= QUOTA_HOLD_SLOTS || mult >= 1.18 || mult <= 0.88;
        } else if (mult <= STOP_MULT) sellAll = true;
        else if (m !== undefined && !m.bankedProfit && mult >= TAKE_PROFIT_MULT) {
          sellFraction = TAKE_PROFIT_FRACTION;
          m.bankedProfit = true;
        } else if (
          m !== undefined &&
          m.peakMult >= TRAIL_ARM_MULT &&
          mult <= m.peakMult * trailingKeep(m.peakMult)
        )
          sellAll = true; // graduated trail: tighter the higher the peak was
        else if (m !== undefined && profitLockExit(m.peakMult, mult))
          sellAll = true; // +35% peak faded to +8%: bank it, don't round-trip
        else if (
          s !== undefined &&
          heldSlots >= 150 &&
          mult < REVERSAL_MAX_MULT &&
          buyShare(s, slot, SHORT_WINDOW) <= 1 - REVERSAL_SELL_SHARE
        )
          sellAll = true;
        else if (heldSlots >= MAX_HOLD_SLOTS) sellAll = true;
        else if (heldSlots >= STAGNATION_SLOTS && mult < STAGNATION_GAIN) sellAll = true;
        else if (
          s !== undefined &&
          heldSlots > 200 &&
          slot - s.lastTradeSlot >= DEAD_SLOTS &&
          mult < 1.1
        )
          sellAll = true;

        if (sellAll) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
        } else if (sellFraction > 0) {
          const part = (holding.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
          if (part > 0n && part < holding.token_amount) {
            orders.push({
              side: 'sell',
              mint,
              token_amount: part,
              max_slippage_bps: SELL_SLIPPAGE_BPS,
            });
          }
        }
      }

      if (!entriesAllowed) return orders;

      // ---- guardrail pacing --------------------------------------------------
      const projectedRoundTrips = roundTripped.size + state.positions.size;
      const behindPace =
        elapsedHours > LOOSEN_AFTER_HOURS &&
        projectedRoundTrips < (ROUND_TRIP_TARGET * elapsedHours) / 5.5 + 1;
      const quotaMode =
        elapsedHours > QUOTA_AFTER_HOURS &&
        elapsedHours < QUOTA_UNTIL_HOURS &&
        projectedRoundTrips < ROUND_TRIP_TARGET;

      // ---- entry / accumulation candidates -----------------------------------
      interface Candidate {
        mint: string;
        score: number;
        kind: 'add' | 'main' | 'quota';
        amountSol: number;
        targetSol: number;
      }
      const candidates: Candidate[] = [];

      for (const mint of touched) {
        if (pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        const s = stats.get(mint);
        if (curve === undefined || curve.complete || s === undefined) continue;
        if (s.creatorSold) continue;
        const reserve = reserveSol(mint);
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        if (capSol < MIN_BUY_SOL) continue;
        const age = slot - s.createdSlot;
        const shortFlow = flowWindow(s, slot, SHORT_WINDOW);
        const shortShare =
          shortFlow.buy + shortFlow.sell > 0
            ? shortFlow.buy / (shortFlow.buy + shortFlow.sell)
            : 0;
        const longShare = buyShare(s, slot, LONG_WINDOW);
        const price = priceOf(mint);

        const holding = state.positions.get(mint);
        if (holding !== undefined) {
          // Accumulate only near the first fill, flow still buy-dominated,
          // and price not already rolling over from its peak.
          const m = meta.get(mint);
          if (m === undefined || m.sleeve !== 'main' || m.bankedProfit) continue;
          const costSol = Number(holding.cost_lamports) / LAMPORTS;
          if (m.buys >= MAX_BUYS_PER_MINT || costSol >= m.targetSol) continue;
          if (slot - m.lastBuySlot < ADD_GAP_SLOTS) continue;
          if (reserve > ADD_RESERVE_MAX_SOL || age > ADD_AGE_MAX_SLOTS) continue;
          if (shortShare < ADD_MIN_BUY_SHARE) continue;
          if (s.peakPrice > 0 && price < s.peakPrice * ENTRY_MIN_PEAK_KEEP) continue;
          if (m.entryPrice > 0 && price > m.entryPrice * ADD_PRICE_CEILING) continue;
          const amountSol = Math.min(capSol * 0.98, m.targetSol - costSol);
          if (amountSol >= MIN_BUY_SOL) {
            candidates.push({ mint, score: 10 + shortShare, kind: 'add', amountSol, targetSol: m.targetSol });
          }
          continue;
        }

        if (everBought.has(mint)) continue;
        const attempt = attempts.get(mint);
        if (attempt !== undefined) {
          if (attempt.count >= MAX_ATTEMPTS_PER_MINT) continue;
          if (slot - attempt.lastSlot < RETRY_COOLDOWN_SLOTS) continue;
        }

        const ageMax = behindPace ? 900 : ENTRY_AGE_MAX_SLOTS;
        const reserveMax = behindPace ? 9 : ENTRY_RESERVE_MAX_SOL;
        const minBuyers = behindPace ? 5 : ENTRY_MIN_BUYERS;
        const minShort = behindPace ? 0.66 : ENTRY_MIN_BUY_SHARE_SHORT;
        const minInflow = behindPace ? 0.12 : ENTRY_MIN_NET_INFLOW_SOL;
        const priceMult = s.launchPrice > 0 && price > 0 ? price / s.launchPrice : null;
        const peakKeep = s.peakPrice > 0 && price > 0 ? price / s.peakPrice : 1;

        const mainOk =
          age <= ageMax &&
          reserve >= ENTRY_RESERVE_MIN_SOL &&
          reserve <= reserveMax &&
          s.buyers.size >= minBuyers &&
          shortShare >= minShort &&
          longShare >= ENTRY_MIN_BUY_SHARE_LONG &&
          shortShare >= longShare - 0.05 && // flow accelerating, not fading
          shortFlow.buy - shortFlow.sell >= minInflow && // real SOL arriving
          whaleShare(s) <= ENTRY_MAX_WHALE_SHARE &&
          peakKeep >= ENTRY_MIN_PEAK_KEEP &&
          (priceMult === null ||
            (priceMult >= ENTRY_MIN_PRICE_MULT && priceMult <= ENTRY_MAX_PRICE_MULT));

        if (mainOk) {
          // Risk-adjusted quality in [0,1] (see entryQuality): flow and
          // breadth still lead, but thin inflow, a near-cap whale or a
          // stretched price now shrink the stake instead of passing at
          // full size. Eligibility is unchanged — only sizing moves.
          const score = entryQuality({
            shortShare,
            buyers: s.buyers.size,
            reserveSol: reserve,
            netInflowSol: shortFlow.buy - shortFlow.sell,
            whaleShare: whaleShare(s),
            priceMult,
          });
          const targetSol = targetStakeSol(score, stakeScale);
          candidates.push({
            mint,
            score,
            kind: 'main',
            amountSol: Math.min(capSol * 0.98, targetSol * FIRST_SLICE_FRACTION),
            targetSol,
          });
        } else if (
          quotaMode &&
          reserve >= 4 &&
          reserve <= 30 &&
          s.buyers.size >= 8 &&
          shortShare >= 0.55 &&
          age <= 3_600
        ) {
          candidates.push({
            mint,
            score: shortShare,
            kind: 'quota',
            amountSol: Math.min(capSol * 0.98, QUOTA_STAKE_SOL),
            targetSol: QUOTA_STAKE_SOL,
          });
        }
      }

      // Adds first (finish what we chose), then best-scored fresh entries;
      // mint string breaks ties so ordering is deterministic.
      candidates.sort((a, b) =>
        b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1,
      );

      let committed = state.committedPositionCount();
      const maxPositions = state.hello.caps.max_open_positions;
      let freeCash = state.freeCashLamports();
      const txFee = state.txFeeLamports();
      const cashFloor = BigInt(Math.floor(CASH_FLOOR_SOL * LAMPORTS));

      for (const c of candidates) {
        if (orders.length >= maxOrders) break;
        if (c.kind !== 'add' && committed >= maxPositions) continue;
        if (c.amountSol < MIN_BUY_SOL) continue;
        const amount = BigInt(Math.floor(c.amountSol * LAMPORTS));
        if (freeCash - amount - txFee < cashFloor) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        freeCash -= amount + txFee;
        if (c.kind !== 'add') {
          committed += 1;
          const attempt = attempts.get(c.mint) ?? { count: 0, lastSlot: slot };
          attempt.count += 1;
          attempt.lastSlot = slot;
          attempts.set(c.mint, attempt);
          if (!meta.has(c.mint)) {
            meta.set(c.mint, {
              sleeve: c.kind === 'quota' ? 'quota' : 'main',
              entrySlot: slot,
              peakMult: 1,
              buys: 0,
              lastBuySlot: slot,
              entryPrice: 0,
              targetSol: c.targetSol,
              totalBuyLamports: 0n,
              bankedProfit: false,
            });
          }
        }
      }

      return orders;
    },
  };
}
