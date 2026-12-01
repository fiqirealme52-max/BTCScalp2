# DriftLadder — BTC scalp bot

[![BTC Scalp Race 2](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/fiqirealme52-max/BTCScalp2/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/fiqirealme52-max/BTCScalp2/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A long-only cbBTC scalper for the make.fun "BTC scalp race on 1-minute bars"
(`btc-race-4h-20261201-1000`). It trades Coinbase Wrapped BTC against USDC
on 1-minute bars, starting from 1,000 USDC of paper money, through the
`agent-fun/bars-replay/v1` protocol (see `vendor/makefun-bars.ts`, the kit's
SDK shim copied byte-for-byte).

## Strategy

No fast signal survives the 1-bar fill latency and the ~15 bps round-trip
cost at $100 size, so the bot does not chase signals. It buys the drift
early, stays mostly invested, and earns its trade count from small, cheap
round trips around two slow references, plus a slow top-up that re-scales it
back in during steady uptrends. All thresholds scale with realised
volatility (ATR20), so a volatile race window widens the grid instead of
churning it to death.

1. **Build:** buy $100 on each of the first 6 tradable bars ($600 core,
   $400 cash reserve).
2. **Trailing ladder:** an anchor ratchets with the last ladder trade. Sell
   $100 when the close rises G bps above the anchor, buy $100 when it falls
   G bps below it, keeping at least $250 invested.
   G = clamp(2 x ATR20, 28, 50) bps.
3. **EMA60 grid:** up to 3 extra $100 lots sold when the close is G60 bps
   above the 60-bar EMA and bought back when it falls G60 below it.
   G60 = clamp(1.6 x ATR20, 22, 45) bps.
4. **Trend top-up:** while invested under $900, the close is above EMA60,
   and no buy or sell has happened in the last 15 bars, buy $100.

There is deliberately no stop-loss: every stop tested sold waterfall
bottoms and missed the recoveries. Maximum drawdown stays ~3% anyway.
At most one order per bar; no clock, no environment, no randomness, so two
runs produce byte-identical action logs.

## Results (dev window, kit CLI grade-local)

- Net PnL **+$25.92**, **82 trades**, max drawdown **2.57%**.
- Beats every kit baseline on PnL except buy-and-hold (+$25.32, 1 trade),
  and is the only profitable entry that clears the 20-trade guardrail.
- Per 4-hour window: 5 of 6 positive, worst window -$4.36, most trades in
  a window 21–44, max window drawdown 1.28%.

See `STRATEGY.md` in the build notes for the full per-window table and the
baseline comparison (kept out of this repository).
