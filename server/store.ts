import fs from 'fs';
import path from 'path';
import { CONFIG, DEFAULT_PAPER_SETTINGS, PaperTradingSettings } from './config';

export type HorizonType = 'SHORT' | 'MID' | 'LONG';
export type AlertSeverity = 'info' | 'success' | 'warning' | 'critical';
export type AlertType = 'STOP_LOSS' | 'TARGET_HIT' | 'NEAR_STOP' | 'TOKEN_EXPIRY' | 'SYSTEM';

export interface SuggestionRecord {
  id: number;
  run_date: string;
  ticker: string;
  market_cap_category: string;
  horizon?: HorizonType;
  entry_price: number;
  expected_return_pct: number;
  backtest_win_rate: number;
  technical_justification: string;
  captured_close_price: number;
  current_price?: number;
  current_return_pct?: number;
  pnl_rupees?: number;
  status?: string;
  stop_loss?: number;
  risk_pct?: number;
  risk_reward_ratio?: number;
  distance_to_stop_pct?: number;
  stop_status?: 'SAFE' | 'WARNING' | 'BREACHED';
  is_live?: boolean;
  quote_source?: string;
}

export interface AlertRecord {
  id: string;
  createdAt: string;
  severity: AlertSeverity;
  type: AlertType;
  ticker?: string;
  title: string;
  message: string;
  read: boolean;
  whatsappStatus?: 'skipped' | 'sent' | 'failed';
}

export interface UpstoxTokenMeta {
  source: 'oauth' | 'manual' | 'env';
  updatedAt: string;
  expiresAt: string;
  userId?: string;
  userName?: string;
}

export interface DailySnapshot {
  date: string;
  totalPicks: number;
  avgReturnPct: number;
  winRatio: number;
  niftyPrice?: number;
  capturedAt: string;
}

export interface StoreSchema {
  version: number;
  suggestions: SuggestionRecord[];
  alerts: AlertRecord[];
  snapshots: DailySnapshot[];
  settings: PaperTradingSettings;
  encryptedUpstoxToken?: string;
  upstoxTokenMeta?: UpstoxTokenMeta;
}

export const INITIAL_RECORDS: SuggestionRecord[] = [
  {
    id: 1,
    run_date: '2024-05-15',
    ticker: 'RELIANCE',
    market_cap_category: 'Large-Cap (Nifty 100)',
    horizon: 'MID',
    entry_price: 2840.50,
    expected_return_pct: 18.5,
    backtest_win_rate: 68.4,
    technical_justification: '50/200 EMA Golden Cross with Supertrend Bullish confirmation and Volume surge',
    captured_close_price: 2855.00,
    stop_loss: 2685.00,
    risk_pct: 5.5,
    risk_reward_ratio: 3.4,
  },
  {
    id: 2,
    run_date: '2024-06-03',
    ticker: 'POLYCAB',
    market_cap_category: 'Mid-Cap (Nifty Midcap 150)',
    horizon: 'SHORT',
    entry_price: 6420.00,
    expected_return_pct: 24.0,
    backtest_win_rate: 72.0,
    technical_justification: 'Symmetrical Triangle Breakout with Volume Expansion (+210% 20d SMA)',
    captured_close_price: 6450.00,
    stop_loss: 6050.00,
    risk_pct: 5.8,
    risk_reward_ratio: 4.1,
  },
  {
    id: 3,
    run_date: '2024-07-10',
    ticker: 'TRENT',
    market_cap_category: 'Large-Cap (Nifty 100)',
    horizon: 'MID',
    entry_price: 5320.00,
    expected_return_pct: 28.5,
    backtest_win_rate: 75.6,
    technical_justification: 'Adaptive Hybrid Breakout from 8-week Keltner Squeeze with ADX > 30',
    captured_close_price: 5360.00,
    stop_loss: 5040.00,
    risk_pct: 5.3,
    risk_reward_ratio: 5.4,
  },
  {
    id: 4,
    run_date: '2024-08-01',
    ticker: 'PERSISTENT',
    market_cap_category: 'Mid-Cap (Nifty Midcap 150)',
    horizon: 'LONG',
    entry_price: 4510.00,
    expected_return_pct: 19.8,
    backtest_win_rate: 64.2,
    technical_justification: 'Bullish MACD Zero-Line Divergence with 20 EMA pullback retest',
    captured_close_price: 4530.00,
    stop_loss: 4260.00,
    risk_pct: 5.5,
    risk_reward_ratio: 3.6,
  },
  {
    id: 5,
    run_date: '2024-08-20',
    ticker: 'ICICIBANK',
    market_cap_category: 'Large-Cap (Nifty 100)',
    horizon: 'LONG',
    entry_price: 1180.00,
    expected_return_pct: 15.2,
    backtest_win_rate: 66.8,
    technical_justification: 'Double Bottom structural breakout with RSI rebound above 52',
    captured_close_price: 1192.50,
    stop_loss: 1125.00,
    risk_pct: 4.7,
    risk_reward_ratio: 3.2,
  },
];

function createDefaultStore(initialSuggestions: SuggestionRecord[] = INITIAL_RECORDS): StoreSchema {
  return {
    version: 2,
    suggestions: [...initialSuggestions],
    alerts: [],
    snapshots: [],
    settings: {
      ...DEFAULT_PAPER_SETTINGS,
      minConviction: { ...DEFAULT_PAPER_SETTINGS.minConviction },
    },
  };
}

function writeAtomic(filePath: string, data: StoreSchema): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpFile = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmpFile, filePath);
}

function loadStore(): StoreSchema {
  try {
    if (fs.existsSync(CONFIG.dataFile)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG.dataFile, 'utf-8'));
      if (raw && typeof raw === 'object' && Array.isArray(raw.suggestions)) {
        return {
          version: 2,
          suggestions: raw.suggestions,
          alerts: Array.isArray(raw.alerts) ? raw.alerts : [],
          snapshots: Array.isArray(raw.snapshots) ? raw.snapshots : [],
          settings: {
            ...DEFAULT_PAPER_SETTINGS,
            ...(raw.settings || {}),
            minConviction: {
              ...DEFAULT_PAPER_SETTINGS.minConviction,
              ...(raw.settings?.minConviction || {}),
            },
          },
          encryptedUpstoxToken: raw.encryptedUpstoxToken,
          upstoxTokenMeta: raw.upstoxTokenMeta,
        };
      }
      // Compatibility if DATA_FILE points at an older plain suggestions array
      if (Array.isArray(raw)) {
        return createDefaultStore(raw);
      }
    }

    // One-time non-destructive migration from legacy data/suggestions.json
    if (CONFIG.dataFile !== CONFIG.legacySuggestionsFile && fs.existsSync(CONFIG.legacySuggestionsFile)) {
      const legacy = JSON.parse(fs.readFileSync(CONFIG.legacySuggestionsFile, 'utf-8'));
      if (Array.isArray(legacy)) {
        const migrated = createDefaultStore(legacy);
        writeAtomic(CONFIG.dataFile, migrated);
        return migrated;
      }
    }
  } catch (err) {
    console.warn('[Store] Failed to load store file, initializing defaults:', err);
  }

  const fresh = createDefaultStore();
  try {
    writeAtomic(CONFIG.dataFile, fresh);
  } catch (err) {
    console.error('[Store] Failed to write initial store file:', err);
  }
  return fresh;
}

const state: StoreSchema = loadStore();

export function getStore(): StoreSchema {
  return state;
}

export function saveStore(): void {
  try {
    writeAtomic(CONFIG.dataFile, state);
  } catch (err) {
    console.error('[Store] Failed to save store:', err);
  }
}

export function getNextSuggestionId(): number {
  return state.suggestions.reduce((max, rec) => Math.max(max, Number(rec.id) || 0), 0) + 1;
}

export function getStorageLabel(): string {
  if (CONFIG.databaseUrl) {
    return 'postgres (configured) + local cache';
  }
  return path.relative(process.cwd(), CONFIG.dataFile) || CONFIG.dataFile;
}
