import crypto from 'crypto';
import { CONFIG } from './config';
import { AlertRecord, AlertSeverity, AlertType, getStore, saveStore } from './store';

const MAX_ALERTS = 200;

export interface WhatsAppConfigStatus {
  provider: string;
  configured: boolean;
  enabledInSettings: boolean;
}

export function getWhatsAppStatus(): WhatsAppConfigStatus {
  const store = getStore();
  const provider = CONFIG.whatsappProvider;
  let configured = false;
  if (provider === 'meta_cloud') {
    configured = Boolean(CONFIG.whatsappApiToken && CONFIG.whatsappPhoneNumberId && CONFIG.whatsappPhone);
  } else if (provider === 'callmebot') {
    configured = Boolean(CONFIG.whatsappApiToken && CONFIG.whatsappPhone);
  }
  return {
    provider,
    configured,
    enabledInSettings: Boolean(store.settings.whatsappAlertsEnabled),
  };
}

export async function dispatchWhatsAppMessage(text: string): Promise<'sent' | 'failed' | 'skipped'> {
  const store = getStore();
  const status = getWhatsAppStatus();
  if (!status.configured || !store.settings.whatsappAlertsEnabled) {
    return 'skipped';
  }

  try {
    if (CONFIG.whatsappProvider === 'meta_cloud') {
      const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(CONFIG.whatsappPhoneNumberId)}/messages`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${CONFIG.whatsappApiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: CONFIG.whatsappPhone.replace(/[^\d]/g, ''),
          type: 'text',
          text: { body: text },
        }),
      });
      return res.ok ? 'sent' : 'failed';
    }

    if (CONFIG.whatsappProvider === 'callmebot') {
      const phone = encodeURIComponent(CONFIG.whatsappPhone.replace(/[^\d+]/g, ''));
      const apiKey = encodeURIComponent(CONFIG.whatsappApiToken);
      const message = encodeURIComponent(text);
      const res = await fetch(`https://api.callmebot.com/whatsapp.php?phone=${phone}&text=${message}&apikey=${apiKey}`);
      return res.ok ? 'sent' : 'failed';
    }
  } catch (err) {
    console.warn('[Alerts] WhatsApp dispatch error:', err);
    return 'failed';
  }

  return 'skipped';
}

export async function recordAlert(input: {
  severity: AlertSeverity;
  type: AlertType;
  ticker?: string;
  title: string;
  message: string;
  sendWhatsApp?: boolean;
}): Promise<AlertRecord> {
  const store = getStore();

  // Avoid duplicate identical alerts on the same UTC day for the same ticker/type
  const today = new Date().toISOString().split('T')[0];
  const existing = store.alerts.find(
    (a) =>
      a.type === input.type &&
      a.ticker === input.ticker &&
      a.title === input.title &&
      a.createdAt.startsWith(today)
  );
  if (existing) {
    return existing;
  }

  let whatsappStatus: 'skipped' | 'sent' | 'failed' = 'skipped';
  if (input.sendWhatsApp !== false && (input.severity === 'critical' || input.severity === 'warning' || input.severity === 'success')) {
    const waText = `[NSE Alpha Quant] ${input.title}\n${input.message}`;
    whatsappStatus = await dispatchWhatsAppMessage(waText);
  }

  const alert: AlertRecord = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    severity: input.severity,
    type: input.type,
    ticker: input.ticker,
    title: input.title,
    message: input.message,
    read: false,
    whatsappStatus,
  };

  store.alerts.unshift(alert);
  if (store.alerts.length > MAX_ALERTS) {
    store.alerts.length = MAX_ALERTS;
  }
  saveStore();
  return alert;
}
