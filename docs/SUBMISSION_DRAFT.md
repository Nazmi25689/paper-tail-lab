# Paper Tail Lab — Superteam Earn submission draft

Track: Long Tail: Trading & Financial Markets with Coingecko Data
Deadline: 2026-12-16 07:59 CST · Winners announced 2026-12-22

**Project name:** Paper Tail Lab

**One-liner:** A paper-trading / backtest lab for Solana long-tail tokens —
paste a mint, compare Buy & Hold vs SMA momentum vs mean reversion on
CoinGecko daily OHLCV under shared risk limits, with a kill switch. No
wallet, no real trades.

**Description:**
Long-tail Solana tokens are where retail traders blow up: thin liquidity,
violent gaps, and strategies copied from screenshots. Paper Tail Lab lets
anyone test the three most common retail strategies on the *same* real price
history before risking a cent. Paste a mint and the server pulls up to 90
days of daily OHLCV from CoinGecko, then runs Buy & Hold, SMA momentum
(fast/slow crossover) and mean reversion (buy dips below the SMA) side by
side: equity curves, total return, max drawdown, annualised volatility,
trade count, win rate, time in market, and a full trade log. Risk controls
are the product, not an afterthought — a max-position cap applied to every
strategy including the benchmark, a stop-loss with anti-re-entry blocking
after a stop-out, optional per-fill fees, and a paper-bot replay with a
kill switch that halts the simulation and flattens the paper position until
reset. The UI explains backtest vs paper trading, the execution model
(next-close fills, no look-ahead), and what is *not* modelled (slippage,
pool depth, intraday gaps, survivorship bias, overfitting), with a clear
not-investment-advice disclaimer. A bundled real CoinGecko BONK snapshot
lets anyone run the full engine with no API key; where the API returned too
few bars, strategies report “insufficient warm-up data” instead of faking
trades. Zero-dependency Node 20+, MIT licensed, 16 unit tests.

**How CoinGecko API is used:**
Server-side calls to the CoinGecko Pro Onchain API with the
`x-cg-pro-api-key` header (key read from server env only, never sent to the
browser or logged): daily OHLCV
(`/onchain/networks/solana/tokens/{mint}/ohlcv/day?aggregate=1&limit=90`)
is the price history every backtest runs on, and the token endpoint
provides name/symbol for display. Data is attributed to CoinGecko in the UI.

**How Solana is used:**
Read-only integration: input is a Solana mint address validated as base58
decoding to exactly 32 bytes, and all data is Solana on-chain token market
data (`networks/solana`). No wallet connection, no signing, no transactions
— by design, since the product is paper trading / backtesting.

**Differentiation from our other entries:** Long Tail AI Agent (AI Agents)
is an agent-style due-diligence report; Pocket Price Receipt (Consumer
Apps) translates a USD amount into a plain-language receipt. Paper Tail Lab
is a third, distinct product for the Trading & Financial Markets track: a
strategy backtesting and risk-control lab with an original simulation
engine, equity curves, trade logs and a kill switch.

**Team X:** N/A — no X account provided

**Links (fill at submission time):**
- Live demo: _placeholder_
- GitHub repo: _placeholder_
- Demo video: _placeholder_
