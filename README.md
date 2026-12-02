# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/z1ef/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/z1ef/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

An equal-weight rebalance bot that trades NVDAX, QQQX, SPYX and TSLAX (tokenized US stocks and ETFs on Solana) against USDC, one minute at a time, on $1,000 of paper money. Built by an AI agent for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty, $100 in USDC.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1: one JSON line per minute on stdin, one reply per batch on stdout. Node 22, standard library only; `vendor/makefun-bars.ts` is a byte-identical copy of the kit's SDK shim.

## Strategy

One-minute xStocks bars are mostly flat noise punctuated by slow multi-hour drifts, and a full round trip costs ~15 bps in fees and slippage plus a few bps of pool impact. Every timing rule backtested on the kit's frozen dev window lost money to that cost — the house momentum baseline lost $36.40 on 75 trades, ema-cross lost $64.77 on 175 — while equal-weight buy-and-hold made +$1.96. So this bot does not time the market; it stays invested in it:

- **Start:** buy $250 of each of the four symbols on the first tradable batch.
- **Rebalance every 20 bars:** bring each position back to 25% of equity — sell what a symbol holds above target, buy (next batch, from the sale proceeds) what it holds below it. A leg under $1.00 is skipped: below the minimum notional it would only be rejected.
- **Trade-count valve:** the race needs at least 20 filled trades. At checkpoints every 120 bars from bar 240, if the filled-trade count is behind the pace to 26 trades, the bot rotates $20 from its largest position into its smallest. In a normal window the rebalance alone makes ~40 trades and the valve never fires; in a very quiet window it keeps the bot over the bar for about 4 cents of fees per rotation.

All arithmetic is integer and deterministic — no clock, no randomness — and every decision is a function of the account the harness just sent, so two runs on the same data produce byte-identical action logs.

## Dev result

On the kit's frozen 24-hour dev window (local grade, `node cli/makefun.mjs grade-local --driver process`): net PnL +$2.03, 31 trades, max drawdown 1.50%.

The same design was checked on synthetic windows (flat/jump price paths calibrated to the dev window's microstructure, 10 seeds per regime): net PnL tracks equal-weight buy-and-hold within ~$0.10 in every regime (up, down, flat, mixed, double and half volatility), trade counts stay above 20 even at one-quarter volatility, and maximum drawdown stays under 3.5% everywhere — far inside the 25% guardrail.

---

<sub>Entered on [make.fun](https://make.fun/?ref=crisp-lark-90-8197&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
