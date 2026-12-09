// Paper Tail Lab backtest engine: pure functions only.
// No network, no filesystem, no secrets, no wallet. Everything here is
// unit-testable and is also served to the browser (as /engine.mjs) so the
// paper-bot kill-switch state machine has a single source of truth.
//
// Method (see README for the full write-up):
// - Input is a daily OHLCV series; only the close is used for signals and
//   fills. A signal computed from day i's close executes at day i+1's
//   close, so the engine never trades on information from the future.
// - All three strategies share the same risk limits: an entry may deploy
//   at most `maxPositionPct` of current equity, and an open position is
//   closed at the daily close once it is down `stopLossPct` from entry
//   (buy & hold is exempt from the stop-loss: it is the passive benchmark,
//   but it still respects the position cap so the comparison is fair).
// - After a stop-loss exit a strategy stays blocked until its entry
//   condition has switched off once, so it cannot immediately re-buy the
//   same signal it was just stopped out of.
// - Fractional units, optional flat fee per fill, no slippage / spread /
//   liquidity modelling. Past simulated performance is not a prediction.

export const DEFAULT_CONFIG = Object.freeze({
  initialCapital: 10_000,
  maxPositionPct: 50,
  stopLossPct: 12,
  feePct: 0,
  smaFast: 7,
  smaSlow: 21,
  meanRevPeriod: 14,
  meanRevThresholdPct: 5,
});

const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_INDEX = new Map([...BASE58_ALPHABET].map((c, i) => [c, i]));

/** A Solana mint is base58 text decoding to exactly 32 bytes. */
export function isValidSolanaAddress(address) {
  if (typeof address !== "string") return false;
  if (address.length < 32 || address.length > 44) return false;
  if (address.trim() !== address) return false;
  let leadingZeros = 0;
  while (leadingZeros < address.length && address[leadingZeros] === "1") {
    leadingZeros += 1;
  }
  const bytes = [0];
  for (const char of address) {
    const digit = BASE58_INDEX.get(char);
    if (digit === undefined) return false;
    let carry = digit;
    for (let i = 0; i < bytes.length; i += 1) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const decoded =
    leadingZeros + (bytes.length === 1 && bytes[0] === 0 ? 0 : bytes.length);
  return decoded === 32;
}

function finiteNumber(value) {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * Normalise a CoinGecko `ohlcv_list` ([tsSeconds, o, h, l, c, v] rows,
 * newest first) into ascending bars. Rows without a positive finite close
 * are dropped, never repaired or interpolated; duplicate timestamps keep
 * the last row seen.
 */
export function normalizeOhlcv(list) {
  if (!Array.isArray(list)) return [];
  const byTs = new Map();
  for (const row of list) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const ts = finiteNumber(row[0]);
    const close = finiteNumber(row[4]);
    if (ts === null || ts <= 0 || ts > 8.64e12 || close === null || close <= 0) continue;
    const open = finiteNumber(row[1]);
    const high = finiteNumber(row[2]);
    const low = finiteNumber(row[3]);
    const volume = row.length > 5 ? finiteNumber(row[5]) : null;
    byTs.set(ts, {
      timestamp: ts,
      date: new Date(ts * 1000).toISOString().slice(0, 10),
      open: open !== null && open > 0 ? open : close,
      high: high !== null && high > 0 ? high : close,
      low: low !== null && low > 0 ? low : close,
      close,
      volume: volume !== null && volume >= 0 ? volume : null,
    });
  }
  return [...byTs.values()].sort((a, b) => a.timestamp - b.timestamp);
}

const SECONDS_PER_DAY = 86_400;

/** Use only closed UTC days in the latest uninterrupted sequence of real candles. */
export function selectClosedDailyBars(list, cutoffMs) {
  if (!Number.isFinite(cutoffMs)) throw new RangeError("Invalid OHLCV observation time.");
  const history = { unclosedBars: 0, missingDays: 0, excludedOlderBars: 0, nonDailyBars: 0 };
  const closed = [];
  let runStart = 0;
  for (const bar of normalizeOhlcv(list)) {
    if (bar.timestamp % SECONDS_PER_DAY !== 0) {
      history.nonDailyBars += 1;
      continue;
    }
    if ((bar.timestamp + SECONDS_PER_DAY) * 1000 > cutoffMs) {
      history.unclosedBars += 1;
      continue;
    }
    if (closed.length) {
      const elapsedDays = (bar.timestamp - closed[closed.length - 1].timestamp) / SECONDS_PER_DAY;
      if (elapsedDays > 1) {
        history.missingDays += elapsedDays - 1;
        runStart = closed.length;
      }
    }
    closed.push(bar);
  }
  history.excludedOlderBars = runStart;
  return { bars: closed.slice(runStart), history };
}

/** Simple moving average; entries before the window fills are null. */
export function sma(values, period) {
  if (!Number.isInteger(period) || period < 1) {
    throw new RangeError("sma period must be a positive integer.");
  }
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** Largest peak-to-trough fall of an equity series, as a negative %. */
export function maxDrawdownPct(equity) {
  let peak = -Infinity;
  let worst = 0;
  for (const value of equity) {
    if (value > peak) peak = value;
    if (peak > 0) worst = Math.min(worst, ((value - peak) / peak) * 100);
  }
  return worst;
}

/** Annualised volatility (%) from daily equity returns, 365-day year. */
export function annualizedVolatilityPct(equity) {
  const returns = [];
  for (let i = 1; i < equity.length; i += 1) {
    if (equity[i - 1] > 0) returns.push(equity[i] / equity[i - 1] - 1);
  }
  if (returns.length < 2) return null;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance =
    returns.reduce((acc, r) => acc + (r - mean) ** 2, 0) /
    (returns.length - 1);
  return Math.sqrt(variance) * Math.sqrt(365) * 100;
}

const CONFIG_RULES = {
  initialCapital: { min: 100, max: 1_000_000, label: "initialCapital" },
  maxPositionPct: { min: 1, max: 100, label: "maxPositionPct" },
  stopLossPct: { min: 0, max: 90, label: "stopLossPct" },
  feePct: { min: 0, max: 5, label: "feePct" },
  smaFast: { min: 2, max: 60, integer: true, label: "smaFast" },
  smaSlow: { min: 3, max: 120, integer: true, label: "smaSlow" },
  meanRevPeriod: { min: 2, max: 90, integer: true, label: "meanRevPeriod" },
  meanRevThresholdPct: { min: 0.1, max: 50, label: "meanRevThresholdPct" },
};

/** Merge user config over defaults and range-check every field. */
export function validateConfig(input = {}) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new RangeError("config must be an object.");
  }
  const config = { ...DEFAULT_CONFIG };
  for (const [key, rule] of Object.entries(CONFIG_RULES)) {
    if (input[key] === undefined) continue;
    const value = finiteNumber(input[key]);
    if (value === null || value < rule.min || value > rule.max) {
      throw new RangeError(
        `${rule.label} must be between ${rule.min} and ${rule.max}.`,
      );
    }
    if (rule.integer && !Number.isInteger(value)) {
      throw new RangeError(`${rule.label} must be an integer.`);
    }
    config[key] = value;
  }
  if (config.smaFast >= config.smaSlow) {
    throw new RangeError("smaFast must be smaller than smaSlow.");
  }
  return config;
}

// One simulated account. `wantLong[i]` is the strategy's desired exposure
// decided from day i's close; it is acted on at day i+1's close.
// `entryArmed[i]` says whether a fresh entry is allowed to trigger.
function simulate(
  bars,
  config,
  { wantLong, entryArmed, useStopLoss, immediateEntry = false },
) {
  const feeRate = config.feePct / 100;
  let cash = config.initialCapital;
  let units = 0;
  let entryPrice = null;
  let entryCost = null; // cash spent incl. fee, for round-trip P&L
  let blocked = false; // set by a stop-loss until the entry signal resets
  const trades = [];
  const equityCurve = [];
  let holdingDays = 0;

  const equityAt = (price) => cash + units * price;

  function buy(bar, reason) {
    const budget = Math.min(
      cash,
      (equityAt(bar.close) * config.maxPositionPct) / 100,
    );
    if (budget <= 0) return;
    const fee = budget * feeRate;
    units = (budget - fee) / bar.close;
    cash -= budget;
    entryPrice = bar.close;
    entryCost = budget;
    trades.push({
      side: "buy",
      date: bar.date,
      price: bar.close,
      units,
      notionalUsd: budget,
      reason,
      pnlPct: null,
    });
  }

  function sell(bar, reason) {
    const gross = units * bar.close;
    const proceeds = gross * (1 - feeRate);
    trades.push({
      side: "sell",
      date: bar.date,
      price: bar.close,
      units,
      notionalUsd: proceeds,
      reason,
      pnlPct: entryCost > 0 ? (proceeds / entryCost - 1) * 100 : null,
    });
    cash += proceeds;
    units = 0;
    entryPrice = null;
    entryCost = null;
  }

  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];

    // Stop-loss first: it is a risk exit, checked on every close while
    // holding (including the entry day's own close is impossible here,
    // because entries fill at a close and are first checked next day).
    if (
      units > 0 &&
      useStopLoss &&
      config.stopLossPct > 0 &&
      entryPrice !== null &&
      bar.close <= entryPrice * (1 - config.stopLossPct / 100)
    ) {
      sell(bar, "stop-loss");
      blocked = true;
    } else if (i === 0 && immediateEntry && wantLong[0]) {
      // Buy & hold needs no signal, so filling at the first close uses no
      // future information.
      buy(bar, "initial");
    } else if (i > 0) {
      // Act on yesterday's signal at today's close.
      if (units === 0 && wantLong[i - 1] && entryArmed[i - 1] && !blocked) {
        buy(bar, "signal");
      } else if (units > 0 && !wantLong[i - 1]) {
        sell(bar, "signal");
      }
    }

    if (blocked && !entryArmed[i]) blocked = false;
    if (units > 0) holdingDays += 1;
    equityCurve.push({
      date: bar.date,
      timestamp: bar.timestamp,
      close: bar.close,
      equity: equityAt(bar.close),
      holding: units > 0,
    });
  }

  const equity = equityCurve.map((p) => p.equity);
  const finalEquity = equity.length ? equity[equity.length - 1] : cash;
  const closed = trades.filter((t) => t.side === "sell");
  const wins = closed.filter((t) => t.pnlPct !== null && t.pnlPct > 0).length;

  return {
    finalEquity,
    totalReturnPct: (finalEquity / config.initialCapital - 1) * 100,
    maxDrawdownPct: maxDrawdownPct(equity),
    volatilityPct: annualizedVolatilityPct(equity),
    tradeCount: trades.length,
    closedTrades: closed.length,
    winRatePct: closed.length ? (wins / closed.length) * 100 : null,
    exposurePct: bars.length ? (holdingDays / bars.length) * 100 : 0,
    openPosition: units > 0,
    equityCurve,
    trades,
  };
}

/**
 * Run all three strategies over the same bars.
 * `bars` comes from normalizeOhlcv. Throws RangeError on bad config or
 * fewer than 2 bars.
 */
export function runBacktest(bars, rawConfig = {}) {
  const config = validateConfig(rawConfig);
  if (!Array.isArray(bars) || bars.length < 2) {
    throw new RangeError(
      "At least 2 daily bars are needed to run a backtest.",
    );
  }
  const closes = bars.map((b) => b.close);
  const n = bars.length;

  // 1) Buy & hold: buys at the first close (no signal needed), never
  //    exits, no stop-loss.
  const holdWant = new Array(n).fill(true);
  const holdArmed = new Array(n).fill(true);

  // 2) SMA momentum: long while fast SMA is above slow SMA. Entry is only
  //    armed on the crossover day itself, so a stop-loss cannot be undone
  //    by the still-bullish averages the next day.
  const fast = sma(closes, config.smaFast);
  const slow = sma(closes, config.smaSlow);
  const smaWant = new Array(n).fill(false);
  const smaArmed = new Array(n).fill(false);
  for (let i = 0; i < n; i += 1) {
    if (fast[i] === null || slow[i] === null) continue;
    smaWant[i] = fast[i] > slow[i];
    const prevBullish =
      i > 0 && fast[i - 1] !== null && slow[i - 1] !== null
        ? fast[i - 1] > slow[i - 1]
        : false;
    smaArmed[i] = smaWant[i] && !prevBullish;
  }

  // 3) Mean reversion: buy a dip of `meanRevThresholdPct` below the SMA,
  //    exit once price reverts to the SMA. Entry armed only while the dip
  //    condition holds; after a stop-loss it must switch off before the
  //    strategy may buy again (handled by `blocked` in simulate()).
  const mrSma = sma(closes, config.meanRevPeriod);
  const mrWant = new Array(n).fill(false);
  const mrArmed = new Array(n).fill(false);
  let mrLong = false;
  for (let i = 0; i < n; i += 1) {
    if (mrSma[i] === null) continue;
    const dip = closes[i] <= mrSma[i] * (1 - config.meanRevThresholdPct / 100);
    if (!mrLong && dip) mrLong = true;
    else if (mrLong && closes[i] >= mrSma[i]) mrLong = false;
    mrWant[i] = mrLong;
    mrArmed[i] = dip;
  }

  const strategies = [
    {
      id: "buy-hold",
      name: "Buy & Hold",
      summary:
        "Buy once (position-capped) and hold to the end. No stop-loss: this is the passive benchmark.",
      warmupBars: 0,
      ...simulate(bars, config, {
        wantLong: holdWant,
        entryArmed: holdArmed,
        useStopLoss: false,
        immediateEntry: true,
      }),
    },
    {
      id: "sma-momentum",
      name: `SMA Momentum (${config.smaFast}/${config.smaSlow})`,
      summary:
        "Long while the fast SMA is above the slow SMA; exits on the bearish cross or the stop-loss.",
      warmupBars: config.smaSlow,
      ...simulate(bars, config, {
        wantLong: smaWant,
        entryArmed: smaArmed,
        useStopLoss: true,
      }),
    },
    {
      id: "mean-reversion",
      name: `Mean Reversion (${config.meanRevPeriod}d, -${config.meanRevThresholdPct}%)`,
      summary:
        "Buy dips below the SMA by the threshold; exit when price reverts to the SMA or hits the stop-loss.",
      warmupBars: config.meanRevPeriod,
      ...simulate(bars, config, {
        wantLong: mrWant,
        entryArmed: mrArmed,
        useStopLoss: true,
      }),
    },
  ].map((s) => ({
    ...s,
    insufficientData: bars.length <= s.warmupBars,
  }));

  return {
    config,
    bars: n,
    startDate: bars[0].date,
    endDate: bars[n - 1].date,
    firstClose: closes[0],
    lastClose: closes[n - 1],
    priceChangePct: (closes[n - 1] / closes[0] - 1) * 100,
    strategies,
  };
}

// --- Paper-bot kill switch (pure state machine, shared with the UI) ---
// The "bot" only steps through an already-computed backtest in the
// browser. It never connects a wallet and never places an order; KILL
// simply halts the replay without altering historical holdings or equity.
export const PAPER_BOT_INITIAL = Object.freeze({
  status: "idle", // idle | running | paused | killed | finished
  cursor: 0,
  positionFlat: true,
});

export function paperBotReducer(state, action) {
  const total = Math.max(0, Math.floor(action?.total ?? 0));
  switch (action?.type) {
    case "START":
      if (state.status === "killed" || total === 0) return state;
      return { ...state, status: "running" };
    case "PAUSE":
      return state.status === "running"
        ? { ...state, status: "paused" }
        : state;
    case "STEP": {
      if (state.status === "killed" || state.status === "finished") {
        return state;
      }
      const cursor = Math.min(state.cursor + 1, Math.max(total - 1, 0));
      return {
        ...state,
        cursor,
        status: cursor >= total - 1 ? "finished" : state.status,
      };
    }
    case "TICK": {
      if (state.status !== "running") return state;
      const cursor = Math.min(state.cursor + 1, Math.max(total - 1, 0));
      return {
        ...state,
        cursor,
        status: cursor >= total - 1 ? "finished" : "running",
      };
    }
    case "SET_POSITION":
      return state.status === "killed"
        ? state
        : { ...state, positionFlat: Boolean(action.flat) };
    case "KILL":
      // Stop playback without inserting a trade or changing the historical
      // position. START is refused while stopped.
      return { ...state, status: "killed" };
    case "RESET":
      return { ...PAPER_BOT_INITIAL };
    default:
      return state;
  }
}
