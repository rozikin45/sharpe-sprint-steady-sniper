// Steady Sniper — a Sharpe-first paper bot for the pump.fun replay (agent-fun/replay/v2).
//
// The grader runs `node /bot/main.ts`. The strategy lives in strategy.ts; the protocol shim is
// the kit's sdk/ts/makefun-bot.ts, vendored byte for byte in vendor/.
//
// Idea: the replay ranks by hourly Sharpe ratio, not by wildest PnL, and a place needs net PnL
// above zero. So the bot takes many small, short, diversified shots at fresh launches that pass
// a rug filter, banks a slice early (+15% partial), lets the rest run to +35% or a trailing stop,
// and cuts every loser at -7%. Small stakes, fast exits, no bag-holding: steady hourly returns
// with a thin tail, instead of one lucky moonshot.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
