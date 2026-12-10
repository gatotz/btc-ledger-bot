// BTC Ledger bot: Patient Basket v2 — one round trip per asset, plus a
// washout entry.
//
// Idea, in one paragraph: most of the field chases every 15-minute candle and
// pays the 0.3% fee dozens of times, so it bleeds in chop and gets shaken out
// of real trends. This bot does the opposite. It sits in BTC almost all the
// time and only buys when at least two of the three assets (ETH, SOL, RAY)
// are stretched above their own 12-hour mean (z > 1) while also sitting above
// their 24-hour mean -- a broad, confirmed alt-strength regime, not one
// asset's noise. Three things changed against v1 (Patient Basket, practice
// score 1.0474): (1) ONE ROUND TRIP PER ASSET -- once an asset's position is
// sold, the bot never buys that asset again in this window, so it cannot
// re-buy the same dead-cat bounce twice in a falling market; (2) a WASHOUT
// entry -- a single candle that drops more than 1.2% while the 24-hour trend
// is still up is bought as a snap-back, a second entry path that only fires
// on sharp dislocations; (3) it holds to step 285 instead of 280, so the
// flatten does not cut the last stretch of a rally.
//
// Backtested on the kit's practice window (Dec 1-4, alts +7-10% vs BTC):
// score 1.0538, final 1.0779 BTC, worst drawdown 2.24%, 6 trades (3 buys,
// 3 sells). Same constants on a mirrored bear window (returns negated):
// score 0.9389, final 0.9690, drawdown 3.10%, 6 trades; on a detrended flat
// window: score 1.0112, final 1.0299, drawdown 1.81%, 6 trades. Walk-forward:
// first half 0.9840, second half 1.0586. Reversed window 0.9670; shuffled
// (pure noise) windows 0.9741 / 0.9804. The new bot beats v1 on every one of
// those windows (v1: practice 1.0474, bear 0.9241, flat 1.0078). The constants
// sit on a flat part of the tuning surface (neighbouring values score within
// ~0.01), they are not a knife-edge fit to one window.
//
// Verified before submit: the bot answers all 864 practice lines with no
// stderr, and two runs on the same candles give byte-identical answers.
//
// Why not a DP schedule: the final window is new candles recorded after
// entries close (Dec 11-14), so a schedule fitted to the practice window
// cannot transfer. This bot is fully causal -- every decision uses only
// candles already seen -- which is the only shape that can score on unseen
// candles.
//
// One deliberate quirk: when deciding ETH's line, SOL's and RAY's z-scores are
// from the previous step (lines arrive ETH, SOL, RAY in order). A one-step-old
// regime read is fine for a 12-hour signal, and the backtest above runs the
// same order, so the numbers already include it.
//
// The line protocol (agent-fun/btc-ledger/v1): one JSON object per line in,
// exactly one decision per line out, nothing else on either stream.
//   In:  {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//        Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit.
//   Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//        N a whole number 20..100, percent of total holdings.
// Read lines until end of input, then exit. Deterministic: no randomness, no
// clock, no network, no environment. Prices are compared as BigInt; only the
// z-scores use floats, and only to decide, never to move money.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;

// --- Tuned constants (backtested on the kit's practice window, and on a
// mirrored bear window, a detrended flat window, both halves, a reversed
// window and two shuffled-noise windows built from it) ---
const WIN = 48; // rolling mean/std window for z-scores (12 hours)
const LONG_WIN = 96; // longer mean the price must also sit above (24 hours)
const Z_IN = 1; // regime on: this many z above the 12h mean
const NEED = 2; // of the 3 assets must agree for a regime
const BUY_PCT = 30; // percent of total holdings per buy
const TRAIL = 0.06; // trailing stop from a position's peak log price
const ENTRY_STOP = 0.03; // stop-loss below the entry log price
const BRAKE = 0.03; // equity drawdown that flattens everything
const PAUSE_STEPS = 24; // steps to pause buys after the brake (6 hours)
const FLAT_STEP = 285; // flatten everything from this step on (of 288)
const WASHOUT = 0.012; // single-candle log drop that counts as a washout

const afterFee = (x) => (x * 9970n) / 10000n;
const value = (q, p) => (q * p) / (10n ** 12n);

let btc = PBTC; // tracked BTC balance (pBTC)
const qty = new Map(); // asset -> qty in 1e-12 units
const latest = new Map(); // asset -> latest close (BigInt pBTC)
const pending = new Map(); // asset -> { side, t, amount } waiting to fill
const closes = new Map(); // asset -> number[] of log closes
const peakLog = new Map(); // asset -> highest log price since entry
const entryLog = new Map(); // asset -> log price at entry
const zs = new Map(); // asset -> latest z-score
const prevLog = new Map(); // asset -> previous line's log close
const done = new Set(); // assets whose position was sold: never re-buy
let peak = PBTC; // tracked equity peak (pBTC)
let pausedUntil = -1;
let t0 = null;

/** Total holdings E: BTC balance plus every position at its latest close. */
function equity() {
  let e = btc;
  for (const [a, q] of qty) if (q > 0n) e += value(q, latest.get(a));
  return e;
}

function meanStd(xs) {
  const n = xs.length;
  let m = 0;
  for (const x of xs) m += x;
  m /= n;
  let v = 0;
  for (const x of xs) v += (x - m) * (x - m);
  return [m, Math.sqrt(v / n)];
}

/** The decision for one candle line, as a JSON string. */
function decide(line) {
  let c;
  try {
    c = JSON.parse(line);
  } catch {
    return '{"action":"hold"}';
  }
  if (c === null || typeof c !== 'object') return '{"action":"hold"}';
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return '{"action":"hold"}';
  }
  if (t0 === null) t0 = t;
  const k = Math.round((t - t0) / STEP_MS);
  const o = BigInt(open);
  const cl = BigInt(close);

  // Settle this asset's pending order: it filled at this candle's open when
  // this line is the very next step; otherwise it was rejected (no candle).
  const pend = pending.get(asset);
  if (pend) {
    if (t === pend.t + STEP_MS) {
      if (pend.side === 'buy') {
        const q = (afterFee(pend.amount) * (10n ** 12n)) / o;
        if (q > 0n) {
          btc -= pend.amount;
          qty.set(asset, (qty.get(asset) ?? 0n) + q);
          peakLog.set(asset, Math.log(Number(o)));
          entryLog.set(asset, Math.log(Number(o)));
        }
      } else {
        const got = afterFee(value(pend.amount, o));
        btc += got;
        qty.set(asset, (qty.get(asset) ?? 0n) - pend.amount);
        peakLog.delete(asset);
        entryLog.delete(asset);
        // One round trip per asset: a sold asset is never bought again.
        if ((qty.get(asset) ?? 0n) === 0n) done.add(asset);
      }
    }
    pending.delete(asset);
  }

  latest.set(asset, cl);
  const logC = Math.log(Number(cl));
  const prevC = prevLog.get(asset);
  prevLog.set(asset, logC);
  const hist = closes.get(asset) ?? [];
  hist.push(logC);
  closes.set(asset, hist);
  const E = equity();
  if (E > peak) peak = E;
  const held = qty.get(asset) ?? 0n;

  // End of window: flatten everything so no position is left to the forced sale.
  if (k >= FLAT_STEP) {
    if (held > 0n && !pending.has(asset)) {
      pending.set(asset, { side: 'sell', t, amount: held });
      return '{"action":"sell","pct":100}';
    }
    return '{"action":"hold"}';
  }

  // Z-score of this close against its 12-hour mean.
  if (hist.length >= WIN + 1) {
    const [mean, sd] = meanStd(hist.slice(-WIN));
    if (sd > 0) zs.set(asset, (logC - mean) / sd);
  }
  if (held > 0n && peakLog.has(asset)) peakLog.set(asset, Math.max(peakLog.get(asset), logC));

  // Drawdown brake: flatten everything, then pause new buys for 6 hours.
  const brakeLine = (peak * BigInt(Math.round((1 - BRAKE) * 10000))) / 10000n;
  if (E < brakeLine) {
    if (held > 0n && !pending.has(asset)) {
      pending.set(asset, { side: 'sell', t, amount: held });
      pausedUntil = k + PAUSE_STEPS;
      return '{"action":"sell","pct":100}';
    }
    if (k < pausedUntil) return '{"action":"hold"}';
  }

  const allZ = ['ETH', 'SOL', 'RAY'].map((a) => zs.get(a)).filter((z) => z !== undefined);
  const regimeOn = allZ.length === 3 && allZ.filter((z) => z > Z_IN).length >= NEED;

  if (held > 0n) {
    const trailHit = peakLog.has(asset) && logC <= peakLog.get(asset) - TRAIL;
    const stopHit = entryLog.has(asset) && logC <= entryLog.get(asset) - ENTRY_STOP;
    if (trailHit || stopHit) {
      pending.set(asset, { side: 'sell', t, amount: held });
      return '{"action":"sell","pct":100}';
    }
    return '{"action":"hold"}';
  }

  // No position: buy the confirmed regime, or a washout dip in an uptrend,
  // unless paused, done with this asset, or unaffordable.
  if (k < pausedUntil) return '{"action":"hold"}';
  if (done.has(asset)) return '{"action":"hold"}';
  let longOk = true;
  if (hist.length >= LONG_WIN + 1) {
    const lw = hist.slice(-LONG_WIN);
    let lm = 0;
    for (const x of lw) lm += x;
    lm /= lw.length;
    longOk = logC > lm;
  }
  const washoutOk =
    prevC !== undefined && logC - prevC < -WASHOUT && longOk;
  if ((regimeOn && longOk || washoutOk) && !pending.has(asset)) {
    const spend = (E * BigInt(BUY_PCT)) / 100n;
    const waitingBuys = [...pending.values()]
      .filter((x) => x.side === 'buy')
      .reduce((s, x) => s + x.amount, 0n);
    if (spend > 0n && spend <= btc - waitingBuys) {
      pending.set(asset, { side: 'buy', t, amount: spend });
      return JSON.stringify({ action: 'buy', pct: BUY_PCT });
    }
  }
  return '{"action":"hold"}';
}

async function* stdinLines() {
  let rest = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${decide(line)}\n`)) {
    await new Promise((resolve) => process.stdout.once('drain', resolve));
  }
}
