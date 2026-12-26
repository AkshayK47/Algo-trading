# NSE Alpha Quant — Indian Stock Market Advisory & Portfolio Tracker

Algorithmic equity screening terminal, strategy charting workspace, and live portfolio tracker for NSE Large-Cap (Nifty 100) and Mid-Cap (Nifty Midcap 150) stocks.

> **Architecture note:** In commit `54a0e78`, the original Python/Streamlit + FastAPI backend was replaced by a single **Node.js + Express + React 19 + Vite 6 + TypeScript** application (`server.ts` + `src/`). The legacy Windows Python package is still bundled as downloadable source strings inside the **Python Codebase (Windows)** tab (`src/pythonCodeStore.ts`), not executed by the server.

## Quick Start

### Prerequisites
- Node.js 20+ (or [Bun](https://bun.sh) 1.2+)
- Git

### Install

```bash
git clone https://github.com/AkshayK47/Algo-trading.git
cd Algo-trading

# Install dependencies (choose npm or bun)
npm install
# or: bun install
```

### Configure Environment

Copy `.env.example` to `.env` if you want to customize the port, storage path, or Upstox API token:

```bash
cp .env.example .env
```

```env
PORT=3000
NODE_ENV=development
DATA_FILE=./data/suggestions.json
UPSTOX_ACCESS_TOKEN=
VITE_API_URL=/api
```

- `UPSTOX_ACCESS_TOKEN` is optional. When omitted (or if Upstox returns an error), the server falls back to Yahoo Finance v8 (`*.NS`, `^NSEI`, `^NSEBANK`) with 30s quote caching and 5m candle caching, and falls back to static universe baseline prices when offline.
- You can also configure or clear the Upstox token at runtime from the **Sidebar** (*Sync Token to Server*) or the **Live Market API** modal.

### Run Locally

```bash
# Development (Express API + Vite middleware on http://localhost:3000)
npm run dev

# Type check
npm run lint

# Production build (builds Vite client + bundles server to dist/server.cjs)
npm run build

# Start production server
NODE_ENV=production npm start
```

## Project Structure

```text
Algo-trading/
├── server.ts                          # Express API server + Vite dev / dist prod static host
├── .env.example                       # Supported environment variables
├── data/                              # Runtime JSON persistence (gitignored)
│   └── suggestions.json
├── src/
│   ├── App.tsx                        # Main terminal shell, sequential init, backend CRUD wiring
│   ├── types.ts                       # Shared TypeScript interfaces
│   ├── stockUniverse.ts               # Nifty 100 + Midcap 150 universe & deterministic evaluator
│   ├── mockData.ts                    # Offline fallback baselines & sample records
│   ├── strategyData.ts                # Strategy definitions
│   ├── pythonCodeStore.ts             # Legacy Python template strings for ZIP export
│   ├── components/
│   │   ├── MarketAnalyticsTab.tsx     # Benchmarks, scanner, quick lookup, rejected signals
│   │   ├── PortfolioTrackerTab.tsx    # Tracked picks, live P&L, stop-loss health
│   │   ├── HistoricalChartsTab.tsx    # Historical performance charts
│   │   ├── TradingViewStrategyChart.tsx
│   │   ├── TradingGraphModal.tsx
│   │   ├── TradeSetupModal.tsx
│   │   ├── UniverseExplorerModal.tsx
│   │   ├── LiveMarketModal.tsx        # Feed diagnostics, live quote lookup, Upstox token modal
│   │   ├── PythonCodebaseTab.tsx      # Downloadable legacy Python package (ZIP)
│   │   ├── SectorMultiSelect.tsx
│   │   └── Sidebar.tsx                # Store status, Upstox sync, scan filters
│   ├── services/
│   │   ├── api.ts                     # REST client for backend API
│   │   ├── liveMarketService.ts       # Upstox v2 / Yahoo Finance feed, caching & indicators
│   │   └── marketApi.ts               # Frontend client for /api/market/* endpoints
│   └── utils/
│       └── marketSession.ts           # IST weekday/hours session anchor resolver
├── package.json
├── tsconfig.json
└── vite.config.ts
```

## Features

- **Quantitative Screener**: Filters Nifty 100 / Nifty Midcap 150 by universe, sector, and minimum conviction score with sanity checks (`Win Rate ≥ 55%`, `MDD ≤ 15%`).
- **Live Market Quotes & Charting**: Real-time quote lookup and historical candles (EMA 50/200, RSI 14, ATR 14, Supertrend, MACD) via Upstox v2 or Yahoo Finance, rendered with `lightweight-charts`.
- **Live Market Baselines**: Nifty 50 (`^NSEI`) and Nifty Bank (`^NSEBANK`) daily price, 1M/3M return, and EMA 50/200 computed from live candles when reachable.
- **Persistent Portfolio Store**: Picks are persisted server-side to `DATA_FILE` (`./data/suggestions.json` by default) and refreshed against live quotes via `GET /api/portfolio/performance` (falling back to captured close prices when offline — no random drift).
- **CSV Export & Legacy Python ZIP**: Export screened signals to CSV or download the archived Python package from the UI.

## API Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/health` | GET | Server status, storage label, auth/AI/OAuth/WhatsApp status |
| `/api/auth/status` | GET | Auth enabled flag & current session state |
| `/api/auth/login` | POST | Sign in with `APP_ADMIN_PASSWORD` (sets signed `HttpOnly` cookie) |
| `/api/auth/logout` | POST | Clear session cookie |
| `/api/upstox/status` | GET | Upstox OAuth & encrypted token expiry status |
| `/api/upstox/login` | GET | Generate CSRF-protected Upstox v2 OAuth login URL |
| `/api/upstox/callback` | GET | Exchange Upstox auth code and persist encrypted daily token |
| `/api/upstox/token` | POST | Save or clear manual daily Upstox token (AES-256-GCM encrypted) |
| `/api/settings` | GET / PUT | Paper-trading profile (default `₹1,00,000`, `2%` risk, `AGGRESSIVE`) |
| `/api/alerts` | GET | List in-app alerts + unread count + WhatsApp status |
| `/api/alerts/:id/read` | POST | Mark single alert read |
| `/api/alerts/read-all` | POST | Mark all alerts read |
| `/api/alerts/test-whatsapp` | POST | Send test WhatsApp alert (when provider env vars are configured) |
| `/api/jobs/eod-check` | POST | Scheduled stop/target/token check + daily snapshot (`x-cron-secret` or session) |
| `/api/suggestions` | GET / POST / DELETE | List, persist (deduplicated), or clear saved suggestions |
| `/api/suggestions/:id` | GET / DELETE | Fetch or delete a single suggestion (`204 No Content`) |
| `/api/suggestions/ticker/:ticker` | GET | List suggestions matching a ticker |
| `/api/portfolio/performance` | GET | Recompute P&L, target status, and stop-loss health using live quotes |
| `/api/scan` | POST | Scan universe with filters and enrich top approved setups with live LTP, entry, target, stop-loss, risk %, and R:R |
| `/api/scan/single/:ticker` | POST | Evaluate a single ticker with live LTP enrichment |
| `/api/market/session` | GET | IST market session state and latest trading date anchor |
| `/api/market/baselines` | GET | Live Nifty 50 and Nifty Bank benchmark metrics |
| `/api/market/status` | GET | Live feed connectivity, active provider, latency, cache count |
| `/api/market/quote/:ticker` | GET | Live quote for a single ticker (supports `MM`/`REC`/`ZOMATO` aliases) |
| `/api/market/quotes` | POST | Batch live quotes (up to 50 tickers) |
| `/api/market/candles/:ticker` | GET | Historical OHLCV candles + technical indicators (`?range=6mo&interval=1d`) |
| `/api/market/upstox-config` | GET / POST | Backwards-compatible masked status / encrypted token update |
| `/api/database/seed` | POST | Reset store to the 5 sample picks |

## Known Limitations (Pre-Phase 1–3)

- **Hybrid signal engine**: Bulk/quick scan scores and backtest metrics (`conviction_score`, `backtest_win_rate`, `backtest_mdd`) are currently computed by `evaluateAnyStock()` in `src/stockUniverse.ts` and enriched with live LTP — Phase 1 replaces this with real 3Y historical candle strategies across Short (1–3M), Mid (6–12M), and Long (1–3Y) horizons.
- **AI news sentiment**: `GEMINI_API_KEY` env wiring is ready; live RSS/filing ingestion + structured Gemini sentiment analysis lands in Phase 2.
- **Database driver**: `docker-compose.yml` provisions PostgreSQL 16 and `server/store.ts` persists atomically to `data/store.json`; SQL table migration adapter will follow in Phase 1/3 alongside the immutable ledger.
- **Market holiday calendar**: `src/utils/marketSession.ts` checks IST weekends and trading hours (`09:15–15:30 IST`), not NSE public holidays.
- **WhatsApp alerts**: In-app alerts work out of the box with zero setup. WhatsApp supports either **Meta WhatsApp Cloud API** (official free tier, 1,000 service conversations/month) or **CallMeBot** (unofficial personal webhook).

## Free & Open-Source Hosting

Because `server.ts` serves both the Express API and built React frontend from one Node 22 process on `process.env.PORT`, host it with:

1. **Docker Compose (Self-hosted / Oracle Cloud Always Free VM + Caddy HTTPS)** — Fully open-source (`node:22-alpine` + `postgres:16-alpine`), always-on:
   ```bash
   cp .env.example .env   # fill APP_ADMIN_PASSWORD, SESSION_SECRET, ENCRYPTION_KEY, CRON_SECRET, Upstox & Gemini keys
   docker compose up -d --build
   ```
2. **Render (Free Web Service) + Neon/Supabase Postgres (Free Tier)** — Build: `npm install && npm run build`, Start: `NODE_ENV=production npm start`. Note that free Render disks are ephemeral unless backed by a DB/disk.
3. **Scheduled Checks (Free)** — `.github/workflows/daily-check.yml` triggers `POST /api/jobs/eod-check` at `09:05 IST` and `15:45 IST` Mon–Fri once `APP_PUBLIC_URL` and `CRON_SECRET` are added to GitHub repo secrets.

> **Security checklist before going public:** Set `APP_ADMIN_PASSWORD`, `SESSION_SECRET`, `ENCRYPTION_KEY`, and `CRON_SECRET`. Upstox tokens saved through the UI/OAuth flow are encrypted at rest with AES-256-GCM.

## Scripts

```bash
npm run dev      # Start Express + Vite dev server
npm run lint     # TypeScript check (tsc --noEmit)
npm run build    # Production build (Vite + esbuild server bundle)
npm start        # Run bundled production server (dist/server.cjs)
npm run clean    # Remove dist/
```

---

**Disclaimer**: For educational and research purposes only. Not SEBI-registered investment advice.
