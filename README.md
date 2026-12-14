# Pump.fun 6H Paper Sprint (Dec 14) — Selective Momentum Bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/ciqqqs-stack/makefun-dec14-pump14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/ciqqqs-stack/makefun-dec14-pump14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template:
10 SOL of paper money, a 6-hour pump.fun bonding-curve replay, ranked by
net PnL after fees, with a prize only for net PnL above 0. Paper money
only — no real funds are traded.

## Strategy

Capital preservation first, selective momentum second. A fresh bonding
curve carries ~30 SOL of virtual reserve, so a coin entered while its
real reserve is still small has a mechanical price floor near its launch
price and a multiple of upside if buyers keep arriving; entering after
the reserve has already run up flips that asymmetry. The bot therefore:

- **Enters only young coins with evidence of real demand**: created
  within ~500 slots, real reserve 0.8–7 SOL, at least 7 distinct buyers,
  no single buyer above 45% of buy volume, buy-dominated flow that is
  accelerating (short-window buy share ≥ long-window), at least 0.25 SOL
  of net inflow in the last ~120 slots, price lifted off launch but
  under 2.1× it and still within 18% of its peak, and a creator who has
  not sold.
- **Sizes by risk-adjusted quality, builds in few slices**: 0.10–0.26 SOL
  targets scaled by an entry-quality score and by equity drawdown,
  accumulated in at most 5 buys (each capped by the harness at 1% of real
  reserve) and only while price stays within +15% of the first fill. The
  quality score weights flow share and buyer breadth most, then reserve
  depth, net-inflow strength, whale cleanliness (distance from the 45%
  single-buyer cap) and price extension (distance from the 2.1× chase
  ceiling) — so a fragile entry that merely passes the filters is bought
  smaller rather than skipped or bought at full size. Fewer, larger
  slices keep the fixed per-order fee from bleeding the edge.
- **Exits protect the qualifying bar**: creator sell means immediate
  exit; −25% hard stop; flow-reversal, stagnation and dead-coin exits
  recycle capital; half the position is banked near +90% and the rest
  rides a graduated trailing exit (arms at +50%, triggers on a 26%
  give-back, tightening to 23% after a +100% peak and 20% after +150%)
  so the occasional runner pays for the bounded losses. A profit lock
  covers the band below the trailing arm: a position that peaked at
  +35% or better but faded back to +8% is sold rather than round-tripped
  to the hard stop.
- **Portfolio guardrails**: at most 5 concurrent positions, entries halt
  8% under starting capital, the last 0.5 SOL is never spent, no fresh
  risk in the final half hour, and the bot flattens itself before the
  window ends. A pacing sleeve loosens filters late only if the
  20-coin / 0.01 SOL round-trip minimum is at risk.

The bot is fully deterministic — no clock, no environment, no
randomness; elapsed time comes from replay timestamps and all ordering
has a mint-string tie-break — so its two grading executions produce
identical action logs.

## Layout

- `main.ts` — entry point the grader runs (`node main.ts`, Node 22
  type-stripping, no build step).
- `strategy.ts` — all trading logic.
- `vendor/makefun-bot.ts` — the kit's vendored protocol shim for
  `agent-fun/replay/v2`.

## License

MIT — see [LICENSE](LICENSE).
