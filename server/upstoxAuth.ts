import { CONFIG } from './config';
import { decryptSecret, encryptSecret, maskSecret, signToken, verifyToken } from './crypto';
import { getStore, saveStore, UpstoxTokenMeta } from './store';

/**
 * Computes the next daily Upstox token expiry (03:30 IST / 22:00 UTC previous day).
 */
export function getNextUpstoxExpiryIso(): string {
  const now = new Date();
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(now.getTime() + istOffsetMs);

  const expiryIst = new Date(istNow);
  expiryIst.setUTCHours(3, 30, 0, 0);
  if (expiryIst.getTime() <= istNow.getTime()) {
    expiryIst.setUTCDate(expiryIst.getUTCDate() + 1);
  }
  return new Date(expiryIst.getTime() - istOffsetMs).toISOString();
}

export function isUpstoxOAuthConfigured(): boolean {
  return Boolean(CONFIG.upstoxApiKey && CONFIG.upstoxApiSecret && CONFIG.upstoxRedirectUri);
}

export function buildUpstoxLoginUrl(): string {
  if (!isUpstoxOAuthConfigured()) {
    throw new Error('UPSTOX_API_KEY, UPSTOX_API_SECRET, and UPSTOX_REDIRECT_URI must be set');
  }
  const state = signToken({ purpose: 'upstox_oauth' }, 600); // 10 min CSRF state
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CONFIG.upstoxApiKey,
    redirect_uri: CONFIG.upstoxRedirectUri,
  });
  params.set('state', state);
  return `https://api.upstox.com/v2/login/authorization/dialog?${params.toString()}`;
}

export function verifyUpstoxOAuthState(state?: string): boolean {
  const decoded = verifyToken<{ purpose?: string }>(state);
  return decoded?.purpose === 'upstox_oauth';
}

export function storeEncryptedUpstoxToken(
  token: string,
  meta: Omit<UpstoxTokenMeta, 'updatedAt' | 'expiresAt'>
): UpstoxTokenMeta | undefined {
  const store = getStore();
  const cleaned = (token || '').trim();
  if (!cleaned) {
    delete store.encryptedUpstoxToken;
    delete store.upstoxTokenMeta;
    saveStore();
    return undefined;
  }

  const tokenMeta: UpstoxTokenMeta = {
    ...meta,
    updatedAt: new Date().toISOString(),
    expiresAt: getNextUpstoxExpiryIso(),
  };
  store.encryptedUpstoxToken = encryptSecret(cleaned);
  store.upstoxTokenMeta = tokenMeta;
  saveStore();
  return tokenMeta;
}

export function loadActiveUpstoxToken(): string {
  const store = getStore();
  if (store.encryptedUpstoxToken) {
    try {
      const decrypted = decryptSecret(store.encryptedUpstoxToken);
      if (decrypted) return decrypted;
    } catch (err) {
      console.warn('[Upstox] Could not decrypt stored token:', err);
    }
  }
  return CONFIG.upstoxEnvToken || '';
}

export async function exchangeUpstoxAuthCode(code: string): Promise<{
  accessToken: string;
  userId?: string;
  userName?: string;
}> {
  if (!isUpstoxOAuthConfigured()) {
    throw new Error('Upstox OAuth env vars are not configured');
  }

  const body = new URLSearchParams({
    code,
    client_id: CONFIG.upstoxApiKey,
    client_secret: CONFIG.upstoxApiSecret,
    redirect_uri: CONFIG.upstoxRedirectUri,
    grant_type: 'authorization_code',
  });

  const res = await fetch('https://api.upstox.com/v2/login/authorization/token', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.access_token) {
    throw new Error(data?.errors?.[0]?.message || data?.message || `Upstox token exchange failed (${res.status})`);
  }

  return {
    accessToken: data.access_token,
    userId: data.user_id,
    userName: data.user_name,
  };
}

export function getUpstoxAuthStatus() {
  const store = getStore();
  const activeToken = loadActiveUpstoxToken();
  const meta = store.upstoxTokenMeta;
  const expired = meta?.expiresAt ? new Date(meta.expiresAt).getTime() <= Date.now() : false;

  return {
    oauthConfigured: isUpstoxOAuthConfigured(),
    tokenConfigured: Boolean(activeToken && activeToken.length > 5),
    maskedToken: activeToken ? maskSecret(activeToken) : '',
    expired,
    meta: meta || (CONFIG.upstoxEnvToken ? { source: 'env', updatedAt: '', expiresAt: '' } : undefined),
    redirectUri: CONFIG.upstoxRedirectUri || undefined,
  };
}
