// Paper Tail Lab server: zero-dependency Node.js 20+.
// Serves the static UI plus a small JSON API. The CoinGecko API key is
// read from the server environment / .env only; it is never sent to the
// browser, logged, or included in error responses. Solana access is
// read-only JSON-RPC (getTokenSupply / getAccountInfo on mainnet-beta,
// see src/solana.mjs): no wallet is ever connected, nothing is signed,
// and no order is ever placed — this is a paper/backtest lab.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isValidSolanaAddress,
  selectClosedDailyBars,
  runBacktest,
} from "./src/backtest.mjs";
import {
  SOLANA_CLUSTER,
  SOLANA_RPC_URL_DEFAULT,
  buildOnchainReport,
  fetchSolanaOnchain,
} from "./src/solana.mjs";
import { fetchBacktestMarketData } from "./src/market-data.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");
const SAMPLE_PATH = join(ROOT, "data", "sample-bonk.json");
const MAX_BODY_BYTES = 16 * 1024;
const COINGECKO_BASE =
  "https://pro-api.coingecko.com/api/v3/onchain/networks/solana/tokens";

// Minimal .env loader (KEY=VALUE per line). Existing environment wins.
function loadDotEnv() {
  const envPath = join(ROOT, ".env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}
loadDotEnv();

const PORT = Number(process.env.PORT) || 3000;

function apiKey() {
  const key = process.env.COINGECKO_API_KEY;
  return typeof key === "string" && key.trim() ? key.trim() : null;
}

// Read-only Solana RPC endpoint. Defaults to the public mainnet-beta
// endpoint (no key, no cost); SOLANA_RPC_URL can point at a private
// provider. The value is never sent to the browser (it may embed a key).
function solanaRpcUrl() {
  const url = process.env.SOLANA_RPC_URL;
  return typeof url === "string" && url.trim()
    ? url.trim()
    : SOLANA_RPC_URL_DEFAULT;
}

// On-chain enrichment for a backtest response. Never rejects: RPC
// failure degrades to status "unavailable"/"partial" in the payload and
// the backtest result is unaffected.
async function onchainReport(mint, market) {
  const onchain = await fetchSolanaOnchain(mint, { rpcUrl: solanaRpcUrl() });
  return buildOnchainReport(onchain, market);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(payload));
}

function sendError(res, status, code, message) {
  sendJson(res, status, { ok: false, error: { code, message } });
}

async function serveFile(res, filePath, req) {
  try {
    const content = await readFile(filePath);
    res.writeHead(200, {
      "content-type": MIME[extname(filePath)] ?? "application/octet-stream",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'self'; img-src 'self' https: data:; style-src 'self'; script-src 'self'; connect-src 'self'",
    });
    res.end(req.method === "HEAD" ? undefined : content);
  } catch {
    sendError(res, 404, "not_found", "Not found.");
  }
}

async function serveStatic(req, res, pathname) {
  // The pure engine is shared with the browser for the kill-switch state
  // machine; it contains no secrets.
  if (pathname === "/engine.mjs") {
    return serveFile(res, join(ROOT, "src", "backtest.mjs"), req);
  }
  const relative = pathname === "/" ? "index.html" : pathname.slice(1);
  const filePath = normalize(join(PUBLIC_DIR, relative));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendError(res, 404, "not_found", "Not found.");
    return undefined;
  }
  return serveFile(res, filePath, req);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(
          Object.assign(new Error("Request body too large."), {
            status: 413,
            code: "body_too_large",
          }),
        );
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(
          Object.assign(new Error("Request body must be valid JSON."), {
            status: 400,
            code: "invalid_json",
          }),
        );
      }
    });
    req.on("error", reject);
  });
}

async function fetchCoinGecko(path, key) {
  const response = await fetch(`${COINGECKO_BASE}${path}`, {
    headers: { accept: "application/json", "x-cg-pro-api-key": key },
    signal: AbortSignal.timeout(12_000),
    redirect: "error",
  });
  if (!response.ok) {
    // Drain without surfacing the upstream body.
    await response.text().catch(() => "");
    return { ok: false, status: response.status, data: null };
  }
  return { ok: true, status: response.status, data: await response.json() };
}

function loadSample() {
  return JSON.parse(readFileSync(SAMPLE_PATH, "utf8"));
}

function backtestResponse(res, { source, mint, name, symbol, bars, config, extra, onchain }) {
  let result;
  try {
    result = runBacktest(bars, config ?? {});
  } catch (err) {
    if (err instanceof RangeError) {
      sendError(res, 400, "invalid_config", err.message);
      return;
    }
    throw err;
  }
  sendJson(res, 200, {
    ok: true,
    source,
    mint,
    name: name ?? null,
    symbol: symbol ?? null,
    bars: bars.map(({ date, close, volume }) => ({ date, close, volume })),
    ...extra,
    onchain: onchain ?? null,
    result,
  });
}

async function handleBacktest(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendError(res, err.status ?? 400, err.code ?? "bad_request", err.message);
    return;
  }
  const config =
    body?.config && typeof body.config === "object" ? body.config : {};

  if (body?.useSample === true) {
    let sample;
    try {
      sample = loadSample();
    } catch {
      sendError(res, 500, "sample_missing", "Bundled sample snapshot is missing.");
      return;
    }
    const fetchedAt = Date.parse(sample.fetchedAt);
    if (!Number.isFinite(fetchedAt)) {
      sendError(res, 500, "invalid_sample", "Bundled sample has no valid observation time.");
      return;
    }
    const { bars: sampleBars, history } = selectClosedDailyBars(sample.ohlcv_list, fetchedAt);
    if (sampleBars.length < 2) {
      sendError(res, 422, "insufficient_data", "The sample has fewer than 2 consecutive closed UTC daily bars after excluding gaps and unfinished candles.");
      return;
    }
    // The backtest itself is offline; the on-chain panel still tries a
    // live read-only RPC check for the sample mint and degrades quietly
    // if the endpoint is unreachable.
    const sampleOnchain = await onchainReport(sample.mint, {
      priceUsd: sampleBars.length ? sampleBars[sampleBars.length - 1].close : null,
      priceSource: "CoinGecko sample snapshot (last close)",
    });
    backtestResponse(res, {
      source: "sample",
      mint: sample.mint,
      name: sample.name,
      symbol: sample.symbol,
      bars: sampleBars,
      config,
      onchain: sampleOnchain,
      extra: {
        history,
        sample: {
          fetchedAt: sample.fetchedAt,
          requestedLimitDays: sample.requestedLimitDays,
          barsReturned: sample.barsReturned,
          note: sample.note,
          source: sample.source,
        },
      },
    });
    return;
  }

  const mint = typeof body?.mint === "string" ? body.mint.trim() : "";
  if (!isValidSolanaAddress(mint)) {
    sendError(
      res,
      400,
      "invalid_address",
      "Enter a valid Solana mint address (base58, 32 bytes), or load the sample snapshot.",
    );
    return;
  }
  const key = apiKey();
  if (!key) {
    sendError(
      res,
      503,
      "missing_api_key",
      "Server is not configured: COINGECKO_API_KEY is missing. Copy .env.example to .env and add your CoinGecko Pro API key, or use the sample snapshot.",
    );
    return;
  }

  const encoded = encodeURIComponent(mint);
  // Use the request start, so an upstream call crossing midnight cannot turn
  // a price collected before midnight into a supposedly finalized candle.
  const observedAt = Date.now();
  // Read-only on-chain check runs in parallel with CoinGecko; it never
  // rejects, so it cannot fail the backtest.
  const onchainPromise = fetchSolanaOnchain(mint, { rpcUrl: solanaRpcUrl() });
  let tokenResult;
  let ohlcvResult;
  try {
    ({ tokenResult, ohlcvResult } = await fetchBacktestMarketData(encoded, key, fetchCoinGecko));
  } catch {
    sendError(res, 502, "upstream_unreachable", "Could not reach CoinGecko. Please try again shortly.");
    return;
  }

  if (!ohlcvResult.ok) {
    if (ohlcvResult.status === 404) {
      sendError(res, 404, "token_not_found", "CoinGecko has no Solana OHLCV data for that mint address.");
    } else if (ohlcvResult.status === 429) {
      sendError(res, 429, "rate_limited", "CoinGecko rate limit reached. Please wait and try again.");
    } else if (ohlcvResult.status === 401 || ohlcvResult.status === 403) {
      sendError(res, 502, "upstream_auth", "CoinGecko rejected the server's API key. Check the server configuration.");
    } else {
      sendError(res, 502, "upstream_error", `CoinGecko returned HTTP ${ohlcvResult.status}. Please try again shortly.`);
    }
    return;
  }

  const { bars, history } = selectClosedDailyBars(
    ohlcvResult.data?.data?.attributes?.ohlcv_list,
    observedAt,
  );
  if (bars.length < 2) {
    sendError(
      res,
      422,
      "insufficient_data",
      "Fewer than 2 consecutive closed UTC daily bars are available after excluding gaps and unfinished candles. No prices were filled in.",
    );
    return;
  }

  // Token name/symbol are enrichment only; missing stays null.
  const attrs = tokenResult.ok
    ? tokenResult.data?.data?.attributes
    : null;
  const metaBase = ohlcvResult.data?.meta?.base;
  const onchain = buildOnchainReport(await onchainPromise, {
    priceUsd: attrs?.price_usd ?? bars[bars.length - 1].close,
    fdvUsd: attrs?.fdv_usd ?? null,
    marketCapUsd: attrs?.market_cap_usd ?? null,
    priceSource: attrs?.price_usd
      ? "CoinGecko token endpoint"
      : "CoinGecko OHLCV (last close)",
  });
  backtestResponse(res, {
    source: "live",
    mint,
    name: attrs?.name ?? metaBase?.name ?? null,
    symbol: attrs?.symbol ?? metaBase?.symbol ?? null,
    bars,
    config,
    onchain,
    extra: { history },
  });
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/health") {
      if (req.method !== "GET") return sendError(res, 405, "method_not_allowed", "Use GET.");
      return sendJson(res, 200, {
        ok: true,
        service: "paper-tail-lab",
        coingeckoConfigured: Boolean(apiKey()),
        solanaRpc: `${SOLANA_CLUSTER} (read-only)`,
        sampleAvailable: existsSync(SAMPLE_PATH),
        time: new Date().toISOString(),
      });
    }
    if (url.pathname === "/api/backtest") {
      if (req.method !== "POST") return sendError(res, 405, "method_not_allowed", "Use POST.");
      return await handleBacktest(req, res);
    }
    if (url.pathname.startsWith("/api/")) {
      return sendError(res, 404, "not_found", "Unknown API route.");
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      return sendError(res, 405, "method_not_allowed", "Use GET.");
    }
    return await serveStatic(req, res, url.pathname);
  } catch {
    if (!res.headersSent) sendError(res, 500, "internal_error", "Unexpected server error.");
    return undefined;
  }
});

server.listen(PORT, () => {
  console.log(`Paper Tail Lab listening on http://localhost:${PORT}`);
  console.log(`CoinGecko API key configured: ${Boolean(apiKey())}`);
  console.log(
    `Solana RPC: ${SOLANA_CLUSTER} read-only via ${
      solanaRpcUrl() === SOLANA_RPC_URL_DEFAULT
        ? "api.mainnet-beta.solana.com"
        : "custom SOLANA_RPC_URL"
    }`,
  );
});
