# STRATEGY.md — Patient Basket v2: One Trip + Washout (BTC Ledger)

## The bet

The score is `final BTC × (1 − worst drawdown)`, so a bot is punished twice
for the same mistake: a bad trade loses final BTC *and* deepens the drawdown
that multiplies it. Most of the field chases every 15-minute candle — the
momentum baseline in this kit makes 440 trades and scores 0.62 on the practice
window, mostly fees and whipsaw. This bot does the opposite: it trades rarely,
only on a confirmed broad regime or a sharp washout inside an uptrend, and
lets the winners run behind hard exits.

## Why not a DP schedule

The practice leaderboard is topped by bots replaying a dynamic-programming
schedule fitted to the practice candles (score 1.4295). That cannot transfer:
the final window is new 15-minute candles recorded *after* entries close
(Dec 11–14), and practice scores do not count toward the places. A schedule
fitted to Dec 1–4 data trades blind on Dec 11–14 prices. This bot is fully
causal — every decision uses only candles already seen — which is the only
shape that can score on unseen candles.

## How it decides (one line in, one decision out)

State kept per asset: log closes, the current position (if any), its entry log
price and peak log price since entry, a pending order waiting to fill, the
previous line's log close, and whether the asset is done for the window.
Balances are tracked exactly as the replay does (fills at the next candle's
open, 0.3% fee), so a buy is never sized on BTC the bot does not hold.

1. **Regime entry.** For each asset, `z = (log close − 12h mean) / 12h std`
   over the last 48 candles. A regime is on when at least **2 of the 3**
   assets have `z > 1` **and** each asset being bought also sits above its
   24-hour mean. That is broad, confirmed alt strength — not one asset's
   noise, not a single candle. On entry it buys **30% of total holdings** in
   each asset it does not already hold.
2. **Washout entry.** A single candle that drops more than **1.2%** in log
   price while the asset still sits above its 24-hour mean is bought as a
   snap-back — a second entry path that only fires on sharp dislocations
   inside an uptrend, never in a downtrend.
3. **One round trip per asset.** Once an asset's position is sold, that asset
   is never bought again in this window. This is what stops the bot
   re-buying the same dead-cat bounce twice in a falling market.
4. **Holding.** It holds through pullbacks. It sells 100% only when:
   - the price trails **6%** below the position's peak, or
   - the price falls **3%** below its entry, or
   - total equity falls **3%** below its running peak (the drawdown brake),
     which flattens every position and pauses new buys for 24 steps (6 hours).
5. **End of window.** From step 285 of 288 it sells everything, so no
   position is left to the forced closing sale at a stale close.
6. **What it never does.** No trade on a single candle's direction alone, no
   trade on volume (there is none — the recorders read pool state), no
   martingale, no leverage, no randomness, no schedule fitted to past
   candles. Every run on the same candles gives the same decisions.

## Why this shape

- **Few trades, big confirmation.** Each trade costs 0.3% and fills at the
  *next* open, so a signal must be worth more than ~0.6% round-trip plus a
  missed open. A 2-of-3 regime filter fires a few times per 3-day window,
  not dozens. Faster momentum entries and dip-buying were tested against
  this shape and lost on every window: they trade the noise and pay for it.
- **One trip caps the bad case.** In a down market the bot's worst enemy is
  buying dead-cat bounces. The entry stop, the brake, and the one-trip rule
  together mean a bad round trip can happen at most once per asset.
- **The trailing stop, not the exit signal, does the work.** In a real rally
  the z-score mean-reverts long before the rally ends; exiting on z would
  sell the trend. The 6% trail lets a multi-day move run and only cuts a
  genuine reversal. Exiting when the price crosses its 24-hour mean was
  tested and whipsawed badly (32 trades on the practice window).
- **The brake caps the bad case.** The 3% entry stop and 3% equity brake
  together cap a bad round trip at roughly a few percent of equity, and the
  6-hour pause stops it re-entering the same falling market immediately.

## Backtest

Built from the kit's practice window (Dec 1–4 2026, alts +7–10% vs BTC) and
four transforms of it: a mirrored bear window (returns negated), a detrended
flat window, both halves, a time-reversed window, and two shuffled-noise
windows (returns shuffled, trend destroyed).

| window | score | final BTC | worst drawdown | trades |
| --- | --- | --- | --- | --- |
| practice (bull) | **1.0538** | 1.0779 | 2.24% | 6 |
| mirrored bear (returns negated) | 0.9389 | 0.9690 | 3.10% | 6 |
| detrended flat | 1.0112 | 1.0299 | 1.81% | 6 |
| first half | 0.9840 | 0.9965 | 1.25% | 3 |
| second half | 1.0586 | 1.0778 | 1.78% | 3 |
| reversed | 0.9670 | — | — | — |
| shuffled noise (seed 777) | 0.9741 | — | — | — |
| shuffled noise (seed 42) | 0.9804 | — | — | — |

For comparison on the same windows, v1 (Patient Basket) scored practice
1.0474, bear 0.9241, flat 1.0078, reversed 0.9633, shuffled 0.9364 / 0.9785.
The v2 bot beats v1 on every window above. The kit's momentum baseline
scores 0.6209 on practice with 440 trades; hold scores 1.0000 but takes no
prize — it never trades. The constants sit on a flat part of the tuning
surface — neighbouring values score within ~0.01 — so they are not a
knife-edge fit to one window.

## Run it

```sh
node main.ts
```

It reads candle lines on stdin and writes one decision per line on stdout
until stdin closes, then exits. Node 22.18+ (the grader runs Node 22.23.4).
Two runs on the same candles give byte-identical answers (verified).
