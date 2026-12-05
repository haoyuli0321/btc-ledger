# BTC Ledger — Strategy

## How the bot decides

The bot trades ETH, SOL and RAY against BTC on 15-minute candles, one
decision per line, with no network and no randomness.

**Trend entry (per asset).** A fast EMA (8 candles, 2 hours) and a slow EMA
(24 candles, 6 hours) on closes, seeded with the first close seen. The bot
buys when the fast EMA rises 0.8% above the slow EMA. The 6-hour slow EMA
means the bot only acts on moves that persist for hours, not on 15-minute
noise — at 0.3% per trade, chasing every wiggle would lose more in fees
than it gains.

**Trend exit (per asset).** The bot sells everything when the fast EMA falls
1.2% below the slow EMA. The exit band is wider than the entry band on
purpose: positions are given room to breathe so ordinary pullbacks do not
shake them out.

**Position size.** Each entry buys 33% of total holdings. At most about a
third of the book rides any single asset, and a third stays in BTC unless
all three assets trend at once. If a 33% buy would not fit the free BTC
balance, the bot tries 20% instead, then skips the trade.

**Drawdown control.** Once in a position, the bot tracks the highest close
since entry and sells everything if the close falls 5% below that peak.
The score is final BTC times one minus the worst drawdown, so a losing
position is cut before it can drag the equity curve down. There is no
separate portfolio-level stop: the per-asset trailing stop plus the trend
exit already cap how far any position can fall, and a portfolio stop
tested worse — it fired on ordinary dips and sold the bottom of rallies.

**What the bot does not do.** It never trades on the open/high/low of the
current candle beyond the close, never uses volume (it is always 0), never
shorts, and never holds a position it cannot model: it replicates the
ledger exactly (integer pBTC arithmetic, 0.3% fee, fills at the next
candle's open) so it always knows its BTC balance, its positions, and
whether a buy would be rejected for insufficient funds.

## Why these numbers

Measured on the practice window (2026-12-01 to 2026-12-04, 288 steps) with
an exact replay of the ledger, and stress-tested on synthetic windows built
from it (the window played backwards, the window inverted into a selloff,
each half alone, and eight block-bootstrap resamples):

- Holding the three assets from the start scores 1.054 on the practice
  window but 0.82 on the inverted (selloff) window — it is a bet that the
  final window rallies, and it loses badly when it does not.
- The house momentum baseline (buy 20% on an up candle, sell on a down
  candle) scores 0.62 on the practice window: 440 trades of fee churn.
- This bot scores **1.046 on the practice window** (final 1.067 BTC, worst
  drawdown 1.95%, 3 trades, 0 rejected decisions) and stays between 0.96
  and 1.11 across all thirteen test windows, with a mean of 1.018. It
  makes no trades at all on the two selloff windows — in a steady decline
  the fast EMA never rises 0.8% above the slow one, so the bot simply
  stays in BTC.
- Neighbouring parameters (EMA 6/18, 10/30, 8/32, 12/48; thresholds
  0.6%–1.0%; trailing stops 4%–6%) all score within a few tenths of a
  percent of this one, so the result does not hinge on a finely tuned
  constant.

## Risks and limits

- The final window is a different three days. If all three assets rally
  hard from the first candle, the bot enters late (it needs a trend to
  form) and scores below a bot that bought at the open.
- If the window whipsaws — repeated short rallies that reverse within
  hours — the bot can buy near a top and sell near a bottom a few times.
  The wide exit band and the 5% trailing stop limit, but do not remove,
  that cost.
- The bot cannot know the last step, so an order decided on it never
  fills; that is harmless (the replay rejects it).
