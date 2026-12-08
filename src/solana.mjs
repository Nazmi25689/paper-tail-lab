// Paper Tail Lab Solana integration: READ-ONLY JSON-RPC only.
//
// The server queries the public Solana mainnet-beta endpoint for the mint
// being backtested and cross-checks what the chain says (supply, decimals,
// mint/freeze authorities, owning token program) against the CoinGecko
// market data that drives the backtest. That is the whole integration:
//
//   - Only two RPC methods are ever sent: `getTokenSupply` and
//     `getAccountInfo` (jsonParsed). Both are pure reads.
//   - No wallet is connected, nothing is signed, no transaction is built
//     or submitted, and no funds move. There is no code path here that
//     could do any of that.
//   - Failure is non-fatal by design: every function resolves (never
//     rejects) and reports `status: "unavailable" | "partial" | "ok"`, so
//     a rate-limited or unreachable public RPC degrades the on-chain panel
//     without touching the backtest itself.
//
// The endpoint can be overridden with the SOLANA_RPC_URL environment
// variable (e.g. a private RPC provider); the default is the public
// mainnet-beta endpoint, which needs no key and costs nothing.
import { isValidSolanaAddress } from "./backtest.mjs";

export const SOLANA_RPC_URL_DEFAULT = "https://api.mainnet-beta.solana.com";
export const SOLANA_CLUSTER = "mainnet-beta";

// The only RPC methods this module will ever call. Kept as a frozen
// allow-list so "read-only" is enforced by construction, not convention.
export const SOLANA_READ_METHODS = Object.freeze([
  "getTokenSupply",
  "getAccountInfo",
]);

const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

function finiteNumber(value) {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num : null;
}

function programLabel(owner) {
  if (owner === TOKEN_PROGRAM_ID) return "SPL Token";
  if (owner === TOKEN_2022_PROGRAM_ID) return "Token-2022";
  return owner ? "other program" : null;
}

/**
 * Parse a `getTokenSupply` result. Returns null when the shape is not a
 * usable supply (missing/non-numeric amount); the raw amount string is
 * kept verbatim because supplies routinely exceed Number.MAX_SAFE_INTEGER.
 */
export function parseTokenSupply(result) {
  const value = result?.value;
  if (!value || typeof value.amount !== "string" || !/^\d+$/.test(value.amount)) {
    return null;
  }
  const decimals = finiteNumber(value.decimals);
  const uiAmount =
    finiteNumber(value.uiAmountString) ?? finiteNumber(value.uiAmount);
  return {
    rawAmount: value.amount,
    decimals: decimals !== null && Number.isInteger(decimals) ? decimals : null,
    uiAmount,
    slot: finiteNumber(result?.context?.slot),
  };
}

/**
 * Parse a `getAccountInfo` (jsonParsed) result for a mint account.
 * `exists: false` when the account is absent on this cluster (value null);
 * authority fields stay null when the chain says they are renounced, and
 * are never invented when the parse is not a mint.
 */
export function parseMintAccount(result) {
  const value = result?.value;
  if (value === null || value === undefined) {
    return { exists: false, slot: finiteNumber(result?.context?.slot) };
  }
  const parsed = value.data?.parsed;
  const info = parsed?.type === "mint" ? parsed.info : null;
  return {
    exists: true,
    slot: finiteNumber(result?.context?.slot),
    owner: typeof value.owner === "string" ? value.owner : null,
    program: programLabel(value.owner),
    lamports: finiteNumber(value.lamports),
    executable: value.executable === true,
    isMint: info !== null,
    decimals:
      info && Number.isInteger(finiteNumber(info.decimals))
        ? finiteNumber(info.decimals)
        : null,
    rawSupply:
      info && typeof info.supply === "string" && /^\d+$/.test(info.supply)
        ? info.supply
        : null,
    mintAuthority:
      info && typeof info.mintAuthority === "string"
        ? info.mintAuthority
        : null,
    freezeAuthority:
      info && typeof info.freezeAuthority === "string"
        ? info.freezeAuthority
        : null,
    isInitialized: info ? info.isInitialized === true : null,
  };
}

async function rpcCall(fetchImpl, rpcUrl, method, params, timeoutMs) {
  if (!SOLANA_READ_METHODS.includes(method)) {
    // Defensive: unreachable in this codebase, but the allow-list is the
    // guarantee that no write method can ever be sent.
    return { ok: false, error: `method ${method} is not read-only` };
  }
  let response;
  try {
    response = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: method, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
  } catch {
    return { ok: false, error: "Solana RPC unreachable or timed out" };
  }
  if (!response.ok) {
    await response.text?.().catch(() => "");
    return { ok: false, error: `Solana RPC returned HTTP ${response.status}` };
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, error: "Solana RPC returned invalid JSON" };
  }
  if (payload?.error) {
    const code = payload.error.code ?? "unknown";
    const message = String(payload.error.message ?? "").slice(0, 160);
    return { ok: false, error: `Solana RPC error ${code}: ${message}` };
  }
  if (!("result" in (payload ?? {}))) {
    return { ok: false, error: "Solana RPC response had no result" };
  }
  return { ok: true, result: payload.result };
}

/**
 * Fetch on-chain facts for a mint. Never rejects.
 *
 * Returns { status, cluster, endpoint, mint, supply, mintAccount, errors }
 * where status is "ok" (both reads succeeded), "partial" (one did) or
 * "unavailable" (neither did, or the mint is invalid). `endpoint` is the
 * public host name only — a custom SOLANA_RPC_URL may embed an API key,
 * so it is reported as "custom" and never echoed.
 */
export async function fetchSolanaOnchain(
  mint,
  {
    fetchImpl = fetch,
    rpcUrl = SOLANA_RPC_URL_DEFAULT,
    timeoutMs = 6_000,
  } = {},
) {
  const endpoint =
    rpcUrl === SOLANA_RPC_URL_DEFAULT ? "api.mainnet-beta.solana.com" : "custom";
  const base = {
    cluster: SOLANA_CLUSTER,
    endpoint,
    mint: typeof mint === "string" ? mint : null,
    supply: null,
    mintAccount: null,
    errors: {},
  };
  if (!isValidSolanaAddress(mint)) {
    return {
      ...base,
      status: "unavailable",
      errors: { mint: "not a valid Solana mint address" },
    };
  }
  const [supplyCall, accountCall] = await Promise.all([
    rpcCall(fetchImpl, rpcUrl, "getTokenSupply", [mint], timeoutMs),
    rpcCall(
      fetchImpl,
      rpcUrl,
      "getAccountInfo",
      [mint, { encoding: "jsonParsed" }],
      timeoutMs,
    ),
  ]);

  const errors = {};
  let supply = null;
  let mintAccount = null;
  if (supplyCall.ok) {
    supply = parseTokenSupply(supplyCall.result);
    if (!supply) errors.getTokenSupply = "unparsable getTokenSupply result";
  } else {
    errors.getTokenSupply = supplyCall.error;
  }
  if (accountCall.ok) {
    mintAccount = parseMintAccount(accountCall.result);
  } else {
    errors.getAccountInfo = accountCall.error;
  }

  const successes = (supply ? 1 : 0) + (mintAccount ? 1 : 0);
  return {
    ...base,
    status: successes === 2 ? "ok" : successes === 1 ? "partial" : "unavailable",
    supply,
    mintAccount,
    errors,
  };
}

/**
 * Cross-check on-chain facts against each other and against CoinGecko
 * market data. `market` is { priceUsd, fdvUsd, marketCapUsd, priceSource }
 * with any field nullable. Every check is { id, label, status, detail }
 * with status "ok" | "warn" | "unavailable" — a check that cannot run
 * says so instead of passing silently.
 */
export function buildOnchainReport(onchain, market = {}) {
  const { supply, mintAccount } = onchain;
  const priceUsd = finiteNumber(market.priceUsd);
  const fdvUsd = finiteNumber(market.fdvUsd);
  const impliedFdvUsd =
    supply?.uiAmount != null && priceUsd !== null && priceUsd > 0
      ? supply.uiAmount * priceUsd
      : null;
  const fdvDiffPct =
    impliedFdvUsd !== null && fdvUsd !== null && fdvUsd > 0
      ? ((impliedFdvUsd - fdvUsd) / fdvUsd) * 100
      : null;

  const checks = [];
  const add = (id, label, status, detail) =>
    checks.push({ id, label, status, detail });

  if (mintAccount && !mintAccount.exists) {
    add(
      "mint-exists",
      "Mint account on mainnet-beta",
      "warn",
      "No account exists at this address on mainnet-beta — the mint may be wrong, on another cluster, or not a token mint.",
    );
  } else if (mintAccount?.exists && !mintAccount.isMint) {
    add(
      "mint-exists",
      "Mint account on mainnet-beta",
      "warn",
      `Account exists but does not parse as a token mint (owner: ${mintAccount.program ?? "unknown"}).`,
    );
  } else if (mintAccount?.exists) {
    add(
      "mint-exists",
      "Mint account on mainnet-beta",
      "ok",
      `Mint account found, owned by ${mintAccount.program ?? "an unknown program"}.`,
    );
  } else {
    add("mint-exists", "Mint account on mainnet-beta", "unavailable", "getAccountInfo did not return.");
  }

  if (supply && mintAccount?.rawSupply) {
    add(
      "supply-consistency",
      "Supply agrees across RPC reads",
      supply.rawAmount === mintAccount.rawSupply ? "ok" : "warn",
      supply.rawAmount === mintAccount.rawSupply
        ? "getTokenSupply and the mint account report the same raw supply."
        : "getTokenSupply and the mint account disagree on raw supply (reads may straddle a mint/burn).",
    );
  } else {
    add("supply-consistency", "Supply agrees across RPC reads", "unavailable", "Needs both getTokenSupply and the mint account.");
  }

  if (supply?.decimals != null && mintAccount?.decimals != null) {
    add(
      "decimals-consistency",
      "Decimals agree across RPC reads",
      supply.decimals === mintAccount.decimals ? "ok" : "warn",
      `getTokenSupply: ${supply.decimals}, mint account: ${mintAccount.decimals}.`,
    );
  } else {
    add("decimals-consistency", "Decimals agree across RPC reads", "unavailable", "Decimals missing from one of the RPC reads.");
  }

  if (mintAccount?.isMint) {
    add(
      "mint-authority",
      "Mint authority",
      mintAccount.mintAuthority ? "warn" : "ok",
      mintAccount.mintAuthority
        ? "Still set — whoever holds it can mint more supply and dilute holders."
        : "Renounced (null) — supply cannot be increased by minting.",
    );
    add(
      "freeze-authority",
      "Freeze authority",
      mintAccount.freezeAuthority ? "warn" : "ok",
      mintAccount.freezeAuthority
        ? "Still set — whoever holds it can freeze token accounts."
        : "Renounced (null) — accounts cannot be frozen by an authority.",
    );
  } else {
    add("mint-authority", "Mint authority", "unavailable", "Mint account not parsed.");
    add("freeze-authority", "Freeze authority", "unavailable", "Mint account not parsed.");
  }

  if (impliedFdvUsd !== null && fdvDiffPct !== null) {
    add(
      "fdv-cross-check",
      "Implied FDV vs CoinGecko FDV",
      Math.abs(fdvDiffPct) <= 5 ? "ok" : "warn",
      `On-chain supply × price implies an FDV ${Math.abs(fdvDiffPct).toFixed(1)}% ${fdvDiffPct >= 0 ? "above" : "below"} CoinGecko's FDV (price: ${market.priceSource ?? "CoinGecko"}). Large gaps can mean a stale price, a different supply definition, or a mint mismatch.`,
    );
  } else if (impliedFdvUsd !== null) {
    add(
      "fdv-cross-check",
      "Implied FDV vs CoinGecko FDV",
      "unavailable",
      "CoinGecko did not report an FDV for this token, so only the implied FDV (on-chain supply × price) is shown.",
    );
  } else {
    add(
      "fdv-cross-check",
      "Implied FDV vs CoinGecko FDV",
      "unavailable",
      "Needs on-chain supply and a CoinGecko price.",
    );
  }

  return {
    ...onchain,
    market: {
      priceUsd,
      fdvUsd,
      marketCapUsd: finiteNumber(market.marketCapUsd),
      priceSource: market.priceSource ?? null,
    },
    impliedFdvUsd,
    fdvDiffPct,
    checks,
  };
}
