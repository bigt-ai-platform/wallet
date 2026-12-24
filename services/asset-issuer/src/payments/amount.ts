/**
 * USD amount conversion at the payment-provider boundary.
 *
 * The ledger uses 6-decimal raw integers. Providers do not:
 *   - Stripe amounts are integer minor units (cents);
 *   - provider decimal strings are supported by `parseProviderDecimal`.
 *
 * Everything here is bigint/string math. A JS `number` must never reach a
 * ledger amount: `0.1 + 0.2` is not a fee.
 */

const SIX = 1_000_000n;
const CENTS_PER_USD = 100n;
const RAW_PER_CENT = SIX / CENTS_PER_USD; // 10_000n

export class AmountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AmountError';
  }
}

/** Parse a positive USD decimal string into 6-decimal raw units. */
export function parseUsd6(value: string): bigint {
  const input = (value ?? '').trim();
  // Accept thousands separators only in the grouping shape (`1,000.25`).
  // Stripping every comma made a comma-decimal locale's `1,5` parse as 15,
  // silently charging a hundred times the intended amount.
  if (input.includes(',') && !/^\d{1,3}(?:,\d{3})+(?:\.\d{1,6})?$/.test(input)) {
    throw new AmountError('amount must be a positive decimal with at most 6 decimals');
  }
  const text = input.replace(/,/g, '');
  if (!/^\d+(?:\.\d{1,6})?$/.test(text)) {
    throw new AmountError('amount must be a positive decimal with at most 6 decimals');
  }
  const [whole, fraction = ''] = text.split('.');
  const padded = `${fraction}${'0'.repeat(6 - fraction.length)}`;
  const raw = BigInt(whole) * SIX + BigInt(padded || '0');
  if (raw <= 0n) throw new AmountError('amount must be greater than zero');
  return raw;
}

/** Format 6-decimal raw units as a plain USD decimal string. */
export function formatUsd6(raw: bigint): string {
  if (raw < 0n) throw new AmountError('amount must not be negative');
  const whole = raw / SIX;
  const fraction = (raw % SIX).toString().padStart(6, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/** Parse a positive CNY decimal string into 6-decimal raw units. */
export function parseCny6(value: string): bigint {
  return parseUsd6(value);
}

/** Format 6-decimal raw units as a plain CNY decimal string. */
export function formatCny6(raw: bigint): string {
  return formatUsd6(raw);
}

/** Stripe integer cents -> 6-decimal raw. */
export function centsToRaw(cents: bigint): bigint {
  if (cents < 0n) throw new AmountError('cents must not be negative');
  return cents * RAW_PER_CENT;
}

/** 6-decimal raw -> Stripe integer cents. Refuses sub-cent amounts. */
export function rawToCents(raw: bigint): bigint {
  if (raw < 0n) throw new AmountError('amount must not be negative');
  if (raw % RAW_PER_CENT !== 0n) {
    throw new AmountError('amount has sub-cent precision and cannot be charged by Stripe');
  }
  return raw / RAW_PER_CENT;
}

/**
 * Parse a provider decimal amount (legacy provider webhooks use `"100.00"`, more than two
 * decimals are not expected but are accepted up to 6). Returns 6-decimal raw.
 */
export function parseProviderDecimal(value: string): bigint {
  return parseUsd6(value);
}

/** Apply a basis-point fee, rounding down to the nearest raw unit. */
export function feeFromBps(amountRaw: bigint, feeBps: number): bigint {
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10_000) {
    throw new AmountError('feeBps must be an integer between 0 and 10000');
  }
  return (amountRaw * BigInt(feeBps)) / 10_000n;
}

/**
 * Gross up `netRaw` so that after the payment provider deducts `feeBps` + a
 * fixed fee from the charge, `netRaw` remains. Both inputs must be whole cents
 * (Stripe's charge unit); the result is rounded up to the next cent so the
 * seller is never short.
 */
export function grossUpChargeRaw(
  netRaw: bigint,
  feeBps: number,
  fixedRaw: bigint,
): bigint {
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps >= 10_000) {
    throw new AmountError('feeBps must be an integer between 0 and 9999');
  }
  if (fixedRaw < 0n) throw new AmountError('fixed fee must not be negative');
  if (netRaw <= 0n) throw new AmountError('amount must be greater than zero');
  if (netRaw % RAW_PER_CENT !== 0n) {
    throw new AmountError('amount has sub-cent precision and cannot be charged by Stripe');
  }
  if (fixedRaw % RAW_PER_CENT !== 0n) {
    throw new AmountError('fixed fee has sub-cent precision');
  }
  const netCents = netRaw / RAW_PER_CENT;
  const fixedCents = fixedRaw / RAW_PER_CENT;
  const bps = BigInt(feeBps);
  const denom = 10_000n - bps;
  const chargeCents = ((netCents + fixedCents) * 10_000n + denom - 1n) / denom;
  return chargeCents * RAW_PER_CENT;
}

/** Provider fee added on top of `netRaw` (0 when no fee is configured). */
export function providerFeeRaw(
  netRaw: bigint,
  feeBps: number,
  fixedRaw: bigint,
): bigint {
  return grossUpChargeRaw(netRaw, feeBps, fixedRaw) - netRaw;
}
