import express, { Request, Response, NextFunction } from 'express';
import path from 'path';
import {
  ALL_INDIAN_STOCKS_UNIVERSE,
  NIFTY_100_STOCKS,
  NIFTY_MIDCAP_150_STOCKS,
  evaluateAnyStock,
  stockMatchesSelectedSectors,
} from './src/stockUniverse';
import { getMarketSessionInfo } from './src/utils/marketSession';
import {
  fetchLiveQuote,
  fetchLiveQuotesBatch,
  fetchLiveCandles,
  getLiveMarketStatus,
  setUpstoxToken,
  getUpstoxToken,
} from './src/services/liveMarketService';
import { CONFIG, PaperTradingSettings } from './server/config';
import { maskSecret, parseCookies, safeEqual, signToken, verifyToken } from './server/crypto';
import {
  getNextSuggestionId,
  getStorageLabel,
  getStore,
  INITIAL_RECORDS,
  saveStore,
  SuggestionRecord,
} from './server/store';
import { dispatchWhatsAppMessage, getWhatsAppStatus, recordAlert } from './server/alerts';
import {
  buildUpstoxLoginUrl,
  exchangeUpstoxAuthCode,
  getUpstoxAuthStatus,
  isUpstoxOAuthConfigured,
  loadActiveUpstoxToken,
  storeEncryptedUpstoxToken,
  verifyUpstoxOAuthState,
} from './server/upstoxAuth';

const app = express();
app.use(express.json());

// Hydrate encrypted Upstox token on startup
const initialToken = loadActiveUpstoxToken();
if (initialToken) {
  setUpstoxToken(initialToken);
}

// ============================================================================
// Authentication & Access Control (optional locally, enforced when APP_ADMIN_PASSWORD is set)
// ============================================================================
function isSessionAuthenticated(req: Request): boolean {
  if (!CONFIG.adminPassword) return true;
  const cookies = parseCookies(req.headers.cookie);
  const payload = verifyToken<{ role?: string }>(cookies[CONFIG.sessionCookieName]);
  return payload?.role === 'admin';
}

function isCronAuthorized(req: Request): boolean {
  if (CONFIG.cronSecret) {
    const headerSecret = String(req.headers['x-cron-secret'] || '');
    if (headerSecret && safeEqual(headerSecret, CONFIG.cronSecret)) {
      return true;
    }
  }
  return isSessionAuthenticated(req);
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (!CONFIG.adminPassword) {
    next();
    return;
  }
  if (isSessionAuthenticated(req)) {
    next();
    return;
  }
  res.status(401).json({ detail: 'Authentication required' });
}

function setSessionCookie(res: Response, token: string): void {
  const flags = [
    `${CONFIG.sessionCookieName}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${CONFIG.sessionTtlSeconds}`,
  ];
  if (CONFIG.isProd) {
    flags.push('Secure');
  }
  res.setHeader('Set-Cookie', flags.join('; '));
}

function clearSessionCookie(res: Response): void {
  res.setHeader('Set-Cookie', `${CONFIG.sessionCookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

// Public health check
app.get('/api/health', (_req, res) => {
  const store = getStore();
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    version: '2.1.0-phase0',
    storage_file: getStorageLabel(),
    records_count: store.suggestions.length,
    unread_alerts: store.alerts.filter((a) => !a.read).length,
    auth_enabled: Boolean(CONFIG.adminPassword),
    ai_configured: Boolean(CONFIG.geminiApiKey),
    upstox_oauth_configured: isUpstoxOAuthConfigured(),
    whatsapp: getWhatsAppStatus(),
  });
});

// Auth routes
app.get('/api/auth/status', (req, res) => {
  res.json({
    authEnabled: Boolean(CONFIG.adminPassword),
    authenticated: isSessionAuthenticated(req),
  });
});

app.post('/api/auth/login', (req, res) => {
  if (!CONFIG.adminPassword) {
    return res.json({ authenticated: true, authEnabled: false });
  }
  const password = String(req.body?.password || '');
  if (!password || !safeEqual(password, CONFIG.adminPassword)) {
    return res.status(401).json({ detail: 'Invalid password' });
  }
  const token = signToken({ role: 'admin' }, CONFIG.sessionTtlSeconds);
  setSessionCookie(res, token);
  return res.json({ authenticated: true, authEnabled: true });
});

app.post('/api/auth/logout', (_req, res) => {
  clearSessionCookie(res);
  res.json({ authenticated: false });
});

// Upstox OAuth callback (must remain accessible for redirect from Upstox)
app.get('/api/upstox/callback', async (req, res) => {
  const code = String(req.query.code || '');
  const state = String(req.query.state || '');

  if (!code || !verifyUpstoxOAuthState(state)) {
    return res.status(400).send('Invalid or expired Upstox OAuth state. Please retry login from the app.');
  }

  try {
    const exchanged = await exchangeUpstoxAuthCode(code);
    storeEncryptedUpstoxToken(exchanged.accessToken, {
      source: 'oauth',
      userId: exchanged.userId,
      userName: exchanged.userName,
    });
    setUpstoxToken(exchanged.accessToken);
    await recordAlert({
      severity: 'success',
      type: 'SYSTEM',
      title: 'Upstox Connected',
      message: `Daily OAuth token refreshed${exchanged.userName ? ` for ${exchanged.userName}` : ''}.`,
      sendWhatsApp: false,
    });
    return res.redirect('/?upstox=connected');
  } catch (err: any) {
    console.error('[Upstox OAuth] Callback error:', err);
    return res.status(500).send(`Upstox connection failed: ${err?.message || 'Unknown error'}`);
  }
});

// Cron / Scheduler job endpoint (authenticated via CRON_SECRET or session)
async function evaluatePortfolioRecords() {
  const store = getStore();
  if (store.suggestions.length === 0) {
    return {
      suggestions: [] as SuggestionRecord[],
      summary: {
        total_picks: 0,
        avg_return_pct: 0,
        win_ratio: 0,
        best_performer: 'N/A',
        best_return_pct: 0,
        worst_performer: 'N/A',
        worst_return_pct: 0,
        total_pnl_points: 0,
        avg_risk_reward_ratio: 0,
        positions_above_stop: 0,
        avg_stop_buffer_pct: 0,
        live_quotes_count: 0,
      },
    };
  }

  const uniqueTickers = Array.from(new Set(store.suggestions.map((r) => r.ticker.toUpperCase())));
  let liveQuotes: Record<string, any> = {};
  try {
    liveQuotes = await fetchLiveQuotesBatch(uniqueTickers);
  } catch {
    liveQuotes = {};
  }

  let liveQuotesCount = 0;

  const enriched: SuggestionRecord[] = store.suggestions.map((rec) => {
    const quote = liveQuotes[rec.ticker.toUpperCase()];
    const hasLive = Boolean(quote && quote.isLive && typeof quote.ltp === 'number' && quote.ltp > 0);
    if (hasLive) liveQuotesCount++;

    const currentPrice = hasLive
      ? Math.round(quote.ltp * 100) / 100
      : Math.round(rec.captured_close_price * 100) / 100;
    const currentReturnPct = rec.captured_close_price > 0
      ? Math.round(((currentPrice - rec.captured_close_price) / rec.captured_close_price) * 10000) / 100
      : 0;
    const pnlRupees = Math.round((currentPrice - rec.captured_close_price) * 100) / 100;
    const targetPrice = rec.entry_price * (1.0 + rec.expected_return_pct / 100);
    const stopLoss = rec.stop_loss ?? Math.round(rec.entry_price * 0.945 * 100) / 100;
    const riskPct = rec.risk_pct ?? Math.round(((rec.entry_price - stopLoss) / rec.entry_price) * 1000) / 10;
    const riskRewardRatio = rec.risk_reward_ratio ?? Math.round((rec.expected_return_pct / (Math.abs(riskPct) || 1)) * 10) / 10;
    const distanceToStopPct = currentPrice > 0
      ? Math.round(((currentPrice - stopLoss) / currentPrice) * 1000) / 10
      : 0;

    let stopStatus: 'SAFE' | 'WARNING' | 'BREACHED' = 'SAFE';
    let status = 'In Profit';

    if (currentPrice <= stopLoss) {
      status = 'Stop Loss Hit';
      stopStatus = 'BREACHED';
    } else if (distanceToStopPct <= 3.0) {
      status = 'Near Stop';
      stopStatus = 'WARNING';
    } else if (currentPrice >= targetPrice) {
      status = 'Target Achieved';
      stopStatus = 'SAFE';
    } else if (currentReturnPct > 0) {
      status = 'In Profit';
      stopStatus = 'SAFE';
    } else if (currentReturnPct === 0) {
      status = 'At Entry';
      stopStatus = 'SAFE';
    } else {
      status = 'Drawdown';
      stopStatus = 'SAFE';
    }

    return {
      ...rec,
      current_price: currentPrice,
      current_return_pct: currentReturnPct,
      pnl_rupees: pnlRupees,
      status,
      stop_loss: stopLoss,
      risk_pct: riskPct,
      risk_reward_ratio: riskRewardRatio,
      distance_to_stop_pct: distanceToStopPct,
      stop_status: stopStatus,
      is_live: hasLive,
      quote_source: hasLive ? quote.source : 'Captured Close',
    };
  });

  const total = enriched.length;
  const returns = enriched.map((r) => r.current_return_pct ?? 0);
  const avgReturn = returns.reduce((a, b) => a + b, 0) / total;
  const winners = returns.filter((r) => r > 0).length;
  const winRatio = (winners / total) * 100;

  let bestIdx = 0;
  let worstIdx = 0;
  for (let i = 1; i < returns.length; i++) {
    if (returns[i] > returns[bestIdx]) bestIdx = i;
    if (returns[i] < returns[worstIdx]) worstIdx = i;
  }

  const totalPnl = enriched.reduce((acc, curr) => acc + (curr.pnl_rupees ?? 0), 0);
  const safePositions = enriched.filter((r) => r.stop_status !== 'BREACHED').length;
  const avgRR = enriched.reduce((acc, curr) => acc + (curr.risk_reward_ratio ?? 0), 0) / total;
  const avgBuffer = enriched.reduce((acc, curr) => acc + (curr.distance_to_stop_pct ?? 0), 0) / total;

  return {
    suggestions: enriched,
    summary: {
      total_picks: total,
      avg_return_pct: Math.round(avgReturn * 100) / 100,
      win_ratio: Math.round(winRatio * 10) / 10,
      best_performer: enriched[bestIdx]?.ticker || 'N/A',
      best_return_pct: returns[bestIdx] || 0,
      worst_performer: enriched[worstIdx]?.ticker || 'N/A',
      worst_return_pct: returns[worstIdx] || 0,
      total_pnl_points: Math.round(totalPnl * 100) / 100,
      avg_risk_reward_ratio: Math.round(avgRR * 10) / 10,
      positions_above_stop: safePositions,
      avg_stop_buffer_pct: Math.round(avgBuffer * 10) / 10,
      live_quotes_count: liveQuotesCount,
    },
  };
}

app.post('/api/jobs/eod-check', async (req, res) => {
  if (!isCronAuthorized(req)) {
    return res.status(401).json({ detail: 'Invalid cron secret or session' });
  }

  const upstoxStatus = getUpstoxAuthStatus();
  if (upstoxStatus.expired || (!upstoxStatus.tokenConfigured && upstoxStatus.oauthConfigured)) {
    await recordAlert({
      severity: 'warning',
      type: 'TOKEN_EXPIRY',
      title: 'Upstox Token Needs Refresh',
      message: 'Tap Reconnect Upstox in the app before 09:15 IST to keep broker-direct feeds active.',
    });
  }

  const performance = await evaluatePortfolioRecords();
  const alertsTriggered: string[] = [];

  for (const pos of performance.suggestions) {
    if (!pos.is_live) continue;
    if (pos.stop_status === 'BREACHED') {
      const a = await recordAlert({
        severity: 'critical',
        type: 'STOP_LOSS',
        ticker: pos.ticker,
        title: `${pos.ticker}: Stop-Loss Breached`,
        message: `LTP ₹${pos.current_price} is at/below SL ₹${pos.stop_loss} (${pos.current_return_pct}%).`,
      });
      alertsTriggered.push(a.id);
    } else if (pos.stop_status === 'WARNING') {
      const a = await recordAlert({
        severity: 'warning',
        type: 'NEAR_STOP',
        ticker: pos.ticker,
        title: `${pos.ticker}: Near Stop-Loss`,
        message: `LTP ₹${pos.current_price} is only ${pos.distance_to_stop_pct}% above SL ₹${pos.stop_loss}.`,
      });
      alertsTriggered.push(a.id);
    } else if (pos.status === 'Target Achieved') {
      const a = await recordAlert({
        severity: 'success',
        type: 'TARGET_HIT',
        ticker: pos.ticker,
        title: `${pos.ticker}: Target Achieved`,
        message: `LTP ₹${pos.current_price} reached target (+${pos.current_return_pct}%). Review trailing exit.`,
      });
      alertsTriggered.push(a.id);
    }
  }

  // Record daily snapshot (one entry per IST date)
  const session = getMarketSessionInfo();
  const niftyQuote = await fetchLiveQuote('^NSEI').catch(() => null);
  const store = getStore();
  const existingSnapIdx = store.snapshots.findIndex((s) => s.date === session.latestTradingDate);
  const snapshot = {
    date: session.latestTradingDate,
    totalPicks: performance.summary.total_picks,
    avgReturnPct: performance.summary.avg_return_pct,
    winRatio: performance.summary.win_ratio,
    niftyPrice: niftyQuote?.isLive ? niftyQuote.ltp : undefined,
    capturedAt: new Date().toISOString(),
  };
  if (existingSnapIdx >= 0) {
    store.snapshots[existingSnapIdx] = snapshot;
  } else {
    store.snapshots.push(snapshot);
  }
  saveStore();

  res.json({
    ok: true,
    snapshot,
    alertsTriggeredCount: alertsTriggered.length,
    liveQuotesCount: performance.summary.live_quotes_count,
  });
});

// Protect all remaining /api/* routes when APP_ADMIN_PASSWORD is set
app.use('/api', (req, res, next) => {
  const openPaths = new Set(['/health', '/auth/status', '/auth/login', '/auth/logout', '/upstox/callback', '/jobs/eod-check']);
  if (openPaths.has(req.path)) {
    next();
    return;
  }
  requireAuth(req, res, next);
});

// ============================================================================
// Paper-Trading Settings & Position Sizing Profile (₹1,00,000 / 2% / Aggressive)
// ============================================================================
app.get('/api/settings', (_req, res) => {
  const store = getStore();
  res.json({
    settings: store.settings,
    whatsapp: getWhatsAppStatus(),
    upstox: getUpstoxAuthStatus(),
    aiConfigured: Boolean(CONFIG.geminiApiKey),
  });
});

app.put('/api/settings', (req, res) => {
  const store = getStore();
  const body = req.body || {};
  const next: PaperTradingSettings = { ...store.settings };

  if (Number.isFinite(Number(body.startingCapital)) && Number(body.startingCapital) >= 1000) {
    next.startingCapital = Math.round(Number(body.startingCapital));
  }
  if (Number.isFinite(Number(body.maxRiskPerTradePct))) {
    const risk = Number(body.maxRiskPerTradePct);
    if (risk >= 0.25 && risk <= 10) next.maxRiskPerTradePct = Math.round(risk * 100) / 100;
  }
  if (body.style === 'BALANCED' || body.style === 'AGGRESSIVE') {
    next.style = body.style;
    next.maxSectorExposurePct = body.style === 'AGGRESSIVE' ? 35 : 25;
  }
  if (Number.isFinite(Number(body.maxSectorExposurePct))) {
    const cap = Number(body.maxSectorExposurePct);
    if (cap >= 10 && cap <= 100) next.maxSectorExposurePct = cap;
  }
  if (typeof body.whatsappAlertsEnabled === 'boolean') {
    next.whatsappAlertsEnabled = body.whatsappAlertsEnabled;
  }

  store.settings = next;
  saveStore();
  res.json({ settings: store.settings, whatsapp: getWhatsAppStatus() });
});

// ============================================================================
// In-App & Optional WhatsApp Alerts
// ============================================================================
app.get('/api/alerts', (_req, res) => {
  const store = getStore();
  res.json({
    alerts: store.alerts,
    unreadCount: store.alerts.filter((a) => !a.read).length,
    whatsapp: getWhatsAppStatus(),
  });
});

app.post('/api/alerts/:id/read', (req, res) => {
  const store = getStore();
  const found = store.alerts.find((a) => a.id === req.params.id);
  if (!found) return res.status(404).json({ detail: 'Alert not found' });
  found.read = true;
  saveStore();
  res.json(found);
});

app.post('/api/alerts/read-all', (_req, res) => {
  const store = getStore();
  store.alerts.forEach((a) => { a.read = true; });
  saveStore();
  res.json({ unreadCount: 0 });
});

app.post('/api/alerts/test-whatsapp', async (_req, res) => {
  const status = getWhatsAppStatus();
  if (!status.configured) {
    return res.status(400).json({
      detail: 'WhatsApp provider is not configured in server env vars (WHATSAPP_PROVIDER, WHATSAPP_PHONE, WHATSAPP_API_TOKEN).',
      whatsapp: status,
    });
  }
  const result = await dispatchWhatsAppMessage('[NSE Alpha Quant] Test alert connected successfully.');
  res.json({ result, whatsapp: status });
});

// ============================================================================
// Upstox OAuth & Token Routes
// ============================================================================
app.get('/api/upstox/status', (_req, res) => {
  res.json(getUpstoxAuthStatus());
});

app.get('/api/upstox/login', (_req, res) => {
  if (!isUpstoxOAuthConfigured()) {
    return res.status(400).json({
      detail: 'Set UPSTOX_API_KEY, UPSTOX_API_SECRET, and UPSTOX_REDIRECT_URI in server environment first.',
    });
  }
  const url = buildUpstoxLoginUrl();
  res.json({ url });
});

app.post('/api/upstox/token', (req, res) => {
  const token = String(req.body?.token || '').trim();
  const meta = storeEncryptedUpstoxToken(token, { source: 'manual' });
  setUpstoxToken(token);
  res.json({
    success: true,
    message: token ? 'Upstox Access Token encrypted & saved' : 'Upstox Token cleared',
    ...getUpstoxAuthStatus(),
    meta,
  });
});

// Backwards-compatible Upstox config endpoints
app.post('/api/market/upstox-config', (req, res) => {
  const token = String(req.body?.token || '').trim();
  storeEncryptedUpstoxToken(token, { source: 'manual' });
  setUpstoxToken(token);
  res.json({
    success: true,
    message: token ? 'Upstox Access Token updated & encrypted successfully' : 'Upstox Token cleared',
    configured: Boolean(token),
  });
});

app.get('/api/market/upstox-config', (_req, res) => {
  const token = getUpstoxToken();
  res.json({
    configured: Boolean(token && token.length > 5),
    maskedToken: token ? maskSecret(token) : '',
    ...getUpstoxAuthStatus(),
  });
});

// ============================================================================
// Suggestions CRUD & Portfolio Performance
// ============================================================================
app.get('/api/suggestions', (req, res) => {
  const store = getStore();
  const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;
  if (limit && limit > 0) {
    res.json(store.suggestions.slice(0, limit));
  } else {
    res.json(store.suggestions);
  }
});

app.get('/api/suggestions/:id', (req, res) => {
  const store = getStore();
  const id = parseInt(req.params.id, 10);
  const found = store.suggestions.find((s) => s.id === id);
  if (!found) {
    return res.status(404).json({ detail: `Suggestion ${id} not found` });
  }
  res.json(found);
});

app.post('/api/suggestions', (req, res) => {
  const store = getStore();
  const body = req.body || {};
  const ticker = String(body.ticker || '').trim().toUpperCase();
  const entryPrice = Number(body.entry_price);

  if (!ticker || !Number.isFinite(entryPrice) || entryPrice <= 0) {
    return res.status(400).json({ detail: 'Valid ticker and positive entry_price are required' });
  }

  const runDate = body.run_date || new Date().toISOString().split('T')[0];
  const existing = store.suggestions.find((s) => s.ticker.toUpperCase() === ticker && s.run_date === runDate);
  if (existing) {
    return res.status(200).json(existing);
  }

  const expectedReturnPct = Number(body.expected_return_pct ?? 15.0);
  const stopLoss = body.stop_loss ? Number(body.stop_loss) : Math.round(entryPrice * 0.945 * 100) / 100;
  const riskPct = Math.round(((entryPrice - stopLoss) / entryPrice) * 1000) / 10;
  const riskRewardRatio = Math.round((expectedReturnPct / (Math.abs(riskPct) || 1)) * 10) / 10;
  const horizon = body.horizon === 'SHORT' || body.horizon === 'MID' || body.horizon === 'LONG' ? body.horizon : 'MID';

  const newRecord: SuggestionRecord = {
    id: getNextSuggestionId(),
    run_date: runDate,
    ticker,
    market_cap_category: body.market_cap_category || 'Large-Cap (Nifty 100)',
    horizon,
    entry_price: entryPrice,
    expected_return_pct: expectedReturnPct,
    backtest_win_rate: Number(body.backtest_win_rate || 65.0),
    technical_justification: body.technical_justification || 'Multi-factor quantitative signal confirmed',
    captured_close_price: Number(body.captured_close_price || entryPrice),
    stop_loss: stopLoss,
    risk_pct: riskPct,
    risk_reward_ratio: riskRewardRatio,
  };
  store.suggestions.unshift(newRecord);
  saveStore();
  res.status(201).json(newRecord);
});

app.delete('/api/suggestions', (_req, res) => {
  const store = getStore();
  store.suggestions = [];
  saveStore();
  res.status(204).send();
});

app.delete('/api/suggestions/:id', (req, res) => {
  const store = getStore();
  const id = parseInt(req.params.id, 10);
  const index = store.suggestions.findIndex((s) => s.id === id);
  if (index === -1) {
    return res.status(404).json({ detail: `Suggestion ${id} not found` });
  }
  store.suggestions.splice(index, 1);
  saveStore();
  res.status(204).send();
});

app.get('/api/suggestions/ticker/:ticker', (req, res) => {
  const store = getStore();
  const ticker = req.params.ticker.toUpperCase();
  res.json(store.suggestions.filter((s) => s.ticker.toUpperCase() === ticker));
});

app.get('/api/portfolio/performance', async (_req, res) => {
  const performance = await evaluatePortfolioRecords();
  res.json(performance);
});

// ============================================================================
// Live Market Data API Endpoints
// ============================================================================
app.get('/api/market/status', async (_req, res) => {
  try {
    const status = await getLiveMarketStatus();
    res.json(status);
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to get live market status' });
  }
});

app.get('/api/market/quote/:ticker', async (req, res) => {
  try {
    const ticker = req.params.ticker.toUpperCase();
    const quote = await fetchLiveQuote(ticker);
    res.json(quote);
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to fetch live quote' });
  }
});

app.post('/api/market/quotes', async (req, res) => {
  try {
    const tickers = Array.isArray(req.body?.tickers) ? req.body.tickers : [];
    if (tickers.length === 0) {
      return res.json({ quotes: {} });
    }
    const quotes = await fetchLiveQuotesBatch(tickers.slice(0, 50));
    res.json({ quotes });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to fetch batch quotes' });
  }
});

app.get('/api/market/candles/:ticker', async (req, res) => {
  try {
    const ticker = req.params.ticker.toUpperCase();
    const range = (req.query.range as string) || '6mo';
    const interval = (req.query.interval as string) || '1d';
    const candles = await fetchLiveCandles(ticker, range, interval);
    res.json({
      ticker,
      range,
      interval,
      candles_count: candles.length,
      candles,
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to fetch live candles' });
  }
});

app.get('/api/market/session', (_req, res) => {
  res.json(getMarketSessionInfo());
});

// ============================================================================
// Stock Scanning Endpoints
// ============================================================================
app.post('/api/scan', async (req, res) => {
  const { universe = 'ALL', sectors = [], min_conviction = 65, use_live_market = true } = req.body || {};
  const sessionInfo = getMarketSessionInfo();

  let pool = ALL_INDIAN_STOCKS_UNIVERSE;
  if (universe === 'LARGE') {
    pool = NIFTY_100_STOCKS;
  } else if (universe === 'MID') {
    pool = NIFTY_MIDCAP_150_STOCKS;
  }

  if (Array.isArray(sectors) && sectors.length > 0) {
    pool = pool.filter((stock) => stockMatchesSelectedSectors(stock, sectors));
  }

  const approved: any[] = [];
  const rejected: any[] = [];

  pool.forEach((stock) => {
    const evalRes = evaluateAnyStock(stock.ticker, stock, sessionInfo.latestTradingDate);
    if (evalRes.passesFilter && evalRes.signal.convictionScore >= Number(min_conviction)) {
      approved.push({
        signal: {
          id: evalRes.signal.id,
          ticker: evalRes.signal.ticker,
          company_name: evalRes.signal.companyName,
          market_cap_category: evalRes.signal.marketCapCategory,
          close_price: evalRes.signal.closePrice,
          comfortable_entry_price: evalRes.signal.comfortableEntryPrice,
          expected_return_pct: evalRes.signal.expectedReturnPct,
          target_price: evalRes.signal.targetPrice,
          stop_loss: evalRes.signal.stopLoss,
          risk_pct: evalRes.signal.riskPct,
          risk_reward_ratio: evalRes.signal.riskRewardRatio,
          conviction_score: evalRes.signal.convictionScore,
          technical_justification: evalRes.signal.technicalJustification,
          rsi_14: evalRes.signal.rsi14,
          macd_val: evalRes.signal.macdVal,
          macd_signal: evalRes.signal.macdSignal,
          macd_hist: evalRes.signal.macdHist,
          ema_50: evalRes.signal.ema50,
          ema_200: evalRes.signal.ema200,
          supertrend_direction: evalRes.signal.supertrendDirection,
          adx_14: evalRes.signal.adx14,
          atr_14: evalRes.signal.atr14,
          bollinger_pct_b: evalRes.signal.bollingerPctB,
          is_hybrid_breakout: evalRes.signal.isHybridBreakout,
          history: evalRes.signal.history,
        },
        backtest: {
          win_rate: evalRes.signal.backtestWinRate,
          max_drawdown: evalRes.signal.backtestMdd,
          passes_filter: evalRes.passesFilter,
          rejection_reason: evalRes.rejectionReason,
        },
      });
    } else {
      rejected.push({
        ticker: evalRes.signal.ticker,
        category: evalRes.signal.marketCapCategory,
        conviction_score: evalRes.signal.convictionScore,
        backtest_win_rate: evalRes.signal.backtestWinRate,
        backtest_mdd: evalRes.signal.backtestMdd,
        reason: evalRes.rejectionReason || 'Conviction below threshold or failed filter criteria',
      });
    }
  });

  approved.sort((a, b) => b.signal.conviction_score - a.signal.conviction_score || b.backtest.win_rate - a.backtest.win_rate);

  if (use_live_market && approved.length > 0) {
    try {
      const topBatch = approved.slice(0, 20);
      const liveQuotes = await fetchLiveQuotesBatch(topBatch.map((item) => item.signal.ticker));
      topBatch.forEach((item) => {
        const quote = liveQuotes[item.signal.ticker];
        if (quote && quote.isLive && quote.ltp > 0) {
          const entry = Math.round((quote.ltp - 0.4 * item.signal.atr_14) * 100) / 100;
          const stopLoss = Math.round(Math.max(entry * 0.935, entry - 1.8 * item.signal.atr_14) * 100) / 100;
          const riskPct = entry > 0 ? Math.round(((entry - stopLoss) / entry) * 1000) / 10 : item.signal.risk_pct;
          const rr = Math.round((item.signal.expected_return_pct / (Math.abs(riskPct) || 1)) * 10) / 10;

          item.signal.close_price = quote.ltp;
          item.signal.comfortable_entry_price = entry;
          item.signal.target_price = Math.round(entry * (1 + item.signal.expected_return_pct / 100) * 100) / 100;
          item.signal.stop_loss = stopLoss;
          item.signal.risk_pct = riskPct;
          item.signal.risk_reward_ratio = rr;
          item.signal.is_live = true;
          item.signal.live_source = quote.source;
          item.signal.day_change_pct = quote.dayChangePct;
        }
      });
    } catch {
      // Fallback to baseline values
    }
  }

  res.json({
    approved: approved.slice(0, 25),
    rejected: rejected.slice(0, 15),
    errors: [],
    total_scanned: pool.length,
    session: sessionInfo,
    timestamp: Date.now(),
  });
});

app.post('/api/scan/single/:ticker', async (req, res) => {
  const ticker = req.params.ticker.toUpperCase();
  const sessionInfo = getMarketSessionInfo();
  const evalRes = evaluateAnyStock(ticker, undefined, sessionInfo.latestTradingDate);

  try {
    const liveQuote = await fetchLiveQuote(ticker);
    if (liveQuote && liveQuote.isLive && liveQuote.ltp > 0) {
      const entry = Math.round((liveQuote.ltp - 0.4 * evalRes.signal.atr14) * 100) / 100;
      const stopLoss = Math.round(Math.max(entry * 0.935, entry - 1.8 * evalRes.signal.atr14) * 100) / 100;
      const riskPct = entry > 0 ? Math.round(((entry - stopLoss) / entry) * 1000) / 10 : evalRes.signal.riskPct;
      const rr = Math.round((evalRes.signal.expectedReturnPct / (Math.abs(riskPct || 0) || 1)) * 10) / 10;

      evalRes.signal.closePrice = liveQuote.ltp;
      evalRes.signal.comfortableEntryPrice = entry;
      evalRes.signal.targetPrice = Math.round(entry * (1 + evalRes.signal.expectedReturnPct / 100) * 100) / 100;
      evalRes.signal.stopLoss = stopLoss;
      evalRes.signal.riskPct = riskPct;
      evalRes.signal.riskRewardRatio = rr;
    }
  } catch {
    // Keep evalRes
  }

  res.json({
    ticker,
    approved: evalRes.passesFilter,
    signal: {
      id: evalRes.signal.id,
      ticker: evalRes.signal.ticker,
      company_name: evalRes.signal.companyName,
      market_cap_category: evalRes.signal.marketCapCategory,
      close_price: evalRes.signal.closePrice,
      comfortable_entry_price: evalRes.signal.comfortableEntryPrice,
      expected_return_pct: evalRes.signal.expectedReturnPct,
      target_price: evalRes.signal.targetPrice,
      stop_loss: evalRes.signal.stopLoss,
      risk_pct: evalRes.signal.riskPct,
      risk_reward_ratio: evalRes.signal.riskRewardRatio,
      conviction_score: evalRes.signal.convictionScore,
      technical_justification: evalRes.signal.technicalJustification,
      rsi_14: evalRes.signal.rsi14,
      macd_val: evalRes.signal.macdVal,
      macd_signal: evalRes.signal.macdSignal,
      macd_hist: evalRes.signal.macdHist,
      ema_50: evalRes.signal.ema50,
      ema_200: evalRes.signal.ema200,
      supertrend_direction: evalRes.signal.supertrendDirection,
      adx_14: evalRes.signal.adx14,
      atr_14: evalRes.signal.atr14,
      bollinger_pct_b: evalRes.signal.bollingerPctB,
      is_hybrid_breakout: evalRes.signal.isHybridBreakout,
      history: evalRes.signal.history,
    },
    backtest: {
      win_rate: evalRes.signal.backtestWinRate,
      max_drawdown: evalRes.signal.backtestMdd,
      passes_filter: evalRes.passesFilter,
      rejection_reason: evalRes.rejectionReason,
    },
    session: sessionInfo,
  });
});

function buildBaselineFromCandles(
  name: string,
  ticker: string,
  quote: any,
  candles: any[],
  defaults: { price: number; dayChangePct: number; return1mPct: number; return3mPct: number; ema50Factor: number; ema200Factor: number }
) {
  const hasQuote = Boolean(quote && quote.isLive && typeof quote.ltp === 'number' && quote.ltp > 0);
  const currentPrice = hasQuote ? quote.ltp : defaults.price;
  const dayChangePct = hasQuote && typeof quote.dayChangePct === 'number' ? quote.dayChangePct : defaults.dayChangePct;

  let return1mPct = defaults.return1mPct;
  let return3mPct = defaults.return3mPct;
  let ema50 = Math.round(currentPrice * defaults.ema50Factor * 100) / 100;
  let ema200 = Math.round(currentPrice * defaults.ema200Factor * 100) / 100;

  if (candles.length > 21) {
    const latest = candles[candles.length - 1];
    const prev1m = candles[Math.max(0, candles.length - 22)];
    const prev3m = candles[Math.max(0, candles.length - 64)];
    if (prev1m?.close > 0) {
      return1mPct = Math.round(((latest.close - prev1m.close) / prev1m.close) * 10000) / 100;
    }
    if (prev3m?.close > 0) {
      return3mPct = Math.round(((latest.close - prev3m.close) / prev3m.close) * 10000) / 100;
    }
    if (typeof latest.ema50 === 'number') ema50 = latest.ema50;
    if (typeof latest.ema200 === 'number') ema200 = latest.ema200;
  }

  const isBullish = currentPrice >= ema200;
  const regime = isBullish
    ? (currentPrice >= ema50 ? 'Strong Bullish Expansion' : 'Bullish Consolidation')
    : 'Cautious / Below 200 EMA';

  return {
    name,
    ticker,
    current_price: currentPrice,
    day_change_pct: dayChangePct,
    return_1m_pct: return1mPct,
    return_3m_pct: return3mPct,
    ema_50: ema50,
    ema_200: ema200,
    regime,
    is_bullish: isBullish,
    is_live: hasQuote,
    source: hasQuote ? quote.source : 'Fallback Baseline',
  };
}

app.get('/api/market/baselines', async (_req, res) => {
  try {
    const [niftyQuote, bankQuote, niftyCandles, bankCandles] = await Promise.all([
      fetchLiveQuote('^NSEI'),
      fetchLiveQuote('^NSEBANK'),
      fetchLiveCandles('^NSEI', '1y', '1d'),
      fetchLiveCandles('^NSEBANK', '1y', '1d'),
    ]);

    res.json({
      NIFTY_50: buildBaselineFromCandles('NIFTY 50 (Large-Cap Benchmark)', '^NSEI', niftyQuote, niftyCandles, {
        price: 24852.40,
        dayChangePct: 0.48,
        return1mPct: 2.35,
        return3mPct: 6.80,
        ema50Factor: 0.98,
        ema200Factor: 0.94,
      }),
      NIFTY_BANK: buildBaselineFromCandles('NIFTY BANK (Sector Benchmark)', '^NSEBANK', bankQuote, bankCandles, {
        price: 51240.50,
        dayChangePct: 0.62,
        return1mPct: 3.12,
        return3mPct: 7.80,
        ema50Factor: 0.97,
        ema200Factor: 0.93,
      }),
    });
  } catch {
    res.json({
      NIFTY_50: {
        name: 'NIFTY 50 (Large-Cap Benchmark)',
        ticker: '^NSEI',
        current_price: 24852.40,
        day_change_pct: 0.48,
        return_1m_pct: 2.35,
        return_3m_pct: 6.80,
        ema_50: 24320.10,
        ema_200: 23150.80,
        regime: 'Strong Bullish Expansion',
        is_bullish: true,
        is_live: false,
        source: 'Fallback Baseline',
      },
      NIFTY_BANK: {
        name: 'NIFTY BANK (Sector Benchmark)',
        ticker: '^NSEBANK',
        current_price: 51240.50,
        day_change_pct: 0.62,
        return_1m_pct: 3.12,
        return_3m_pct: 7.80,
        ema_50: 49850.20,
        ema_200: 47650.00,
        regime: 'Bullish Trend Alignment',
        is_bullish: true,
        is_live: false,
        source: 'Fallback Baseline',
      },
    });
  }
});

app.post('/api/database/seed', (_req, res) => {
  const store = getStore();
  store.suggestions = [...INITIAL_RECORDS];
  saveStore();
  res.json({
    message: `Seeded ${store.suggestions.length} sample records`,
    count: store.suggestions.length,
    suggestions: store.suggestions,
  });
});

async function startServer() {
  if (!CONFIG.isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(CONFIG.port, '0.0.0.0', () => {
    console.log(
      `Server running on http://0.0.0.0:${CONFIG.port} (auth=${CONFIG.adminPassword ? 'ON' : 'OFF'}, store=${getStorageLabel()})`
    );
  });
}

startServer();
