import assert from "node:assert/strict";
import test from "node:test";
import * as market from "../src/market-data.mjs";

test("optional metadata rejection does not block valid candles", async () => {
  const candles = { ok: true, data: { ohlcv_list: [[1, 2, 3, 4, 5]] } };
  const result = await market.fetchBacktestMarketData("mint", "key", async path => {
    if (path === "/mint") throw new SyntaxError("invalid upstream JSON");
    return candles;
  });
  assert.equal(result.tokenResult.ok, false);
  assert.equal(result.ohlcvResult, candles);
});

test("rejection of required candles is not swallowed", async () => {
  await assert.rejects(market.fetchBacktestMarketData("mint", "key", async path => {
    if (path.includes("/ohlcv/")) throw new Error("required upstream failed");
    return { ok: true, data: {} };
  }), /required upstream failed/);
});
