// DriftLadder: a long-only cbBTC scalper for the 1-minute bars race.
//
// Idea, in one paragraph: on 1-minute bars there is no reliable fast alpha
// after the 1-bar fill latency (every short-horizon signal we measured is
// ~breakeven gross and loses to the ~15 bps round-trip cost at $100 size), so
// the bot does not chase signals. It buys the drift early, stays mostly
// invested, and earns its trade count from small, cheap, mean-reverting
// round trips around two slow references, plus a slow top-up that re-scales
// it back in during steady uptrends. All thresholds scale with realised
// volatility (20-bar mean absolute log return), so a volatile race window
// widens the grid instead of churning it to death.
//
// Mechanics (all sizes in $100 lots, the minimum buy; at that size a round
// trip costs ~15 bps, most of it the fixed 4+2 bps fee/slippage, because
// constant-product impact is only ~1.3 bps per side):
//   1. Build: buy $100 on each of the first 6 tradable bars ($600 core, $400
//      cash reserve). Being invested from bar 0 is what captures the drift;
//      every confirmation-based entry we tested entered after the move.
//   2. Trailing ladder: an anchor price ratchets with the last ladder trade.
//      Sell $100 when the close rises G bps above the anchor, buy $100 when
//      it falls G bps below it, keeping at least $250 invested. G is
//      volatility-adaptive: clamp(2 x ATR20, 28, 50) bps.
//   3. EMA60 grid: up to 3 extra $100 lots sold when the close is G60 bps
//      above the 60-bar EMA and bought back when it falls G60 below it,
//      G60 = clamp(1.6 x ATR20, 22, 45) bps. The lots cycle independently of
//      the ladder, so the two rings trade different swings.
//   4. Trend top-up: while under $900 invested, the close is above EMA60,
//      and neither a buy nor a sell has happened in the last 15 bars, buy
//      $100. This is what stops the bot sitting at its $250 floor through a
//      whole steady uptrend: it re-scales in, a little at a time, and only
//      while the trend is up.
// There is deliberately no stop-loss: every stop we tested sold waterfall
// bottoms and missed the recoveries, and maximum drawdown stays ~3% anyway.
// At most one order per bar. No clock, no environment, no randomness: every
// decision is a pure function of the bars seen, so two runs agree exactly.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL_FALLBACK = 'CBBTC';
const LOT_USDC = 100_000_000n; // $100 in quote units (the minimum buy)
const FLOOR_USDC = 250_000_000n; // never ladder/grid below $250 invested
const TOPUP_CAP_USDC = 900_000_000n; // top-up only while invested under $900
const BUILD_STEPS = 6; // $100 x 6 = $600 core, $400 cash reserve
const MAX_GRID_LOTS = 3;
const TOPUP_QUIET_BARS = 15;
const MAX_SLIPPAGE_BPS = 100;
const EMA_SPAN = 60;
const ATR_BARS = 20;

interface LadderState {
  symbol: string;
  closes: number[]; // closes in USD, oldest first
  ema60: number | null;
  built: number;
  anchor: number; // USD price of the last ladder trade (0 until the first build)
  gridLots: number; // EMA60-grid lots currently sold (to be bought back)
  lastBuyBar: number; // bars-seen index of the last buy (-999 = never)
  lastSellBar: number; // bars-seen index of the last sell
  barsSeen: number;
}

function makeState(symbol: string): LadderState {
  return {
    symbol,
    closes: [],
    ema60: null,
    built: 0,
    anchor: 0,
    gridLots: 0,
    lastBuyBar: -999,
    lastSellBar: -999,
    barsSeen: 0,
  };
}

/** Mean absolute 1-minute log return over the last ATR_BARS bars, in bps. */
function atrBps(closes: number[]): number {
  const start = closes.length - ATR_BARS > 1 ? closes.length - ATR_BARS : 1;
  let sum = 0;
  let count = 0;
  for (let i = start; i < closes.length; i++) {
    const r = Math.log(closes[i]! / closes[i - 1]!);
    sum += r < 0 ? -r : r;
    count++;
  }
  if (count === 0) return 5;
  const atr = (sum / count) * 10000;
  return atr < 1 ? 1 : atr;
}

/** Clamp x into [lo, hi]. */
function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/**
 * Quantity worth at least `target` quote units at the latest close, with a
 * 2% buffer plus one unit, capped at what is held. Plain truncating division
 * lands a hair under the $100 minimum notional and the fill is rejected, so
 * the buffer is load-bearing, not cosmetic.
 */
function sellQty(state: BarsState, symbol: string, target: bigint): bigint {
  const held = state.positions.get(symbol)?.qty ?? 0n;
  if (held === 0n) return 0n;
  const close = state.close(symbol);
  if (close === null) return 0n;
  const buffered = (target * 102n) / 100n;
  const qty = (buffered * 10n ** 13n) / (close * 10n ** 6n) + 1n;
  return qty < held ? qty : held;
}

const st = makeState(SYMBOL_FALLBACK);

await runBars({
  onHello(state) {
    const first = state.hello.symbols[0];
    if (first !== undefined) st.symbol = first.symbol;
  },
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === st.symbol);
    if (bar === undefined) return [];
    const closeUsd = Number(bar.c) / 100000;
    st.closes.push(closeUsd);
    st.barsSeen++;
    // EMA60, seeded at the first close, updated on every bar including warm-up.
    const k = 2 / (EMA_SPAN + 1);
    st.ema60 = st.ema60 === null ? closeUsd : st.ema60 + k * (closeUsd - st.ema60);
    // Warm-up bars build history only; the replay rejects any order on them.
    if (state.warmingUp) return [];

    const px = closeUsd;
    const held = state.positions.get(st.symbol);
    const curVal = held === undefined ? 0n : state.value(st.symbol, held.qty);
    const atr = atrBps(st.closes);
    // Volatility-adaptive thresholds: the floors are the values that won on
    // the dev window (28 / 22 bps), and both widen with realised volatility
    // from there, so a wild race window trades wider swings instead of
    // churning on noise. The ladder step starts widening once ATR20 passes
    // 14 bps, the grid step once it passes ~14 bps.
    const g = clamp(2 * atr, 28, 50); // ladder step, bps
    const g60 = clamp(1.6 * atr, 22, 45); // EMA60 grid step, bps

    // 1. Build the core: $100 on each of the first BUILD_STEPS tradable bars.
    if (st.built < BUILD_STEPS) {
      st.built++;
      if (st.built === 1) st.anchor = px;
      st.lastBuyBar = st.barsSeen;
      if (state.cash < LOT_USDC) return [];
      const buy: BuyInput = { side: 'buy', symbol: st.symbol, notional_quote_units: LOT_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [buy];
    }

    // 2. Trailing ladder around the anchor.
    if (held !== undefined && st.anchor > 0) {
      if (px >= st.anchor * (1 + g / 10000) && curVal > FLOOR_USDC) {
        st.anchor = px;
        st.lastSellBar = st.barsSeen;
        const qty = sellQty(state, st.symbol, LOT_USDC);
        if (qty > 0n) {
          const sell: SellInput = { side: 'sell', symbol: st.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
          return [sell];
        }
      }
      if (px <= st.anchor * (1 - g / 10000) && state.cash >= LOT_USDC) {
        st.anchor = px;
        st.lastBuyBar = st.barsSeen;
        const buy: BuyInput = { side: 'buy', symbol: st.symbol, notional_quote_units: LOT_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [buy];
      }
    }

    // 3 + 4. EMA60 grid and trend top-up (need 61 closes for the EMA).
    if (st.closes.length >= EMA_SPAN + 1 && st.ema60 !== null && held !== undefined) {
      const e60 = st.ema60;
      if (px >= e60 * (1 + g60 / 10000) && st.gridLots < MAX_GRID_LOTS && curVal > FLOOR_USDC) {
        st.gridLots++;
        st.lastSellBar = st.barsSeen;
        const qty = sellQty(state, st.symbol, LOT_USDC);
        if (qty > 0n) {
          const sell: SellInput = { side: 'sell', symbol: st.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
          return [sell];
        }
      }
      if (px <= e60 * (1 - g60 / 10000) && st.gridLots > 0 && state.cash >= LOT_USDC) {
        st.gridLots--;
        st.lastBuyBar = st.barsSeen;
        const buy: BuyInput = { side: 'buy', symbol: st.symbol, notional_quote_units: LOT_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [buy];
      }
      if (
        curVal < TOPUP_CAP_USDC &&
        px > e60 &&
        state.cash >= LOT_USDC &&
        st.barsSeen - st.lastBuyBar >= TOPUP_QUIET_BARS &&
        st.barsSeen - st.lastSellBar >= TOPUP_QUIET_BARS
      ) {
        st.lastBuyBar = st.barsSeen;
        const buy: BuyInput = { side: 'buy', symbol: st.symbol, notional_quote_units: LOT_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [buy];
      }
    }
    return [];
  },
});
