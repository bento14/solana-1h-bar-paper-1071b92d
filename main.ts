// Solana 1H Bar Paper Sprint bot (paper only, deterministic).
//
// Idea: the prize needs beating buy-and-hold on a 72-bar forward window, so
// capital preservation in a falling tape matters as much as upside capture.
//   - Bar 0: seed a small 5% basket across every priced symbol. This keeps
//     some upside if the window rips from the open and banks most of the
//     >=8-trade guardrail without committing real size before any signal.
//   - Every 12 bars from bar 12: score each symbol by the average of its
//     6-bar and 12-bar returns, ranked risk-adjusted (score / (vol + 0.002)).
//     Hold the top 4 at up to 24% each (under the 25% weight cap).
//   - Adaptive floor: when the median score is positive the floor is 0
//     (participate); when the tape is broadly negative a symbol must clear
//     +2% average momentum or the money stays in cash instead.
//   - A 3%-of-equity resize deadband avoids paying 15bps/side for noise.
//   - A 10% trailing stop per position cuts a name that rolls over hard
//     between rebalances.
//   - Sells go out one batch before buys (sell proceeds never fund a buy in
//     the same reply), and a late guardrail top-up guarantees trade count.
// No clock, no randomness, no network, no environment reads: the two graded
// executions produce byte-identical action logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SEED_FRACTION = 0.05;
const REBALANCE_EVERY = 12;
const FIRST_REBALANCE = 12;
const TOP_N = 4;
const TARGET_WEIGHT = 0.24;
const BEAR_FLOOR = 0.02;
const RESIZE_DEADBAND = 0.03;
const TRAILING_STOP = 0.1;
const MAX_SLIPPAGE_BPS = 1000;

const closes = new Map<string, number[]>();
const peakClose = new Map<string, number>();
let seeded = false;
let ordersSent = 0;
let pendingBuys: { symbol: string; fraction: number }[] | null = null;

function record(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const c = state.close(symbol);
    const arr = closes.get(symbol) ?? [];
    arr.push(c === null ? NaN : Number(c));
    closes.set(symbol, arr);
    if (c !== null && state.positions.has(symbol)) {
      const v = Number(c);
      peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? v, v));
    }
  }
}

interface Scored {
  symbol: string;
  score: number;
  rank: number;
}

function scoreAll(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const h = closes.get(symbol) ?? [];
    if (h.length <= 12) continue;
    const now = h[h.length - 1];
    const back6 = h[h.length - 7];
    const back12 = h[h.length - 13];
    if (!Number.isFinite(now) || !Number.isFinite(back6) || !Number.isFinite(back12)) continue;
    const score = (now / back6 - 1 + (now / back12 - 1)) / 2;
    const rets: number[] = [];
    for (let i = h.length - 12; i < h.length; i++) {
      if (Number.isFinite(h[i]) && Number.isFinite(h[i - 1]) && h[i - 1] > 0) {
        rets.push(Math.log(h[i] / h[i - 1]));
      }
    }
    const mean = rets.reduce((a, b) => a + b, 0) / Math.max(1, rets.length);
    const vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, rets.length));
    out.push({ symbol, score, rank: score / (vol + 0.002) });
  }
  return out;
}

function buyOrders(state: BarsState, wants: { symbol: string; fraction: number }[]): OrderInput[] {
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const w of wants) {
    if (state.close(w.symbol) === null) continue;
    const target = BigInt(Math.floor(Number(state.equity) * w.fraction));
    const held = state.value(w.symbol, state.positions.get(w.symbol)?.qty ?? 0n);
    let need = target - held;
    const room = state.weightRoom(w.symbol);
    if (need > room) need = room;
    if (need > cashLeft) need = cashLeft;
    // Deadband: skip top-ups too small to matter after fees.
    if (held > 0n && need < BigInt(Math.floor(Number(state.equity) * RESIZE_DEADBAND))) continue;
    if (need < minNotional || need <= 0n) continue;
    orders.push({ side: 'buy', symbol: w.symbol, notional_quote_units: need, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= need;
  }
  ordersSent += orders.length;
  return orders;
}

function sellAll(state: BarsState, symbols: string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const symbol of symbols) {
    const p = state.positions.get(symbol);
    if (!p || p.qty === 0n) continue;
    orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    peakClose.delete(symbol);
  }
  ordersSent += orders.length;
  return orders;
}

await runBars({
  onBatch(state, batch) {
    record(state);
    if (state.warmingUp) return [];
    const seq = batch.seq - state.warmupBars;

    // Buys queued behind last batch's sells fill from the freed cash now.
    if (pendingBuys !== null) {
      const wants = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, wants);
    }

    if (!seeded) {
      seeded = true;
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      const each = SEED_FRACTION / priced.length;
      return buyOrders(state, priced.map((symbol) => ({ symbol, fraction: each })));
    }

    // Trailing stop between rebalances.
    const stopped: string[] = [];
    for (const symbol of state.positions.keys()) {
      const c = state.close(symbol);
      const peak = peakClose.get(symbol);
      if (c !== null && peak !== undefined && Number(c) < peak * (1 - TRAILING_STOP)) {
        stopped.push(symbol);
      }
    }
    const isRebalance = seq >= FIRST_REBALANCE && (seq - FIRST_REBALANCE) % REBALANCE_EVERY === 0;
    if (stopped.length > 0 && !isRebalance) return sellAll(state, stopped);

    // Guardrail insurance: never finish under the 8-trade minimum.
    if (seq >= 54 && ordersSent < 10) {
      const scored = scoreAll(state).sort((a, b) => b.rank - a.rank);
      const picks = scored.slice(0, 2).map((s) => ({ symbol: s.symbol, fraction: 0.02 }));
      if (picks.length > 0) return buyOrders(state, picks);
    }

    if (!isRebalance) return [];

    const scored = scoreAll(state);
    if (scored.length === 0) return [];
    const sortedScores = scored.map((s) => s.score).sort((a, b) => a - b);
    const median = sortedScores[Math.floor(sortedScores.length / 2)];
    const floor = median > 0 ? 0 : BEAR_FLOOR;
    const want = scored
      .filter((s) => s.score > floor)
      .sort((a, b) => b.rank - a.rank)
      .slice(0, TOP_N)
      .map((s) => s.symbol);

    const sells = [...state.positions.keys()].filter((s) => !want.includes(s) || stopped.includes(s));
    const wants = want
      .filter((s) => !stopped.includes(s))
      .map((symbol) => ({ symbol, fraction: TARGET_WEIGHT }));

    if (sells.length > 0) {
      pendingBuys = wants;
      return sellAll(state, sells);
    }
    return buyOrders(state, wants);
  },
});
