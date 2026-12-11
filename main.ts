// Sharpest-paper-sprint bot for agent-fun/replay/v2 (Pump.fun 6h paper sprint).
//
// Strategy (researched on the kit's dev window; see README for the numbers):
//   * MAIN SLEEVE — selective launch snipe. Watch every coin from its
//     CreateEvent and buy only launches that look like a real (not bundled)
//     opening: at most 2 distinct non-creator buyers in the first slots, the
//     creator's own opening buy at most 0.5 SOL, the creator not yet selling,
//     real SOL reserve between 1 and 30 SOL, age at most 6 slots. Stake
//     0.20 SOL (capped at 1% of the real reserve). Exit whole on a 20% stop
//     loss, a 25% take profit, a 30-slot time limit, or a creator sell.
//     Buys carry a tight 500 bps slippage cap: when the price already ran
//     more than 5% in the 2-slot latency, the fill is refused instead of
//     chasing the spike.
//   * PROBE SLEEVE — guardrail insurance. The minimum bar needs a round
//     trip of at least 0.01 SOL on at least 20 coins. The main sleeve is
//     selective, so when the count of completed round trips lags a pace of
//     24 coins over the 6-hour window, open tiny 0.011 SOL probe round trips
//     on liquid coins whose last trade was a buy with non-negative 20-slot
//     net flow, and sell them as soon as the buy lands.
//
// Deterministic by construction: no clock, no randomness, no I/O. Every
// decision is a pure function of the batches the harness sends, iterated in
// insertion order, so the two graded executions produce byte-identical
// action logs.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;

// --- main sleeve ---
const MAX_AGE_SLOTS = 6;
const STAKE_LAMPORTS = 200_000_000n; // 0.20 SOL
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL: the round-trip minimum
const MIN_RQ_LAMPORTS = 1_000_000_000n; // 1 SOL
const MAX_RQ_LAMPORTS = 30_000_000_000n; // 30 SOL
const MAX_DEV_BUY_LAMPORTS = 500_000_000n; // 0.5 SOL
const MAX_BUYERS = 2;
const BUY_SLIPPAGE_BPS = 500;
const STOP_LOSS_BPS = 2_000; // -20% of cost
const TAKE_PROFIT_BPS = 2_500; // +25% of cost
const MAX_HOLD_SLOTS = 30;

// --- probe sleeve ---
const WINDOW_SECS = 21_600; // the 6-hour final window
const PROBE_TARGET_COINS = 24;
const PROBE_SLACK = 1;
const MAX_PROBES = 2;
const PROBE_SIZE_LAMPORTS = 11_000_000n; // 0.011 SOL
const PROBE_MIN_RQ_LAMPORTS = 2_000_000_000n; // 2 SOL
const PROBE_STALE_SLOTS = 100;
const PROBE_FLOW_WINDOW_SLOTS = 20;

// Curve fees charged on a sell (protocol 95 + creator 30 bps fallback).
const CURVE_FEE_BPS = 125n;
const BPS = 10_000n;

interface CoinTape {
  created: number | null;
  creator: Pubkey | null;
  devBuy: bigint;
  devSold: boolean;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  lastTradeSlot: number;
  /** Recent trades for the probe flow filter: [slot, isBuy, solLamports]. */
  recent: Array<[number, boolean, bigint]>;
  done: boolean;
  complete: boolean;
}

interface Held {
  opened: number;
  devSoldAtOpen: boolean;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

const coins = new Map<Pubkey, CoinTape>();
/** [mint, createdSlot] in creation order; pruned from the front by slot. */
const young: Array<[Pubkey, number]> = [];
/** Index of the first not-yet-pruned entry in `young` (avoids shifting the array). */
let youngHead = 0;
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, { stage: 0 | 1 }>();
/** Mints with a sell sent and not yet known resolved. */
const selling = new Set<Pubkey>();
/** Mints with a filled buy of at least MIN_BUY_LAMPORTS. */
const filledBuy = new Set<Pubkey>();
/** Mints with a completed round trip (position fully closed). */
const counted = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function tapeOf(mint: Pubkey): CoinTape {
  let t = coins.get(mint);
  if (t === undefined) {
    t = {
      created: null,
      creator: null,
      devBuy: 0n,
      devSold: false,
      trades: 0,
      buyers: new Set(),
      bought: 0n,
      soldByOthers: 0n,
      bigSellBps: 0n,
      lastTradeSlot: 0,
      recent: [],
      done: false,
      complete: false,
    };
    coins.set(mint, t);
  }
  return t;
}

/** Net sell value of `tokens` against (vq, vt), curve fees and one tx fee off. */
function sellValueLamports(tokens: bigint, vq: bigint, vt: bigint, txFee: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  const fee = ceilDiv(q * CURVE_FEE_BPS, BPS);
  return q - fee - txFee;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const txFee = state.txFeeLamports();

    // --- fold fills: which buys actually landed (only filled buys count) ---
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= MIN_BUY_LAMPORTS) {
        filledBuy.add(f.mint);
      }
      if (f.status === 'filled' && f.side === 'buy' && probes.has(f.mint)) {
        probes.get(f.mint)!.stage = 1;
      }
    }

    // --- fold events into the tapes ---
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const c = tapeOf(e.mint);
        c.created = e.slot;
        c.creator = e.creator;
        young.push([e.mint, e.slot]);
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push([e.slot, e.is_buy, sol]);
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.created) c.devBuy += sol;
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

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const pendingMints = new Set<Pubkey>();
    const pendingSellMints = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      pendingMints.add(p.order.mint);
      if (p.order.side === 'sell') pendingSellMints.add(p.order.mint);
    }
    // A sell is in flight only while a sell order for the mint is pending; a
    // rejected or failed sell clears so the exit is retried next batch.
    for (const mint of [...selling]) {
      if (!pendingSellMints.has(mint)) selling.delete(mint);
    }
    // Marks carry the offset-included reserves for held/pending mints.
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));

    // --- exits for main positions ---
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) {
          held.delete(mint);
          if (filledBuy.has(mint)) counted.add(mint);
        }
        continue;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk !== undefined ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
      const vt = mk !== undefined ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
      const value = sellValueLamports(pos.token_amount, vq, vt, txFee);
      const cost = pos.cost_lamports;
      let exit = false;
      if (value * BPS <= cost * (BPS - BigInt(STOP_LOSS_BPS))) exit = true;
      else if (value * BPS >= cost * (BPS + BigInt(TAKE_PROFIT_BPS))) exit = true;
      else if (slot - h.opened >= MAX_HOLD_SLOTS) exit = true;
      else {
        const c = coins.get(mint);
        if (c !== undefined && c.devSold && !h.devSoldAtOpen) exit = true;
      }
      if (!exit || pendingMints.has(mint) || selling.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      selling.add(mint);
      const c = coins.get(mint);
      if (c !== undefined) c.done = true;
    }

    // --- probe exits: sell the whole probe as soon as its buy landed ---
    for (const [mint, pr] of probes) {
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) {
          probes.delete(mint);
          if (filledBuy.has(mint)) counted.add(mint);
        }
        continue;
      }
      if (pr.stage === 0) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingMints.has(mint) || selling.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      selling.add(mint);
    }

    // --- main entries ---
    let free = state.freeCashLamports();
    let openPos = state.committedPositionCount();
    while (youngHead < young.length && slot - young[youngHead]![1] > MAX_AGE_SLOTS) {
      const [m0] = young[youngHead]!;
      youngHead += 1;
      const cc = coins.get(m0);
      if (cc !== undefined && !cc.done) cc.done = true;
    }
    for (let yi = youngHead; yi < young.length; yi += 1) {
      const [mint] = young[yi]!;
      if (orders.length >= cap) break;
      const c = coins.get(mint)!;
      if (c.done || c.complete) continue;
      if (pendingMints.has(mint) || held.has(mint) || probes.has(mint)) continue;
      if (c.created === null) continue;
      const age = slot - c.created;
      if (age < 0 || age > MAX_AGE_SLOTS) continue;
      if (openPos >= state.hello.caps.max_open_positions) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const rq = curve.real_quote_reserves;
      if (rq < MIN_RQ_LAMPORTS || rq > MAX_RQ_LAMPORTS) continue;
      if (c.devBuy > MAX_DEV_BUY_LAMPORTS) continue;
      if (c.buyers.size > MAX_BUYERS) continue;
      if (c.bought > 0n && c.soldByOthers > c.bought) continue;
      if (c.bigSellBps > BPS) continue;
      if (c.devSold) continue;
      const maxBuy = state.maxBuyLamports(mint);
      let amount = STAKE_LAMPORTS < maxBuy ? STAKE_LAMPORTS : maxBuy;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (free < amount + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + txFee;
      held.set(mint, { opened: slot, devSoldAtOpen: c.devSold });
      openPos += 1;
    }

    // --- probes: pace-based guardrail insurance ---
    if (firstBlockTime !== null && lastBlockTime !== null) {
      const elapsed = lastBlockTime - firstBlockTime;
      const pace = Math.min(1, elapsed / WINDOW_SECS);
      const need = counted.size < PROBE_TARGET_COINS * pace - PROBE_SLACK;
      if (need && probes.size < MAX_PROBES && openPos < state.hello.caps.max_open_positions) {
        const cands: Pubkey[] = [];
        for (const [mint, curve] of state.curves) {
          if (counted.has(mint) || held.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
          if (filledBuy.has(mint)) continue;
          if (curve.complete) continue;
          if (curve.real_quote_reserves < PROBE_MIN_RQ_LAMPORTS) continue;
          const c = coins.get(mint);
          if (c === undefined) continue;
          if (slot - c.lastTradeSlot > PROBE_STALE_SLOTS) continue;
          // Keep only the recent window for the flow check.
          let cut = 0;
          while (cut < c.recent.length && c.recent[cut]![0] <= slot - PROBE_FLOW_WINDOW_SLOTS) cut++;
          if (cut > 0) c.recent.splice(0, cut);
          const rec = c.recent;
          if (rec.length === 0 || !rec[rec.length - 1]![1]) continue;
          let net = 0n;
          for (const [, isBuy, sol] of rec) net += isBuy ? sol : -sol;
          if (net < 0n) continue;
          cands.push(mint);
          if (cands.length >= 3) break;
        }
        for (const mint of cands) {
          if (orders.length >= cap || probes.size >= MAX_PROBES || openPos >= state.hello.caps.max_open_positions) break;
          if (free < PROBE_SIZE_LAMPORTS + txFee) break;
          const maxBuy = state.maxBuyLamports(mint);
          if (maxBuy < PROBE_SIZE_LAMPORTS) continue;
          orders.push({ side: 'buy', mint, quote_lamports: PROBE_SIZE_LAMPORTS, max_slippage_bps: 10_000 });
          free -= PROBE_SIZE_LAMPORTS + txFee;
          probes.set(mint, { stage: 0 });
          openPos += 1;
        }
      }
    }

    return orders;
  },
});
