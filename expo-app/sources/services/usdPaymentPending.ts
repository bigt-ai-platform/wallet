/**
 * Last USD on-ramp payment intent opened by this device.
 *
 * Hosted checkout returns through the issuer's configured URL, which loads a
 * fresh page on the web. Remembering the intent id lets `/usd-deposit` re-read
 * its status after a return or reload instead of starting from an empty form
 * (the provider return URL is never treated as proof of payment; the issuer
 * record is).
 */

import { device } from '@/storage';

const KEY = ['usd', 'pendingPayment'];
/** Older records are not useful (and may belong to a previous install). */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface PendingUsdPayment {
  intentId: string;
  account: string;
  at: number;
}

function isRecord(value: unknown): value is PendingUsdPayment {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<PendingUsdPayment>;
  return typeof v.intentId === 'string' && !!v.intentId.trim()
    && typeof v.account === 'string' && !!v.account.trim()
    && typeof v.at === 'number' && Number.isFinite(v.at) && v.at > 0;
}

export function loadPendingUsdPayment(now = Date.now()): PendingUsdPayment | null {
  const parsed = readStored();
  if (!parsed) return null;
  if (now - parsed.at > MAX_AGE_MS) return null;
  return parsed;
}

function readStored(): PendingUsdPayment | null {
  const raw = device.get(KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function savePendingUsdPayment(
  value: Omit<PendingUsdPayment, 'at'>,
  now = Date.now(),
): PendingUsdPayment {
  const record: PendingUsdPayment = { ...value, at: now };
  device.set(KEY, JSON.stringify(record));
  return record;
}

/** Clear the stored record (optionally only when it is still this intent). */
export function clearPendingUsdPayment(intentId?: string): void {
  if (intentId) {
    // Compare the stored id without the age filter: an expired record still
    // identifies which intent is stored, so a late clear for an older intent
    // must not delete a newer one.
    const current = readStored();
    if (current && current.intentId !== intentId) return;
  }
  device.remove(KEY);
}
