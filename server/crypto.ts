import crypto from 'crypto';
import { CONFIG } from './config';

// Ephemeral fallback keys for local dev when env vars aren't configured yet
const DEV_FALLBACK_KEY = crypto.createHash('sha256').update('nse-alpha-dev-ephemeral-key').digest();

function getDerivedKey(secret: string, salt: string): Buffer {
  if (!secret) {
    if (CONFIG.isProd) {
      console.warn(`[Security] Missing secret for ${salt}; set SESSION_SECRET / ENCRYPTION_KEY in production.`);
    }
    return DEV_FALLBACK_KEY;
  }
  return crypto.scryptSync(secret, salt, 32);
}

const encryptionKey = getDerivedKey(CONFIG.encryptionKey, 'nse-alpha-enc-v1');
const sessionKey = getDerivedKey(CONFIG.sessionSecret, 'nse-alpha-sess-v1');

export function encryptSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(payload: string): string {
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted secret format');
  }
  const [ivB64, tagB64, dataB64] = parts;
  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const data = Buffer.from(dataB64, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function signToken(payload: Record<string, any>, ttlSeconds: number): string {
  const body = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', sessionKey).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyToken<T = Record<string, any>>(token?: string): T | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', sessionKey).update(encoded).digest('base64url');
  if (!safeEqual(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (typeof parsed.exp === 'number' && parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed as T;
  } catch {
    return null;
  }
}

export function parseCookies(cookieHeader?: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  cookieHeader.split(';').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    const key = pair.slice(0, idx).trim();
    const val = decodeURIComponent(pair.slice(idx + 1).trim());
    cookies[key] = val;
  });
  return cookies;
}

export function maskSecret(value?: string): string {
  if (!value || value.length < 8) return value ? '****' : '';
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}
