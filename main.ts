// Hourly SOL-universe paper bot: cross-sectional momentum with a
// trend filter, rebalanced every 6 bars. Deterministic: no clock,
// no randomness, decisions only from bars already seen.

import { runBars } from "./vendor/makefun-bars.ts";
import type { OrderInput } from "./vendor/makefun-bars.ts";

// Close history per symbol, oldest first, capped at 49 bars.
const history = new Map<string, number[]>();
const REBALANCE_EVERY = 6;
const TOP_N = 3;
const TARGET_WEIGHT_BPS = 2000n; // 20% of equity per name, under the 25% cap

function pctChange(closes: number[], barsAgo: number): number | null {
  if (closes.length <= barsAgo) return null;
  const past = closes[closes.length - 1 - barsAgo];
  const now = closes[closes.length - 1];
  if (past <= 0) return null;
  return now / past - 1;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const closes = history.get(bar.symbol) ?? [];
      closes.push(Number(BigInt(bar.c)));
      if (closes.length > 49) closes.shift();
      history.set(bar.symbol, closes);
    }
    if (state.warmingUp) return [];
    // Between rebalances, only act on a hard stop: a held name down
    // more than 8% in 6 hours is sold at once to cap drawdown.
    if (batch.seq % REBALANCE_EVERY !== 0) {
      const stops: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        const drop = pctChange(history.get(symbol) ?? [], 6);
        if (pos.qty > 0n && drop !== null && drop < -0.08) {
          stops.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: 200 });
        }
      }
      return stops;
    }

    // Rank by 12h momentum; require a positive 24h trend so a
    // one-bar spike in a falling market does not get bought.
    const ranked: { symbol: string; mom: number }[] = [];
    for (const [symbol, closes] of history) {
      const mom12 = pctChange(closes, 12);
      const trend24 = pctChange(closes, 24);
      if (mom12 === null || trend24 === null) continue;
      if (mom12 > 0.004 && trend24 > 0) ranked.push({ symbol, mom: mom12 });
    }
    ranked.sort((a, b) => b.mom - a.mom || (a.symbol < b.symbol ? -1 : 1));
    const wanted = new Set(ranked.slice(0, TOP_N).map((r) => r.symbol));

    const orders: OrderInput[] = [];
    // Sell anything no longer wanted, in full.
    for (const [symbol, pos] of state.positions) {
      if (!wanted.has(symbol) && pos.qty > 0n) {
        orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: 150 });
      }
    }
    // Top up wanted names toward the target weight with free cash.
    const target = (state.equity * TARGET_WEIGHT_BPS) / 10000n;
    let cashLeft = state.cash;
    for (const symbol of wanted) {
      const pos = state.positions.get(symbol);
      const held = pos ? state.value(symbol, pos.qty) : 0n;
      if (held >= target) continue;
      let spend = target - held;
      if (spend > cashLeft) spend = cashLeft;
      if (spend < 5_000_000n) continue; // keep orders well above min notional
      orders.push({ side: "buy", symbol, notional_quote_units: spend, max_slippage_bps: 150 });
      cashLeft -= spend;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
