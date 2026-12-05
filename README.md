# BTC Ledger Bot

A trading bot for the make.fun BTC Ledger bounty. It trades ETH, SOL and RAY
against BTC on 15-minute candles, one decision per line, with no network
access and no randomness: the same input always gives the same answers.

## Strategy

- **Trend entry (per asset):** a fast EMA (8 candles, 2 h) against a slow EMA
  (24 candles, 6 h) on closes. Buy 33% of total holdings when the fast EMA
  rises 0.8% above the slow EMA.
- **Trend exit:** sell everything when the fast EMA falls 1.2% below the
  slow EMA. The wider exit band keeps ordinary pullbacks from shaking
  positions out.
- **Drawdown control:** a 5% trailing stop from the highest close since
  entry. The score multiplies final BTC by one minus the worst drawdown, so
  losing positions are cut early.
- **Exact ledger model:** the bot replicates the replay (integer pBTC
  arithmetic, 0.3% fee, fills at the next candle's open, pending-buy spend
  reservation), so it always knows its BTC balance, its positions, and
  whether a buy would fit. A 33% buy that would not fit falls back to 20%,
  then skips.

See [STRATEGY.md](STRATEGY.md) for the reasoning and the measurements
behind each number.

## Results

- Practice window (official grade-local): score **1.046** — final 1.067 BTC,
  worst drawdown 1.95%, 3 trades, 0 rejected decisions.
- Stress-tested on 13 windows (practice, inverted selloff, time-reversed,
  each half alone, 8 block-bootstrap resamples): mean score 1.018, min 0.958;
  makes no trades at all on selloff windows.

## Run

```sh
node main.ts < candles.jsonl > decisions.jsonl
```

One JSON object per line in, one decision per line out (`hold`, `buy`, or
`sell` with a whole-number `pct` from 20 to 100). Requires Node.js 22.18 or
later (runs its TypeScript as-is, no build step, no dependencies).
