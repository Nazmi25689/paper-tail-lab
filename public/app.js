// Paper Tail Lab front end. Talks only to this server's /api/backtest;
// the CoinGecko key never reaches the browser, and neither does any
// Solana RPC credential — the server does the read-only mainnet-beta
// JSON-RPC reads and returns the cross-check report in the response.
// The kill-switch state machine is imported from the same pure engine
// the server and tests use.
import { PAPER_BOT_INITIAL, paperBotReducer } from "/engine.mjs";

const COLORS = {
  "buy-hold": "#d81b8c",
  "sma-momentum": "#e85d04",
  "mean-reversion": "#0090c1",
};
const CONFIG_FIELDS = [
  "initialCapital",
  "maxPositionPct",
  "stopLossPct",
  "feePct",
  "smaFast",
  "smaSlow",
  "meanRevPeriod",
  "meanRevThresholdPct",
];

const $ = (id) => document.getElementById(id);
let lastResult = null;
let botState = { ...PAPER_BOT_INITIAL };
let botTimer = null;

function fmtUsd(v) {
  return v === null || v === undefined
    ? "—"
    : `$${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}
function fmtPct(v, digits = 2) {
  if (v === null || v === undefined) return "—";
  return `${v > 0 ? "+" : ""}${v.toFixed(digits)}%`;
}
function pctCell(v) {
  if (v === null || v === undefined) return "<td>—</td>";
  const cls = v > 0 ? "pos" : v < 0 ? "neg" : "";
  return `<td class="${cls}">${fmtPct(v)}</td>`;
}
function fmtPrice(v) {
  if (v === null || v === undefined) return "—";
  return v >= 1 ? v.toFixed(4) : v.toPrecision(4);
}
function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}
function fmtCompact(v) {
  if (v === null || v === undefined) return "—";
  return v.toLocaleString("en-US", {
    notation: "compact",
    maximumFractionDigits: 3,
  });
}
function shortAddr(v) {
  if (!v) return "—";
  return v.length > 14 ? `${v.slice(0, 6)}…${v.slice(-6)}` : v;
}

function readConfig() {
  const config = {};
  for (const field of CONFIG_FIELDS) {
    const raw = $(`cfg-${field}`).value;
    if (raw !== "") config[field] = Number(raw);
  }
  return config;
}

function setStatus(message, isError = false) {
  const el = $("status");
  el.textContent = message;
  el.classList.toggle("error", isError);
}

async function runBacktest(payload) {
  $("run-btn").disabled = true;
  $("sample-btn").disabled = true;
  setStatus("Running…");
  try {
    const res = await fetch("/api/backtest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...payload, config: readConfig() }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error?.message ?? `Request failed (HTTP ${res.status}).`);
    }
    lastResult = data;
    renderResults(data);
    setStatus(
      data.source === "sample"
        ? "Sample snapshot loaded — same engine, offline data."
        : "Live CoinGecko data loaded.",
    );
  } catch (err) {
    setStatus(err.message, true);
  } finally {
    $("run-btn").disabled = false;
    $("sample-btn").disabled = false;
  }
}

function renderResults(data) {
  const { result } = data;
  $("results-card").classList.remove("hidden");
  $("bot-card").classList.remove("hidden");

  const label = [data.name, data.symbol ? `(${data.symbol})` : ""]
    .filter(Boolean)
    .join(" ");
  let meta =
    `${label || data.mint} · ${result.bars} closed UTC daily bars, ${result.startDate} → ${result.endDate} · ` +
    `close ${fmtPrice(result.firstClose)} → ${fmtPrice(result.lastClose)} (${fmtPct(result.priceChangePct)}) · ` +
    `paper capital ${fmtUsd(result.config.initialCapital)}, max position ${result.config.maxPositionPct}%, ` +
    `stop-loss ${result.config.stopLossPct}%, fee ${result.config.feePct}%/fill.`;
  if (data.source === "sample" && data.sample) {
    meta +=
      ` Sample snapshot fetched ${data.sample.fetchedAt} from CoinGecko ` +
      `(limit=${data.sample.requestedLimitDays} requested, ${data.sample.barsReturned} bars returned).`;
  }
  const history = data.history;
  if (history) {
    if (history.unclosedBars) meta += ` Excluded ${history.unclosedBars} unfinished daily candle(s).`;
    if (history.missingDays) {
      meta += ` Used only the latest consecutive run: ${history.missingDays} missing day(s) in the returned history, ${history.excludedOlderBars} earlier bar(s) excluded. No prices filled in.`;
    }
    if (history.nonDailyBars) meta += ` Excluded ${history.nonDailyBars} non-UTC-daily timestamp(s).`;
  }
  $("result-meta").textContent = meta;
  renderOnchain(data.onchain);

  const tbody = $("compare-table").querySelector("tbody");
  tbody.innerHTML = result.strategies
    .map(
      (s) => `<tr>
        <td><span class="dot" style="background:${COLORS[s.id]}"></span>${s.name}</td>
        <td>${fmtUsd(s.finalEquity)}</td>
        ${pctCell(s.totalReturnPct)}
        ${pctCell(s.maxDrawdownPct)}
        <td>${s.volatilityPct === null ? "—" : `${s.volatilityPct.toFixed(1)}%`}</td>
        <td>${s.tradeCount} (${s.closedTrades} closed)</td>
        <td>${s.winRatePct === null ? "—" : `${s.winRatePct.toFixed(0)}%`}</td>
        <td>${s.exposurePct.toFixed(0)}%</td>
      </tr>`,
    )
    .join("");

  $("legend").innerHTML = result.strategies
    .map(
      (s) =>
        `<li><span class="dot" style="background:${COLORS[s.id]}"></span>${s.name} — ${s.summary}</li>`,
    )
    .join("");

  const warm = result.strategies.filter((s) => s.insufficientData);
  $("warmup-note").textContent = warm.length
    ? `Note: ${warm.map((s) => s.name).join(", ")} need(s) more bars than this series has ` +
      `for warm-up, so it stayed in cash. That is reported, not hidden — try a mint with ` +
      `a longer history or shorter windows.`
    : "";

  renderTradeTabs(result);
  drawChart(result);
  resetBot(result);
}

// Read-only Solana RPC report from the server. When the public endpoint
// is unreachable the panel says so plainly — the backtest above is
// unaffected and nothing on-chain is invented to fill the gap.
function renderOnchain(onchain) {
  const panel = $("onchain-panel");
  if (!onchain) {
    panel.classList.add("hidden");
    return;
  }
  panel.classList.remove("hidden");
  const { supply, mintAccount, market } = onchain;
  const slot = supply?.slot ?? mintAccount?.slot ?? null;
  $("onchain-note").textContent =
    onchain.status === "unavailable"
      ? `Solana RPC (${onchain.endpoint}) did not answer, so no on-chain check this run. The backtest is unaffected.`
      : `${onchain.cluster} via ${onchain.endpoint}` +
        (slot !== null ? ` · slot ${slot.toLocaleString("en-US")}` : "") +
        (onchain.status === "partial"
          ? " · partial data — one RPC read failed, see checks below."
          : "") +
        " Read-only: no wallet, no signing, no transactions.";

  const authority = (v) => (v ? `set (${shortAddr(v)})` : "renounced (null)");
  const cells = [
    ["Total supply (on-chain)", supply ? fmtCompact(supply.uiAmount) : "—"],
    ["Decimals", supply?.decimals ?? mintAccount?.decimals ?? "—"],
    ["Token program", mintAccount?.program ?? "—"],
    [
      "Mint authority",
      mintAccount?.isMint ? authority(mintAccount.mintAuthority) : "—",
    ],
    [
      "Freeze authority",
      mintAccount?.isMint ? authority(mintAccount.freezeAuthority) : "—",
    ],
    [
      "Price (CoinGecko)",
      market?.priceUsd != null ? `$${fmtPrice(market.priceUsd)}` : "—",
    ],
    ["Implied FDV (supply × price)", fmtUsd(onchain.impliedFdvUsd)],
    ["CoinGecko FDV", fmtUsd(market?.fdvUsd)],
  ];
  $("onchain-grid").innerHTML = cells
    .map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`)
    .join("");

  const marks = { ok: "✓", warn: "⚠", unavailable: "—" };
  $("onchain-checks").innerHTML = (onchain.checks ?? [])
    .map(
      (c) =>
        `<li class="check-${esc(c.status)}"><span aria-hidden="true">${marks[c.status] ?? "—"}</span> <strong>${esc(c.label)}:</strong> ${esc(c.detail)}</li>`,
    )
    .join("");
}

function renderTradeTabs(result) {
  const tabs = $("trade-tabs");
  tabs.innerHTML = "";
  result.strategies.forEach((s, i) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "tab";
    btn.textContent = s.name;
    btn.setAttribute("aria-selected", i === 0 ? "true" : "false");
    btn.addEventListener("click", () => {
      tabs.querySelectorAll("button").forEach((b) =>
        b.setAttribute("aria-selected", b === btn ? "true" : "false"),
      );
      renderTrades(s);
    });
    tabs.appendChild(btn);
  });
  renderTrades(result.strategies[0]);
}

function renderTrades(strategy) {
  const tbody = $("trade-table").querySelector("tbody");
  if (!strategy.trades.length) {
    tbody.innerHTML =
      `<tr><td colspan="7">No trades — the strategy stayed in cash for this series.</td></tr>`;
    return;
  }
  tbody.innerHTML = strategy.trades
    .map(
      (t) => `<tr>
        <td>${t.date}</td>
        <td class="${t.side === "buy" ? "pos" : "neg"}">${t.side.toUpperCase()}</td>
        <td>${fmtPrice(t.price)}</td>
        <td>${t.units.toLocaleString("en-US", { maximumFractionDigits: 4 })}</td>
        <td>${fmtUsd(t.notionalUsd)}</td>
        <td>${t.reason}</td>
        ${pctCell(t.pnlPct)}
      </tr>`,
    )
    .join("");
}

function drawChart(result) {
  const canvas = $("chart");
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 960;
  const height = 320;
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  const pad = { l: 64, r: 16, t: 16, b: 30 };
  const plotW = width - pad.l - pad.r;
  const plotH = height - pad.t - pad.b;
  const all = result.strategies.flatMap((s) =>
    s.equityCurve.map((p) => p.equity),
  );
  let min = Math.min(...all, result.config.initialCapital);
  let max = Math.max(...all, result.config.initialCapital);
  if (min === max) { min *= 0.99; max *= 1.01; }
  const span = max - min;
  min -= span * 0.05;
  max += span * 0.05;
  const n = result.bars;
  const x = (i) => pad.l + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const y = (v) => pad.t + (1 - (v - min) / (max - min)) * plotH;

  ctx.strokeStyle = "#b9d9f2";
  ctx.fillStyle = "#47617f";
  ctx.font = "11px system-ui, sans-serif";
  ctx.lineWidth = 1;
  for (let g = 0; g <= 4; g += 1) {
    const v = min + ((max - min) * g) / 4;
    ctx.beginPath();
    ctx.moveTo(pad.l, y(v));
    ctx.lineTo(width - pad.r, y(v));
    ctx.stroke();
    ctx.fillText(fmtUsd(v), 6, y(v) + 4);
  }
  // Starting-capital reference line.
  ctx.strokeStyle = "#12355b";
  ctx.setLineDash([5, 5]);
  ctx.beginPath();
  ctx.moveTo(pad.l, y(result.config.initialCapital));
  ctx.lineTo(width - pad.r, y(result.config.initialCapital));
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = "#47617f";
  ctx.fillText(result.startDate, pad.l, height - 10);
  const endLabel = result.endDate;
  ctx.fillText(endLabel, width - pad.r - ctx.measureText(endLabel).width, height - 10);

  for (const s of result.strategies) {
    ctx.strokeStyle = COLORS[s.id];
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    s.equityCurve.forEach((p, i) => {
      if (i === 0) ctx.moveTo(x(i), y(p.equity));
      else ctx.lineTo(x(i), y(p.equity));
    });
    ctx.stroke();
    const last = s.equityCurve[s.equityCurve.length - 1];
    if (last) {
      ctx.fillStyle = COLORS[s.id];
      ctx.beginPath();
      ctx.arc(x(s.equityCurve.length - 1), y(last.equity), 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

// --- Paper bot replay + kill switch ---
function botStrategy() {
  if (!lastResult) return null;
  const id = $("bot-strategy").value;
  return lastResult.result.strategies.find((s) => s.id === id) ?? null;
}

function renderBot() {
  const s = botStrategy();
  const statusEl = $("bot-status");
  statusEl.textContent = botState.status === "killed" ? "stopped" : botState.status;
  statusEl.classList.toggle("killed", botState.status === "killed");
  if (!s) return;
  const point = s.equityCurve[Math.min(botState.cursor, s.equityCurve.length - 1)];
  $("bot-day").textContent = point
    ? `${point.date} (day ${botState.cursor + 1}/${s.equityCurve.length})`
    : "—";
  $("bot-equity").textContent = point ? fmtUsd(point.equity) : "—";
  $("bot-position").textContent = point?.holding ? "long (paper)" : "flat";
}

function dispatchBot(action) {
  const s = botStrategy();
  const total = s ? s.equityCurve.length : 0;
  botState = paperBotReducer(botState, { ...action, total });
  if (s && botState.status !== "killed") {
    const point = s.equityCurve[Math.min(botState.cursor, total - 1)];
    botState = paperBotReducer(botState, {
      type: "SET_POSITION",
      flat: !point?.holding,
      total,
    });
  }
  if (botState.status !== "running" && botTimer) {
    clearInterval(botTimer);
    botTimer = null;
  }
  renderBot();
}

function resetBot(result) {
  if (botTimer) clearInterval(botTimer);
  botTimer = null;
  botState = { ...PAPER_BOT_INITIAL };
  const select = $("bot-strategy");
  select.innerHTML = result.strategies
    .map((s) => `<option value="${s.id}">${s.name}</option>`)
    .join("");
  renderBot();
}

$("bot-start").addEventListener("click", () => {
  dispatchBot({ type: "START" });
  if (botState.status === "running" && !botTimer) {
    botTimer = setInterval(() => dispatchBot({ type: "TICK" }), 450);
  }
});
$("bot-pause").addEventListener("click", () => dispatchBot({ type: "PAUSE" }));
$("bot-step").addEventListener("click", () => dispatchBot({ type: "STEP" }));
$("bot-kill").addEventListener("click", () => dispatchBot({ type: "KILL" }));
$("bot-reset").addEventListener("click", () => {
  if (lastResult) resetBot(lastResult.result);
});
$("bot-strategy").addEventListener("change", () => {
  if (lastResult) {
    const keep = $("bot-strategy").value;
    resetBot(lastResult.result);
    $("bot-strategy").value = keep;
    renderBot();
  }
});

$("run-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const mint = $("mint").value.trim();
  if (!mint) {
    setStatus("Paste a Solana mint address, or load the sample snapshot.", true);
    return;
  }
  runBacktest({ mint });
});
$("sample-btn").addEventListener("click", () => runBacktest({ useSample: true }));
window.addEventListener("resize", () => {
  if (lastResult) drawChart(lastResult.result);
});
if (new URLSearchParams(location.search).get("sample") === "1") {
  runBacktest({ useSample: true });
}
