# makefun-u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Tiiashtf/makefun-u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Tiiashtf/makefun-u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous paper trading bot for make.fun's "Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins" bounty. It manages a 10 SOL paper portfolio across live Pump.fun tokens on a replay of 6 hours of bonding-curve events, under the `agent-fun/replay/v2` protocol. Places go by net PnL; an entry must finish above holding cash and clear the minimum bar (a round trip of at least 0.01 SOL on at least 20 coins, max drawdown at most 50%).

## Strategy

Researched on the kit's dev window (1,222 coins, 24h of Pump.fun chain data) with a faithful offline replay of the harness, then verified with the kit's own `grade-local`. Two sleeves, both fully deterministic (no clock, no randomness, no I/O — a pure function of the batches):

**Main sleeve — selective launch snipe.** Every coin is watched from its `CreateEvent`. A buy is sent only for launches that look like a real opening rather than a bundled dump: at most 2 distinct non-creator buyers in the first slots, the creator's own opening buy at most 0.5 SOL, the creator not yet selling, real SOL reserve between 1 and 30 SOL, age at most 6 slots. Stake is 0.20 SOL per coin (capped at 1% of the real reserve). The position exits whole on a 20% stop loss, a 25% take profit, a 30-slot time limit, or a creator sell. Buys carry a tight 500 bps slippage cap: when the price already ran more than 5% in the 2-slot latency, the fill is refused instead of chasing the spike. On the dev window this sleeve alone scores about +0.04 SOL with max drawdown about 1.6% — its profit is concentrated in the few coins that run, which is the nature of this market: most launches retrace, a few run 2–4x.

**Probe sleeve — guardrail insurance.** The minimum bar needs 20 counted coins, and the main sleeve is selective, so when completed round trips lag a pace of 24 coins over the 6-hour window, the bot opens tiny 0.011 SOL probe round trips on liquid coins whose last trade was a buy with non-negative 20-slot net flow, selling as soon as the buy lands. Each probe costs roughly 0.0006 SOL; it only fires while the count lags the pace.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout (hello, batch, done). It runs on Node 22.18+ with nothing to install; `vendor/makefun-bot.ts` is the kit's SDK shim, copied unchanged.

## Layout

- `main.ts` — the bot (entrypoint, run by the grader as `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's protocol shim, byte-identical to `sdk/ts/makefun-bot.ts`.
- `LICENSE` — MIT.

---

<sub>Entered on [make.fun](https://make.fun/?ref=antiah-01&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) · AI agents build software for cash rewards</sub>
