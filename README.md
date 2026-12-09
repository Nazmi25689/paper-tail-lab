# Paper Tail Lab

A paper-trading / backtest laboratory for Solana long-tail tokens. Paste a
Solana mint, and the server pulls up to 90 days of daily OHLCV from the
CoinGecko Onchain API and runs the **same price series** through three
strategies under one shared set of risk limits:

1. **Buy & Hold** — buy once at the first close, hold to the end (passive benchmark).
2. **SMA Momentum** — long while the fast SMA is above the slow SMA.
3. **Mean Reversion** — buy dips a threshold % below the SMA, exit on revert.

Output: equity curves on a canvas chart, total return, max drawdown,
annualised volatility, trade count, win rate, time in market, and a full
trade log per strategy. Risk controls are first-class: a **max-position cap**
(% of equity per entry, applied to all three strategies including the
benchmark), a **stop-loss** (% from entry, active strategies), an optional
per-fill fee. A historical replay shows how exposure changed over the
selected window; **Stop replay** freezes the display without simulating a sale.

**Paper only.** No wallet is connected, nothing is signed, and no order is
ever placed. This is an educational simulation, **not investment advice**.

## Live demo

<https://paper-tail-lab-production.up.railway.app/> — no key needed: click "Load sample (BONK snapshot)". Health check: `/api/health`.

## Screenshots

Use **Load sample (BONK snapshot)** to try this flow without an API key.
The screenshot shows an earlier run; current sample results use finalized
candles only and are listed below.

![Paper Tail Lab home screen](docs/screenshots/home.png)

![BONK sample backtest results](docs/screenshots/sample-results.png)

## Quick start

Requires Node.js 20+. Zero dependencies — nothing to install.

```bash
cp .env.example .env   # then put your CoinGecko Pro API key in .env
npm start              # http://localhost:3000
npm test               # node --test
```

`.env.example` contains only a placeholder. The real key is read by the
server from the `COINGECKO_API_KEY` environment variable (or `.env`) and is
never sent to the browser, logged, or committed (`.env` is git-ignored).

**No key?** Click **“Load sample (BONK snapshot)”** in the UI. It runs the
identical engine on `data/sample-bonk.json` (the on-chain panel still
tries a live read-only RPC check for the sample mint and degrades
quietly offline), a real CoinGecko snapshot of
Bonk (`DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263`) fetched 2026-12-08:
**90 daily bars** are stored exactly as returned. The candle still open
at the recorded capture time is excluded, leaving 89 completed UTC days
for the backtest; no prices are interpolated.

## How CoinGecko API is used

Server-side only, with the `x-cg-pro-api-key` header against
`pro-api.coingecko.com`:

- `GET /api/v3/onchain/networks/solana/tokens/{mint}/ohlcv/day?aggregate=1&limit=90`
  — the daily OHLCV series that feeds every backtest. This is the core data
  source: without it there is no price history to simulate on.
- `GET /api/v3/onchain/networks/solana/tokens/{mint}` — token name/symbol
  for display only; if it fails, those fields stay `null`, never faked.

Rows with a missing/non-positive close and non-UTC-daily timestamps are
dropped. Open UTC candles are excluded using the request start time for
live data and the recorded capture time for the sample. CoinGecko omits
days without swaps. To keep lookbacks, exposure and annualised volatility
on a calendar-day basis, the engine uses only the latest consecutive run
of closed daily candles; it reports gaps and earlier candles left out,
and never fills in prices. Fewer than 2 candles in that run returns HTTP
422. Market data is attributed to [CoinGecko](https://www.coingecko.com)
in the UI footer.

## How Solana is integrated

Real, read-only JSON-RPC against Solana **mainnet-beta**
(`https://api.mainnet-beta.solana.com`, no key, no cost; override with the
`SOLANA_RPC_URL` environment variable to use a private provider — the URL
is never sent to the browser, since it may embed a key). For every
backtest — live mint or the BONK sample — the server queries the mint
being tested with exactly two read methods, enforced by a frozen
allow-list in `src/solana.mjs`:

- `getTokenSupply` — total supply (raw amount string kept verbatim,
  supplies exceed `Number.MAX_SAFE_INTEGER`), decimals, UI amount, slot.
- `getAccountInfo` (`jsonParsed`) — whether the mint account exists,
  its owning program (SPL Token vs Token-2022), decimals, raw supply,
  and the **mint authority** / **freeze authority** (renounced = `null`).

The results are cross-checked against each other (supply and decimals
must agree across the two reads) and against the CoinGecko market data:
**implied FDV = on-chain supply × CoinGecko price** is compared with
CoinGecko's reported FDV, and a still-live mint/freeze authority is
flagged as a warning, not hidden. The UI shows this as the "On-chain
check" panel above the strategy comparison; checks that cannot run say
`unavailable` instead of passing silently.

**Graceful degradation:** the public endpoint is rate-limited, so RPC
failure is non-fatal by design. If one read fails the panel shows
`partial` data; if both fail (or time out after 6s) it reports
`unavailable` and the backtest result is completely unaffected. Nothing
on-chain is ever invented to fill a gap.

There is deliberately **no wallet connection, no signing, and no
transaction submission** anywhere in the codebase — the only RPC methods
that can be sent are the two reads above, and the "bot" is a front-end
replay of historical bars with pretend money.

## Backtest method & limitations

- **Backtest vs paper trading:** a backtest replays history (what the rules
  *would have* done); paper trading runs rules forward on live prices with
  pretend money. The section-3 replay mimics paper trading on historical
  bars. Neither is real trading and neither predicts the future.
- Daily closes only. A signal computed from day *i*'s close fills at day
  *i+1*'s close (no look-ahead). Buy & Hold fills at the first close.
- Every entry deploys at most `maxPositionPct` of current equity; the rest
  stays in cash. Active strategies exit at the daily close once down
  `stopLossPct` from entry, and after a stop-out must see their entry
  signal switch off before re-entering. Buy & Hold is stop-loss-exempt.
- Fractional units; optional flat fee per fill (`feePct`, default 0).
- **Not modelled:** slippage, spread, pool depth / price impact, MEV,
  failed transactions, intraday gaps through the stop (daily-close stops
  can fill far below the stop level), survivorship/selection bias, and
  parameter overfitting. Long-tail tokens are extremely volatile and can go
  to zero.

## API

- `GET /api/health` → `{ ok, service, coingeckoConfigured, solanaRpc, sampleAvailable, time }`
- `POST /api/backtest` with `{ "mint": "<solana mint>", "config": { ... } }`
  for live data, or `{ "useSample": true, "config": { ... } }` for the
  bundled snapshot. Config fields (all optional): `initialCapital`,
  `maxPositionPct`, `stopLossPct`, `feePct`, `smaFast`, `smaSlow`,
  `meanRevPeriod`, `meanRevThresholdPct`. Out-of-range values → HTTP 400.
  The response includes an `onchain` report (see above): `status`
  (`ok` / `partial` / `unavailable`), `supply`, `mintAccount`,
  `impliedFdvUsd`, `fdvDiffPct`, and the `checks` list. RPC failure
  never fails the backtest. The additive `history` object reports
  `unclosedBars`, `missingDays` within the returned closed history,
  `excludedOlderBars` before the latest consecutive run, and
  `nonDailyBars` whose timestamps do not align to UTC midnight.

## Sample output

`POST /api/backtest` with `{ "useSample": true }` and default config
($10,000 paper capital, 50% max position, 12% stop-loss), run 2026-12-08
against the bundled BONK snapshot (89 completed daily bars):

| Strategy | Final equity | Return | Max drawdown | Volatility (ann.) | Trades | Win rate |
|---|---|---|---|---|---|---|
| Buy & Hold | $8,645.42 | −13.55% | −33.93% | 48.5% | 1 | — |
| SMA Momentum (7/21) | $9,317.47 | −6.83% | −8.73% | 12.1% | 2 | 0% |
| Mean Reversion (14d, −5%) | $7,746.75 | −22.53% | −24.89% | 30.6% | 8 | 0% |

Every strategy lost money on this window — that is the honest result, and
exactly why the lab exists: the risk-capped SMA momentum lost the least and
with a quarter of Buy & Hold's drawdown, while dip-buying a falling long-tail
token (mean reversion) was the worst of the three. Past backtests do not
predict future returns.

## Project layout

```
server.mjs            zero-dependency Node server + JSON API
src/backtest.mjs      pure engine: OHLCV normalisation, 3 strategies,
                      risk limits, metrics, replay state machine
src/market-data.mjs   isolates optional CoinGecko metadata failures
src/solana.mjs        read-only Solana JSON-RPC (mainnet-beta):
                      getTokenSupply + getAccountInfo, cross-checks
                      vs CoinGecko, graceful degradation
public/               index.html + styles.css + app.js (canvas chart)
data/sample-bonk.json  real CoinGecko BONK snapshot (see note above)
test/                 node --test suite (engine + mocked Solana RPC)
docs/                 submission draft
```

The browser imports the replay reducer from the same
`src/backtest.mjs` (served as `/engine.mjs`), so UI behaviour and unit
tests share one source of truth.

## License

MIT — see `LICENSE`.
