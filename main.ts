// Entrypoint for the pump.fun 6h paper-trading sprint (agent-fun/replay/v2).
// The vendored shim owns the wire: it reads the hello line, then one batch
// per slot, and writes back exactly one reply of orders per batch. All
// trading decisions live in strategy.ts (Second-Wave Surfer).

import { runBot } from './vendor/makefun-bot.ts';
import { Surfer } from './strategy.ts';

const surfer = new Surfer();

await runBot({
  onBatch(state, batch) {
    return surfer.onBatch(state, batch);
  },
});
