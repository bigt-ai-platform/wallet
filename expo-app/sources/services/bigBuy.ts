/**
 * Issuer calls for the direct BIG purchase (CNY -> native BIG via Stripe
 * Checkout with WeChat Pay). All money decisions come from the issuer; this
 * module only validates its response before the screen can act on it.
 */

import { fetchWithTimeout } from '@/lib/eth/http';
import {
  normalizeBigBuyConfig,
  normalizeBigBuyOrder,
  normalizeBigBuyOrders,
  type BigBuyConfig,
  type BigBuyOrder,
} from '@/lib/bigBuy';
import {
  getBridgeSettings,
  IssuerHttpError,
  IssuerResponseError,
} from '@/services/ethBridge';

const TIMEOUT_MS = 10_000;

function trimBase(url: string): string {
  return url.replace(/\/+$/, '');
}

function headers(token: string, json = false): Record<string, string> {
  return {
    ...(json ? { 'content-type': 'application/json' } : {}),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

async function issuerCall(path: string, init: RequestInit = {}): Promise<unknown> {
  const settings = getBridgeSettings();
  if (!settings.apiUrl) throw new Error('Issuer API URL is not configured');
  const res = await fetchWithTimeout(
    `${trimBase(settings.apiUrl)}${path}`,
    { ...init, headers: { ...init.headers, ...headers(settings.apiToken) } },
    TIMEOUT_MS,
  );
  if (!res.ok) {
    let detail = '';
    try {
      const body = (await res.json()) as { error?: string };
      detail = typeof body.error === 'string' ? body.error.trim() : '';
    } catch {
      /* no JSON body */
    }
    throw new IssuerHttpError(res.status, detail || `Issuer API HTTP ${res.status}`);
  }
  try {
    return await res.json();
  } catch {
    throw new IssuerResponseError('Issuer returned an invalid BIG purchase response');
  }
}

export async function getBigBuyConfig(): Promise<BigBuyConfig> {
  const raw = await issuerCall('/big-buy/config');
  const config = normalizeBigBuyConfig(raw);
  if (!config) throw new IssuerResponseError('Issuer returned an invalid BIG purchase configuration');
  return config;
}

export async function createBigBuyOrder(input: {
  account: string;
  amount: string;
  idempotencyKey?: string;
}): Promise<BigBuyOrder> {
  const settings = getBridgeSettings();
  if (!settings.apiUrl) throw new Error('Issuer API URL is not configured');
  const res = await fetchWithTimeout(
    `${trimBase(settings.apiUrl)}/big-buy/orders`,
    {
      method: 'POST',
      headers: headers(settings.apiToken, true),
      body: JSON.stringify({
        account: input.account,
        amount: input.amount,
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      }),
    },
    TIMEOUT_MS,
  );
  if (!res.ok) {
    let detail = '';
    try {
      const body = (await res.json()) as { error?: string };
      detail = typeof body.error === 'string' ? body.error.trim() : '';
    } catch {
      /* no JSON body */
    }
    throw new IssuerHttpError(res.status, detail || `Issuer API HTTP ${res.status}`);
  }
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    throw new IssuerResponseError('Issuer returned an invalid BIG purchase response');
  }
  const order = normalizeBigBuyOrder(raw);
  if (!order) throw new IssuerResponseError('Issuer returned an invalid BIG purchase order');
  return order;
}

export async function getBigBuyOrder(orderId: string, account: string): Promise<BigBuyOrder> {
  const raw = await issuerCall(
    `/big-buy/orders/${encodeURIComponent(orderId)}?account=${encodeURIComponent(account)}`,
  );
  const order = normalizeBigBuyOrder(raw);
  if (!order) throw new IssuerResponseError('Issuer returned an invalid BIG purchase order');
  return order;
}

export async function getBigBuyOrders(account: string, limit = 20): Promise<BigBuyOrder[]> {
  const raw = await issuerCall(
    `/big-buy/orders?account=${encodeURIComponent(account)}&limit=${encodeURIComponent(String(limit))}`,
  );
  const body = raw && typeof raw === 'object' ? (raw as { items?: unknown }).items : undefined;
  if (!Array.isArray(body)) throw new IssuerResponseError('Issuer returned an invalid BIG purchase list');
  return normalizeBigBuyOrders(body);
}
