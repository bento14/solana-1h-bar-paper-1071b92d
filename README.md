# Solana 1H Bar Paper Sprint Bot

[![make.fun · u-bryanphan-solana-1h-bar-paper-1071b92d](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/bento14/solana-1h-bar-paper-1071b92d/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/bento14/solana-1h-bar-paper-1071b92d/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)

Deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-forward-72h`, ranked by net PnL). Paper money only; no real funds.

## Strategy

- **Seed:** bar 0 buys a small 5% basket across every priced symbol, banking
  most of the minimum-trade guardrail without committing size pre-signal.
- **Rotation:** every 12 bars, symbols are scored by the average of their
  6-bar and 12-bar returns and ranked risk-adjusted
  (`score / (volatility + 0.002)`); the top 4 are held at up to 24% each.
- **Adaptive floor:** in a broadly negative tape (median score <= 0) a symbol
  must clear +2% average momentum or capital stays in cash — beating
  buy-and-hold in a falling window is mostly about not holding losers.
- **Risk controls:** 3%-of-equity resize deadband (fees are 15bps/side),
  10% per-position trailing stop, sells one batch before buys, and a late
  guardrail top-up so the trade count never finishes under the minimum.
- **Determinism:** no clock, randomness, network, or environment reads, so
  both graded executions produce byte-identical action logs.

Variants were graded head-to-head on the dev window and sliced by rolling
72-bar windows, first/last 72 bars, a mirrored up-trend, and 2x fees before
choosing these parameters; the chosen variant beat the buy-and-hold,
momentum, and hold-cash baselines on the dev window with guardrails met.

## Run

The grader runs `node main.ts`; `vendor/makefun-bars.ts` is the kit SDK shim
speaking the `agent-fun/bars-replay/v1` line protocol on stdin/stdout.
