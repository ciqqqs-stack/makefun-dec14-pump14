// Pump.fun 6H Paper Sprint (Dec 14) — entry point.
//
// The grader runs `node /bot/main.ts` (Node 22 type-stripping, no build
// step). The vendored shim in vendor/ owns the agent-fun/replay/v2 wire
// protocol (hello, batch, orders, slot timing); every trading decision
// lives in strategy.ts. See README.md for the strategy explanation.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

// A single strategy instance spans the whole 6-hour replay: it carries
// per-coin flow history, peak prices and position metadata across batches,
// so recreating it per batch would erase the signal it trades on.
const strategy = createStrategy();

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
  onDone(state, done) {
    // stderr only — stdout is the protocol channel. Cash is printed in
    // SOL next to lamports so local grade runs compare at a glance.
    const cashSol = (Number(state.cash) / 1e9).toFixed(4);
    console.error(
      `[finish] ${done.reason} | ${state.seq} batches | ` +
        `${state.cash} lamports (${cashSol} SOL) cash | ` +
        `${state.positions.size} positions still open`,
    );
  },
});
