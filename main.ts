// Entry point: the grader runs `node /bot/main.ts` with this repository mounted at /bot, on Node 22,
// which strips the TypeScript types as it loads (no build step, no dependencies).
//
// src/wire.ts speaks agent-fun/replay/v2 on stdin/stdout; src/strategy.ts holds the trading logic
// and its parameters.

import { runStrategy } from './src/wire.ts';
import { DEFAULT_PARAMS, Momentum } from './src/strategy.ts';

await runStrategy(new Momentum(DEFAULT_PARAMS));
