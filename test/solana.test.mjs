// Solana read-only integration tests. The RPC is always mocked: the
// suite must pass offline and must never depend on the public endpoint.
import test from "node:test";
import assert from "node:assert/strict";
import {
  SOLANA_READ_METHODS,
  SOLANA_RPC_URL_DEFAULT,
  buildOnchainReport,
  fetchSolanaOnchain,
  parseMintAccount,
  parseTokenSupply,
} from "../src/solana.mjs";

const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const AUTHORITY = "11111111111111111111111111111111";

function supplyResult(overrides = {}) {
  return {
    context: { slot: 300_000_000 },
    value: {
      amount: "87900000000000000",
      decimals: 5,
      uiAmount: 879_000_000_000,
      uiAmountString: "879000000000",
      ...overrides,
    },
  };
}

function mintAccountResult(infoOverrides = {}, valueOverrides = {}) {
  return {
    context: { slot: 300_000_001 },
    value: {
      data: {
        parsed: {
          type: "mint",
          info: {
            decimals: 5,
            supply: "87900000000000000",
            mintAuthority: null,
            freezeAuthority: null,
            isInitialized: true,
            ...infoOverrides,
          },
        },
        program: "spl-token",
        space: 82,
      },
      executable: false,
      lamports: 1_461_600,
      owner: TOKEN_PROGRAM,
      ...valueOverrides,
    },
  };
}

// Mock fetch that records requests and answers per JSON-RPC method.
function mockRpc(handlers) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, body });
    const handler = handlers[body.method];
    if (!handler) throw new Error(`unexpected method ${body.method}`);
    return handler(body);
  };
  return { calls, fetchImpl };
}

const rpcOk = (result) => () => ({
  ok: true,
  status: 200,
  json: async () => ({ jsonrpc: "2.0", id: "x", result }),
});

test("fetchSolanaOnchain sends only the two read-only methods to mainnet-beta", async () => {
  const { calls, fetchImpl } = mockRpc({
    getTokenSupply: rpcOk(supplyResult()),
    getAccountInfo: rpcOk(mintAccountResult()),
  });
  const onchain = await fetchSolanaOnchain(BONK, { fetchImpl });
  assert.equal(onchain.status, "ok");
  assert.equal(onchain.cluster, "mainnet-beta");
  assert.equal(onchain.endpoint, "api.mainnet-beta.solana.com");
  assert.deepEqual(
    calls.map((c) => c.body.method).sort(),
    [...SOLANA_READ_METHODS].sort(),
  );
  for (const call of calls) {
    assert.equal(call.url, SOLANA_RPC_URL_DEFAULT);
    assert.equal(call.body.jsonrpc, "2.0");
    assert.equal(call.body.params[0], BONK);
    // No signing / transaction surface anywhere in the request.
    assert.ok(!/send|sign|simulate/i.test(call.body.method));
  }
  const accountCall = calls.find((c) => c.body.method === "getAccountInfo");
  assert.deepEqual(accountCall.body.params[1], { encoding: "jsonParsed" });
  assert.equal(onchain.supply.rawAmount, "87900000000000000");
  assert.equal(onchain.supply.decimals, 5);
  assert.equal(onchain.mintAccount.program, "SPL Token");
  assert.equal(onchain.mintAccount.mintAuthority, null);
});

test("report cross-checks pass and implied FDV matches CoinGecko", async () => {
  const { fetchImpl } = mockRpc({
    getTokenSupply: rpcOk(supplyResult()),
    getAccountInfo: rpcOk(mintAccountResult()),
  });
  const onchain = await fetchSolanaOnchain(BONK, { fetchImpl });
  // 879e9 tokens × $0.000002 = $1,758,000 implied FDV.
  const report = buildOnchainReport(onchain, {
    priceUsd: 0.000002,
    fdvUsd: 1_750_000,
    marketCapUsd: 1_700_000,
    priceSource: "CoinGecko token endpoint",
  });
  assert.ok(Math.abs(report.impliedFdvUsd - 1_758_000) < 1);
  assert.ok(Math.abs(report.fdvDiffPct) < 1);
  for (const check of report.checks) {
    assert.equal(check.status, "ok", `${check.id}: ${check.detail}`);
  }
});

test("live mint/freeze authorities and FDV gaps are warnings, not hidden", async () => {
  const { fetchImpl } = mockRpc({
    getTokenSupply: rpcOk(supplyResult()),
    getAccountInfo: rpcOk(
      mintAccountResult({
        mintAuthority: AUTHORITY,
        freezeAuthority: AUTHORITY,
        supply: "88000000000000000", // disagrees with getTokenSupply
      }),
    ),
  });
  const onchain = await fetchSolanaOnchain(BONK, { fetchImpl });
  const report = buildOnchainReport(onchain, {
    priceUsd: 0.000002,
    fdvUsd: 900_000, // ~half the implied FDV
  });
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  assert.equal(byId["mint-authority"].status, "warn");
  assert.equal(byId["freeze-authority"].status, "warn");
  assert.equal(byId["supply-consistency"].status, "warn");
  assert.equal(byId["fdv-cross-check"].status, "warn");
  assert.equal(byId["decimals-consistency"].status, "ok");
});

test("RPC failure degrades to unavailable and never throws", async () => {
  const throwing = async () => {
    throw new Error("network down");
  };
  const onchain = await fetchSolanaOnchain(BONK, { fetchImpl: throwing });
  assert.equal(onchain.status, "unavailable");
  assert.equal(onchain.supply, null);
  assert.equal(onchain.mintAccount, null);
  const report = buildOnchainReport(onchain, { priceUsd: 1 });
  assert.equal(report.impliedFdvUsd, null);
  assert.ok(report.checks.every((c) => c.status === "unavailable"));
});

test("HTTP 429 from the public RPC is reported, not retried into a crash", async () => {
  const rateLimited = async () => ({
    ok: false,
    status: 429,
    text: async () => "rate limited",
  });
  const onchain = await fetchSolanaOnchain(BONK, { fetchImpl: rateLimited });
  assert.equal(onchain.status, "unavailable");
  assert.match(onchain.errors.getTokenSupply, /HTTP 429/);
  assert.match(onchain.errors.getAccountInfo, /HTTP 429/);
});

test("one failing read degrades to partial with the other still shown", async () => {
  const { fetchImpl } = mockRpc({
    getTokenSupply: () => ({
      ok: true,
      status: 200,
      json: async () => ({
        jsonrpc: "2.0",
        id: "x",
        error: { code: -32602, message: "Invalid param: not a Token mint" },
      }),
    }),
    getAccountInfo: rpcOk(mintAccountResult()),
  });
  const onchain = await fetchSolanaOnchain(BONK, { fetchImpl });
  assert.equal(onchain.status, "partial");
  assert.equal(onchain.supply, null);
  assert.equal(onchain.mintAccount.exists, true);
  assert.match(onchain.errors.getTokenSupply, /-32602/);
  const report = buildOnchainReport(onchain, { priceUsd: 0.000002 });
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  assert.equal(byId["mint-exists"].status, "ok");
  assert.equal(byId["supply-consistency"].status, "unavailable");
  assert.equal(byId["fdv-cross-check"].status, "unavailable");
});

test("missing mint account is reported as not found, not faked", async () => {
  const { fetchImpl } = mockRpc({
    getTokenSupply: rpcOk(supplyResult()),
    getAccountInfo: rpcOk({ context: { slot: 1 }, value: null }),
  });
  const onchain = await fetchSolanaOnchain(BONK, { fetchImpl });
  assert.equal(onchain.mintAccount.exists, false);
  const report = buildOnchainReport(onchain, {});
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  assert.equal(byId["mint-exists"].status, "warn");
  assert.match(byId["mint-exists"].detail, /No account exists/);
});

test("invalid mint short-circuits without any RPC call", async () => {
  let called = false;
  const onchain = await fetchSolanaOnchain("not-a-mint", {
    fetchImpl: async () => {
      called = true;
      throw new Error("should not be called");
    },
  });
  assert.equal(called, false);
  assert.equal(onchain.status, "unavailable");
  assert.match(onchain.errors.mint, /not a valid/);
});

test("parsers reject malformed results and label Token-2022", () => {
  assert.equal(parseTokenSupply(null), null);
  assert.equal(parseTokenSupply({ value: { amount: "12.5" } }), null);
  assert.equal(parseTokenSupply({ value: {} }), null);
  const parsed = parseMintAccount(
    mintAccountResult({}, { owner: TOKEN_2022_PROGRAM }),
  );
  assert.equal(parsed.program, "Token-2022");
  assert.equal(parsed.isMint, true);
  assert.deepEqual(parseMintAccount({ value: null }), {
    exists: false,
    slot: null,
  });
  // A non-mint account keeps authorities null instead of inventing them.
  const notMint = parseMintAccount({
    context: { slot: 7 },
    value: {
      data: { parsed: { type: "account", info: {} } },
      owner: TOKEN_PROGRAM,
      lamports: 10,
      executable: false,
    },
  });
  assert.equal(notMint.isMint, false);
  assert.equal(notMint.mintAuthority, null);
});

test("custom RPC URL is used but never echoed back (may carry a key)", async () => {
  const { calls, fetchImpl } = mockRpc({
    getTokenSupply: rpcOk(supplyResult()),
    getAccountInfo: rpcOk(mintAccountResult()),
  });
  const secretUrl = "https://rpc.example.com/?api-key=do-not-echo";
  const onchain = await fetchSolanaOnchain(BONK, {
    fetchImpl,
    rpcUrl: secretUrl,
  });
  assert.equal(calls[0].url, secretUrl);
  assert.equal(onchain.endpoint, "custom");
  assert.ok(!JSON.stringify(onchain).includes("do-not-echo"));
});
