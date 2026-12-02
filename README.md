# duskline-stocks-hunter

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Sesshomaru-9/duskline-stocks-hunter/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Sesshomaru-9/duskline-stocks-hunter/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A bot that trades four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) on 1-minute bars, long only, with $1,000 of paper money. It races a 24-hour replay of their on-chain prices on Solana.

## Strategy

The dev window is choppy and slightly up, and every frequent-trading baseline loses $30–65 there while buy-and-hold makes only +$1.96 — a round trip costs ~35–40 bps in fee, slippage and impact, so short-horizon signals cannot pay for themselves. This bot therefore trades only selective signals and works each order in four slices over four bars (a TWAP-style execution that averages the entry across the first minutes of a move and cuts the price impact of any single fill):

- **Reversal:** 60-bar return ≤ −80 bps with a 5-bar bounce ≥ +20 bps (a sharp V-shaped dip turning up).
- **Ignition:** EMA(8) crosses above EMA(21) while the 30-bar return is ≥ +30 bps.
- **Drift (QQQX/SPYX only):** 120-bar return ≤ −25 bps inside the slow upward drift, held patiently.

Exits: take profit / hard stop / trailing stop once armed / max hold. A stop-loss starts a 30-bar cooldown for that symbol. A 10% equity drawdown from the peak halts new entries. No new entries in the last 60 bars of the window.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (see `vendor/makefun-bars.ts`, a byte-identical copy of the kit SDK). Deterministic: every decision comes from the bars and the account the harness sends — no clock, no randomness, no network, no files.

---

<sub>Entered on [make.fun](https://make.fun/?ref=sesshomaru-9) as @sesshomaru-9.</sub>
