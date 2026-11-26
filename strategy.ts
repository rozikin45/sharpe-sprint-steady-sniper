// Steady Sniper: a Sharpe-first launch sniper for the agent-fun pump.fun replay (v2).
//
// Every coin is watched from its CreateEvent. In its first few slots the bot reads the opening
// tape — the creator's own buy, how many other wallets piled in, whether the creator has sold,
// how much real SOL the curve holds, and how far the price already ran from its create price —
// and buys only launches that pass every check. One buy per coin, a fixed small stake.
//
// Two entry lanes share the five open positions, and the good lane always has priority:
//   - Lane A (core): price still within +10% of its create price. These barely-moved launches
//     are the ones that hold up on the dev window: small, steady outcomes instead of chases.
//   - Lane B (breadth): price ran +10% to +30%. Weaker per trade, bought at a smaller stake,
//     and only while fewer than two positions are open — it exists to keep the distinct-coin
//     count safely above the guardrail on a short 6-hour final window.
//
// Exits are asymmetric on purpose: a partial take-profit banks half the position at +15%, the
// rest then rides to +35% or a trailing stop, and every loser is cut at -7%. Positions never
// live past maxHold slots, and any creator sell or single huge sell closes the trade at once.
// Small stakes plus fast exits keep each hour's return a sum of many small outcomes, which is
// what a Sharpe ranking rewards: steady gains, thin tails.
//
// A pure function of the batches it is fed: no clock, no randomness, no I/O, iteration only
// over insertion-ordered maps fed by the batch stream.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per lane-A coin (each reply is still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Distinct (non-creator) buyers seen before entry, at most: a launch bundled by many wallets is a dump in waiting. */
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Lane A: price now over the create price, as a ratio in bps (10000 = unchanged), at most. */
  maxRunupBps: number;
  /** Lane B: the same ratio, at most; lane B buys smaller and only while few positions are open. */
  laneBRunupBps: number;
  /** Lamports to aim for per lane-B coin. */
  laneBStakeLamports: number;
  /** Lane B may buy only while open positions are below this count. */
  laneBMaxOpen: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps): a buy whose price jumps more than this in the latency is refused. */
  buySlippageBps: number;
  /** Partial take-profit: sell half the position once it is worth tp1Bps over its cost. */
  tp1Bps: number;
  /** After the partial take-profit, the rest stops out at this much under its cost (bps). */
  slAfterTp1Bps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when any single recorded sell is at least this many lamports. */
  bigSellExitLamports: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 4,
  stakeLamports: 80_000_000,
  minBuyLamports: 10_000_000,
  minRealSol: 1_000_000_000,
  maxRealSol: 40_000_000_000,
  minDevBuy: 100_000_000,
  maxDevBuy: 2_000_000_000,
  maxBuyers: 3,
  maxSellRatioBps: 10_000,
  maxBigSellBps: 2_000,
  maxRunupBps: 11_000,
  laneBRunupBps: 13000,
  laneBStakeLamports: 10_000_000,
  laneBMaxOpen: 2,
  skipDevSold: true,
  buySlippageBps: 300,
  tp1Bps: 1_500,
  slAfterTp1Bps: 200,
  tpBps: 2000,
  slBps: 1000,
  trailArmBps: 1_500,
  trailBps: 1_200,
  maxHold: 60,
  exitOnDevSell: true,
  bigSellExitLamports: 1_000_000_000,
};

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** The create-time reserves: the price run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
  boughtOnce: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  tookPartial: boolean;
}

/** Curve fee on a sell: protocol 95 bps + creator 30 bps. */
const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const laneBStake = BigInt(P.laneBStakeLamports);
  const minBuy = BigInt(P.minBuyLamports);

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          done: false,
          complete: false,
          boughtOnce: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      // Track fills: drop held records the harness closed, tally tx fees paid.
      const bigSellNow = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n, tookPartial: false });
        }
      }
      // A big sell in this batch's events flags an immediate exit.
      for (const e of batch.events) {
        if (e.event === 'TradeEvent' && !e.is_buy && BigInt(e.sol_amount) >= BigInt(P.bigSellExitLamports)) {
          bigSellNow.add(e.mint);
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, tookPartial: false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        if (basis <= 0n) continue;
        // Partial take-profit: bank half at +tp1Bps, then guard the rest near breakeven.
        if (!h.tookPartial && value * BPS >= basis * (BPS + BigInt(P.tp1Bps))) {
          const part = pos.token_amount / 2n;
          if (part > 0n && part < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            selling.add(mint);
            h.tookPartial = true;
            h.best = 0n;
            continue;
          }
        }
        let exit = false;
        if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
        const sl = h.tookPartial ? BigInt(P.slAfterTp1Bps) : BigInt(P.slBps);
        if (value * BPS <= basis * (BPS - sl)) exit = true;
        if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined) {
          if (P.exitOnDevSell && c.devSold) exit = true;
          if (bigSellNow.has(mint)) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: one buy per coin, only inside the entry window, only past the rug filter.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete || c.boughtOnce) continue;
        const age = state.slot - c.createSlot;
        if (age > P.maxAge) {
          c.done = true;
          continue;
        }
        if (age < P.minAge) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold && P.skipDevSold) {
          c.done = true;
          continue;
        }
        if (hasPendingBuy(state, c.mint)) continue;
        // Rug filter.
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
        if (c.devBuy < BigInt(P.minDevBuy) || c.devBuy > BigInt(P.maxDevBuy)) continue;
        if (c.buyers.size > P.maxBuyers) continue;
        if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(P.maxSellRatioBps)) continue;
        if (c.bigSellBps > BigInt(P.maxBigSellBps)) continue;
        // Lane by how far the price already ran from its create price (ratio in bps).
        const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
        let want: bigint;
        if (runup <= BigInt(P.maxRunupBps)) {
          if (open >= state.hello.caps.max_open_positions) continue;
          want = stake;
        } else if (runup <= BigInt(P.laneBRunupBps)) {
          if (open >= P.laneBMaxOpen) continue;
          want = laneBStake;
        } else {
          continue;
        }
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = want < maxBuy ? want : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx * 6n) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        c.boughtOnce = true;
        open += 1;
      }
      return orders;
    },
  };
}
