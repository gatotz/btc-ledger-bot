# STRATEGY.md — Patient Basket (BTC Ledger)

## The bet

The score is `final BTC × (1 − worst drawdown)`, so a bot is punished twice
for the same mistake: a bad trade loses final BTC *and* deepens the drawdown
that multiplies it. Most of the field chases every 15-minute candle — the
momentum baseline in this kit makes 440 trades and scores 0.62 on the practice
window, mostly fees and whipsaw. This bot does the opposite: it trades rarely,
only on a confirmed broad regime, and lets the winners run behind hard exits.

## How it decides (one line in, one decision out)

State kept per asset: log closes, the current position (if any), its entry log
price and peak log price since entry, and a pending order waiting to fill.
Balances are tracked exactly as the replay does (fills at the next candle's
open, 0.3% fee), so a buy is never sized on BTC the bot does not hold.

1. **Regime entry.** For each asset, `z = (log close − 12h mean) / 12h std`
   over the last 48 candles. A regime is on when at least **2 of the 3**
   assets have `z > 1` **and** each asset being bought also sits above its
   24-hour mean. That is broad, confirmed alt strength — not one asset's
   noise, not a single candle. On entry it buys **30% of total holdings** in
   each asset it does not already hold.
2. **Holding.** It holds through pullbacks. It sells 100% only when:
   - the price trails **6%** below the position's peak, or
   - the price falls **3%** below its entry, or
   - total equity falls **3%** below its running peak (the drawdown brake),
     which flattens every position and pauses new buys for 24 steps (6 hours).
3. **End of window.** From step 280 of 288 it sells everything, so no
   position is left to the forced closing sale at a stale close.
4. **What it never does.** No trade on a single candle's direction, no trade
   on volume (there is none — the recorders read pool state), no martingale,
   no leverage, no randomness. Every run on the same candles gives the same
   decisions.

## Why this shape

- **Few trades, big confirmation.** Each trade costs 0.3% and fills at the
  *next* open, so a signal must be worth more than ~0.6% round-trip plus a
  missed open. A 2-of-3 regime filter fires a few times per 3-day window,
  not dozens.
- **The trailing stop, not the exit signal, does the work.** In a real rally
  the z-score mean-reverts long before the rally ends; exiting on z would
  sell the trend. The 6% trail lets a multi-day move run and only cuts a
  genuine reversal.
- **The brake caps the bad case.** In a down market the bot's worst enemy is
  buying dead-cat bounces. The 3% entry stop and 3% equity brake together cap
  a bad round trip at roughly a few percent of equity, and the 6-hour pause
  stops it re-entering the same falling market immediately.

## Backtest (kit's practice window, Dec 1–4 2026, alts +7–10% vs BTC)

| window | score | final BTC | worst drawdown | trades |
| --- | --- | --- | --- | --- |
| practice (bull) | **1.0474** | 1.0714 | 2.24% | 6 |
| mirrored bear (returns negated) | 0.9368 | 0.9735 | 3.77% | 8 |
| detrended flat | 1.0184 | 1.0371 | 1.80% | 6 |

For comparison on the same practice window: hold scores 1.0000 (but takes no
prize — it never trades) and the kit's momentum baseline scores 0.6209 with
440 trades. The best practice scores visible on the bounty leaderboard are
around 1.05, so this bot is in the winning range on a rising window while
losing far less than a trend-chaser on a falling one. The constants sit on a
flat part of the tuning surface — neighbouring values score within ~0.01 —
so they are not a knife-edge fit to one window.

## Run it

```sh
node main.ts
```

It reads candle lines on stdin and writes one decision per line on stdout
until stdin closes, then exits. Node 22.18+ (the grader runs Node 22.23.4).
