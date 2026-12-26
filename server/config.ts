import 'dotenv/config';
import path from 'path';

export type TradingStyle = 'BALANCED' | 'AGGRESSIVE';
export type WhatsAppProvider = 'none' | 'meta_cloud' | 'callmebot';

export interface PaperTradingSettings {
  startingCapital: number;
  maxRiskPerTradePct: number;
  style: TradingStyle;
  maxSectorExposurePct: number;
  minConviction: {
    SHORT: number;
    MID: number;
    LONG: number;
  };
  whatsappAlertsEnabled: boolean;
}

export const DEFAULT_PAPER_SETTINGS: PaperTradingSettings = {
  startingCapital: 100000, // ₹1,00,000
  maxRiskPerTradePct: 2.0, // 2% risk per trade
  style: 'AGGRESSIVE',
  maxSectorExposurePct: 35,
  minConviction: {
    SHORT: 60,
    MID: 62,
    LONG: 65,
  },
  whatsappAlertsEnabled: false,
};

export const CONFIG = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',

  // Storage
  dataFile: process.env.DATA_FILE
    ? path.resolve(process.env.DATA_FILE)
    : path.join(process.cwd(), 'data', 'store.json'),
  legacySuggestionsFile: path.join(process.cwd(), 'data', 'suggestions.json'),
  databaseUrl: (process.env.DATABASE_URL || '').trim(),

  // Security & Auth (zero vendor lock-in)
  adminPassword: (process.env.APP_ADMIN_PASSWORD || '').trim(),
  sessionSecret: (process.env.SESSION_SECRET || '').trim(),
  encryptionKey: (process.env.ENCRYPTION_KEY || process.env.SESSION_SECRET || '').trim(),
  cronSecret: (process.env.CRON_SECRET || '').trim(),
  sessionCookieName: 'nse_alpha_session',
  sessionTtlSeconds: 7 * 24 * 60 * 60, // 7 days

  // Upstox v2 OAuth
  upstoxApiKey: (process.env.UPSTOX_API_KEY || '').trim(),
  upstoxApiSecret: (process.env.UPSTOX_API_SECRET || '').trim(),
  upstoxRedirectUri: (process.env.UPSTOX_REDIRECT_URI || '').trim(),
  upstoxEnvToken: (process.env.UPSTOX_ACCESS_TOKEN || '').trim(),

  // Gemini AI (server-side only for Phase 2 news & sentiment)
  geminiApiKey: (process.env.GEMINI_API_KEY || '').trim(),
  geminiModel: (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim(),

  // Optional WhatsApp integration
  whatsappProvider: ((process.env.WHATSAPP_PROVIDER || 'none').trim().toLowerCase() as WhatsAppProvider),
  whatsappPhone: (process.env.WHATSAPP_PHONE || '').trim(),
  whatsappApiToken: (process.env.WHATSAPP_API_TOKEN || '').trim(),
  whatsappPhoneNumberId: (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim(),
};
