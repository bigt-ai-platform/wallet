/**
 * Last direct BIG purchase opened by this device. Stripe Checkout returns to a
 * fresh page on the web, so the order id lets `/buy-big` re-read the issuer
 * record after a return or reload. The provider return URL is never proof of
 * payment; the issuer record is.
 */

import { device } from '@/storage';

const KEY = ['bigBuy', 'pendingOrder'];
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface PendingBigBuy {
  orderId: string;
  account: string;
  at: number;
}

function isRecord(value: unknown): value is PendingBigBuy {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<PendingBigBuy>;
  return typeof v.orderId === 'string' && !!v.orderId.trim()
    && typeof v.account === 'string' && !!v.account.trim()
    && typeof v.at === 'number' && Number.isFinite(v.at) && v.at > 0;
}

function readStored(): PendingBigBuy | null {
  const raw = device.get(KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function loadPendingBigBuy(now = Date.now()): PendingBigBuy | null {
  const parsed = readStored();
  if (!parsed) return null;
  if (now - parsed.at > MAX_AGE_MS) return null;
  return parsed;
}

export function savePendingBigBuy(
  value: Omit<PendingBigBuy, 'at'>,
  now = Date.now(),
): PendingBigBuy {
  const record: PendingBigBuy = { ...value, at: now };
  device.set(KEY, JSON.stringify(record));
  return record;
}

export function clearPendingBigBuy(orderId?: string): void {
  if (orderId) {
    const current = readStored();
    if (current && current.orderId !== orderId) return;
  }
  device.remove(KEY);
}
