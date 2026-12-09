import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  annualizedVolatilityPct,
  isValidSolanaAddress,
  maxDrawdownPct,
  normalizeOhlcv,
  PAPER_BOT_INITIAL,
  paperBotReducer,
  runBacktest,
  sma,
  validateConfig,
} from "../src/backtest.mjs";

import * as backtest from "../src/backtest.mjs";

const DAY = 86_400;
const T0 = Date.UTC(2026, 0, 1) / 1000;

// Build ascending bars from closes (open=high=low=close).
function barsFromCloses(closes) {
  return normalizeOhlcv(
    closes.map((c, i) => [T0 + i * DAY, c, c, c, c, 1000]),
  );
}

function strategy(result, id) {
  return result.strategies.find((s) => s.id === id);
}

test("solana address validation", () => {
  assert.equal(
    isValidSolanaAddress("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"),
    true,
  );
  assert.equal(isValidSolanaAddress("not-an-address"), false);
  assert.equal(isValidSolanaAddress(""), false);
  assert.equal(isValidSolanaAddress(null), false);
  // 44 base58 chars that decode to more than 32 bytes.
  assert.equal(isValidSolanaAddress("z".repeat(44)), false);
});

test("normalizeOhlcv sorts ascending, dedupes, drops bad rows", () => {
  const bars = normalizeOhlcv([
    [T0 + DAY, 2, 2, 2, 2, 5],
    [T0, 1, 1, 1, 1, 5],
    [T0 + DAY, 3, 3, 3, 3, 5], // duplicate ts: last wins
    [T0 + 2 * DAY, 0, 0, 0, 0, 5], // zero close dropped, not faked
    ["bad", 1, 1, 1, 1, 5],
    null,
  ]);
  assert.equal(bars.length, 2);
  assert.deepEqual(
    bars.map((b) => b.close),
    [1, 3],
  );
  assert.equal(bars[0].date, "2026-01-01");
  assert.deepEqual(normalizeOhlcv(undefined), []);
});

test("sma warm-up is null, then exact means", () => {
  assert.deepEqual(sma([1, 2, 3, 4], 3), [null, null, 2, 3]);
  assert.throws(() => sma([1], 0), RangeError);
});

test("max drawdown and volatility", () => {
  assert.equal(maxDrawdownPct([100, 120, 90, 110]), -25);
  assert.equal(maxDrawdownPct([100, 101, 102]), 0);
  assert.equal(annualizedVolatilityPct([100, 101]), null);
  const vol = annualizedVolatilityPct([100, 110, 99, 108.9]);
  assert.ok(vol > 0);
});

test("config validation merges defaults and rejects bad ranges", () => {
  const cfg = validateConfig({ maxPositionPct: 25 });
  assert.equal(cfg.maxPositionPct, 25);
  assert.equal(cfg.initialCapital, 10_000);
  assert.throws(() => validateConfig({ maxPositionPct: 0 }), RangeError);
  assert.throws(() => validateConfig({ maxPositionPct: 101 }), RangeError);
  assert.throws(() => validateConfig({ smaFast: 21, smaSlow: 21 }), RangeError);
  assert.throws(() => validateConfig({ feePct: "x" }), RangeError);
});

test("buy & hold respects the position cap", () => {
  // Price doubles: with a 50% cap, $5k stays in cash, $5k becomes $10k.
  const result = runBacktest(barsFromCloses([100, 100, 200]), {
    maxPositionPct: 50,
  });
  const hold = strategy(result, "buy-hold");
  assert.equal(hold.finalEquity, 15_000);
  assert.equal(hold.totalReturnPct, 50);
  assert.equal(hold.tradeCount, 1);
  assert.equal(hold.openPosition, true);
  assert.equal(hold.winRatePct, null); // nothing closed yet
});

test("buy & hold is exempt from the stop-loss", () => {
  const result = runBacktest(barsFromCloses([100, 50, 50]), {
    maxPositionPct: 100,
    stopLossPct: 10,
  });
  const hold = strategy(result, "buy-hold");
  assert.equal(hold.tradeCount, 1); // never sold
  assert.equal(hold.finalEquity, 5_000);
  assert.equal(hold.maxDrawdownPct, -50);
});

test("SMA momentum enters after a bullish cross, next close", () => {
  // Flat, then a steady climb: fast(2) crosses above slow(3), entry fills
  // at the following close, position rides the rest of the climb.
  const closes = [100, 100, 100, 100, 110, 120, 130, 140, 150];
  const result = runBacktest(barsFromCloses(closes), {
    maxPositionPct: 100,
    stopLossPct: 0,
    smaFast: 2,
    smaSlow: 3,
  });
  const mom = strategy(result, "sma-momentum");
  assert.equal(mom.tradeCount, 1);
  assert.equal(mom.trades[0].side, "buy");
  assert.ok(mom.trades[0].price > 100); // filled after the signal day
  assert.ok(mom.finalEquity > 10_000);
  assert.equal(mom.insufficientData, false);
});

test("SMA momentum exits on the bearish cross and records win rate", () => {
  const closes = [100, 100, 100, 110, 120, 130, 120, 110, 100, 90, 80];
  const result = runBacktest(barsFromCloses(closes), {
    maxPositionPct: 100,
    stopLossPct: 0,
    smaFast: 2,
    smaSlow: 3,
  });
  const mom = strategy(result, "sma-momentum");
  assert.equal(mom.closedTrades, 1);
  assert.equal(mom.trades.at(-1).side, "sell");
  assert.equal(mom.trades.at(-1).reason, "signal");
  assert.ok(mom.winRatePct === 0 || mom.winRatePct === 100);
});

test("mean reversion buys the dip and sells the revert", () => {
  // SMA(3) around 100, dip to 90 is >5% below, then price reverts.
  const closes = [100, 100, 100, 90, 95, 101, 101];
  const result = runBacktest(barsFromCloses(closes), {
    maxPositionPct: 100,
    stopLossPct: 0,
    meanRevPeriod: 3,
    meanRevThresholdPct: 5,
  });
  const mr = strategy(result, "mean-reversion");
  assert.equal(mr.trades[0].side, "buy");
  assert.equal(mr.trades[0].price, 95); // next close after the dip signal
  assert.equal(mr.closedTrades, 1);
  assert.ok(mr.trades.at(-1).pnlPct > 0);
  assert.equal(mr.winRatePct, 100);
});

test("stop-loss closes a falling position and blocks instant re-entry", () => {
  // Dip triggers mean-reversion entry, price keeps falling through the
  // 10% stop; the strategy must not buy the same dip again next day.
  const closes = [100, 100, 100, 90, 88, 70, 60, 50, 50];
  const result = runBacktest(barsFromCloses(closes), {
    maxPositionPct: 100,
    stopLossPct: 10,
    meanRevPeriod: 3,
    meanRevThresholdPct: 5,
  });
  const mr = strategy(result, "mean-reversion");
  const sells = mr.trades.filter((t) => t.side === "sell");
  assert.equal(sells.length, 1);
  assert.equal(sells[0].reason, "stop-loss");
  assert.equal(mr.tradeCount, 2); // one buy, one stop-out, no re-buy
  assert.ok(mr.finalEquity > 5_000); // stopped out well above the bottom
});

test("fees reduce equity on both fills", () => {
  const closes = [100, 100, 100, 90, 95, 101, 101];
  const free = runBacktest(barsFromCloses(closes), {
    maxPositionPct: 100,
    stopLossPct: 0,
    meanRevPeriod: 3,
    meanRevThresholdPct: 5,
    feePct: 0,
  });
  const paid = runBacktest(barsFromCloses(closes), {
    maxPositionPct: 100,
    stopLossPct: 0,
    meanRevPeriod: 3,
    meanRevThresholdPct: 5,
    feePct: 1,
  });
  assert.ok(
    strategy(paid, "mean-reversion").finalEquity <
      strategy(free, "mean-reversion").finalEquity,
  );
});

test("short series flags warm-up strategies instead of faking trades", () => {
  const result = runBacktest(barsFromCloses([10, 11, 12, 13]));
  assert.equal(strategy(result, "sma-momentum").insufficientData, true);
  assert.equal(strategy(result, "sma-momentum").tradeCount, 0);
  assert.equal(strategy(result, "mean-reversion").insufficientData, true);
  assert.equal(strategy(result, "buy-hold").insufficientData, false);
  assert.throws(() => runBacktest(barsFromCloses([10])), RangeError);
});

test("bundled BONK sample snapshot runs through the same engine", () => {
  const sample = JSON.parse(
    readFileSync(new URL("../data/sample-bonk.json", import.meta.url), "utf8"),
  );
  assert.equal(
    sample.mint,
    "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  );
  assert.ok(sample.fetchedAt);
  const { bars, history } = backtest.selectClosedDailyBars(sample.ohlcv_list, Date.parse(sample.fetchedAt));
  assert.equal(bars.length, sample.barsReturned - 1);
  assert.equal(history.unclosedBars, 1);
  assert.equal(bars.at(-1).date, '2026-12-07');
  const result = runBacktest(bars);
  assert.equal(result.strategies.length, 3);
  assert.ok(strategy(result, "buy-hold").finalEquity > 0);
});

test("stop replay preserves the historical position and refuses restart until reset", () => {
  let s = { ...PAPER_BOT_INITIAL };
  s = paperBotReducer(s, { type: "START", total: 10 });
  assert.equal(s.status, "running");
  s = paperBotReducer(s, { type: "TICK", total: 10 });
  s = paperBotReducer(s, { type: "SET_POSITION", flat: false });
  assert.equal(s.cursor, 1);
  assert.equal(s.positionFlat, false);

  s = paperBotReducer(s, { type: "KILL", total: 10 });
  assert.equal(s.status, "killed");
  assert.equal(s.positionFlat, false);

  // Neither START nor TICK nor STEP can revive a killed bot.
  assert.equal(paperBotReducer(s, { type: "START", total: 10 }).status, "killed");
  assert.equal(paperBotReducer(s, { type: "TICK", total: 10 }).cursor, 1);
  assert.equal(paperBotReducer(s, { type: "STEP", total: 10 }).cursor, 1);

  s = paperBotReducer(s, { type: "RESET" });
  assert.deepEqual(s, { ...PAPER_BOT_INITIAL });
  s = paperBotReducer(s, { type: "START", total: 10 });
  assert.equal(s.status, "running");
});

test("paper bot pauses and finishes at the last bar", () => {
  let s = paperBotReducer({ ...PAPER_BOT_INITIAL }, { type: "START", total: 3 });
  s = paperBotReducer(s, { type: "PAUSE", total: 3 });
  assert.equal(s.status, "paused");
  assert.equal(paperBotReducer(s, { type: "TICK", total: 3 }).cursor, 0);
  s = paperBotReducer(s, { type: "STEP", total: 3 });
  s = paperBotReducer(s, { type: "STEP", total: 3 });
  assert.equal(s.cursor, 2);
  assert.equal(s.status, "finished");
});

test("closed UTC daily candles use the observation time, not the time the test runs", () => {
  const rows = [[T0 + DAY, 9, 9, 9, 9], [T0, 10, 10, 10, 10]];
  const cutoff = (T0 + DAY) * 1000;
  const selection = backtest.selectClosedDailyBars(rows, cutoff);
  assert.deepEqual(selection.bars.map(({ timestamp }) => timestamp), [T0]);
  assert.equal(selection.history.unclosedBars, 1);
  assert.equal(backtest.selectClosedDailyBars(rows, cutoff + DAY * 1000).bars.length, 2);
  assert.throws(() => backtest.selectClosedDailyBars(rows, NaN), RangeError);
});

test("missing calendar dates break the lookback: only the latest contiguous run is used", () => {
  const rows = [0, 1, 3, 4, 6, 7, 8].map(i => [T0 + i * DAY, 10 + i, 10 + i, 10 + i, 10 + i]);
  const { bars, history } = backtest.selectClosedDailyBars(rows, (T0 + 9 * DAY) * 1000);
  assert.deepEqual(bars.map(({ timestamp }) => timestamp), [6, 7, 8].map(i => T0 + i * DAY));
  assert.deepEqual(history, { unclosedBars: 0, missingDays: 2, excludedOlderBars: 4, nonDailyBars: 0 });
  const { bars: short } = backtest.selectClosedDailyBars(rows.slice(0, -2), (T0 + 9 * DAY) * 1000);
  assert.equal(short.length, 1, "never silently fall back to older data");
  assert.throws(() => runBacktest(short), RangeError);
});

test("non-midnight timestamps are not considered UTC daily candles", () => {
  const rows = [[T0, 1, 1, 1, 1], [T0 + DAY + 60, 2, 2, 2, 2]];
  const { bars, history } = backtest.selectClosedDailyBars(rows, (T0 + DAY * 3) * 1000);
  assert.equal(bars.length, 1);
  assert.equal(history.nonDailyBars, 1);
});

test("an unfinished bar cannot execute the prior day's pending entry", () => {
  const timestamps = [0, 1, 2, 3].map(i => T0 + i * DAY);
  const rows = [5, 4, 10, 12].map((close, i) => [timestamps[i], close, close, close, close]);
  const config = { smaFast: 2, smaSlow: 3 };
  const provisional = backtest.selectClosedDailyBars(rows, (T0 + 3 * DAY + 60) * 1000);
  const pending = strategy(runBacktest(provisional.bars, config), "sma-momentum");
  assert.equal(pending.trades.length, 0);
  const finalized = backtest.selectClosedDailyBars(rows, (T0 + 4 * DAY) * 1000);
  const filled = strategy(runBacktest(finalized.bars, config), "sma-momentum");
  assert.equal(filled.trades.length, 1);
  assert.equal(filled.trades[0].date, new Date(timestamps[3] * 1000).toISOString().slice(0, 10));
  assert.equal(filled.trades[0].price, 12);
});
