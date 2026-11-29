/**
 * Amount parsing/formatting for Ethereum assets: exact BigInt math, no floats.
 * Formatting reuses the wallet-wide locale-aware `formatValue`, so ETH amounts
 * render with the same separators as BIG amounts.
 */

import { formatValue } from '../amountformat';

/** Digits-only decimal string → smallest units; throws on invalid input. */
export function parseUnits(text: string, decimals: number): bigint {
  // Do not strip commas: in a comma-decimal locale `1,5` must not silently
  // become 15. Ambiguous input is rejected and the user retypes it.
  const value = text.trim();
  if (!/^\d*(\.\d*)?$/.test(value) || value === '' || value === '.') {
    throw new Error('Invalid amount');
  }
  const [whole = '0', frac = ''] = value.split('.');
  if (frac.length > decimals) throw new Error('Too many decimal places');
  const padded = frac.padEnd(decimals, '0');
  return BigInt(`${whole || '0'}${padded}` || '0');
}

export function isValidUnits(text: string, decimals: number): boolean {
  try {
    parseUnits(text, decimals);
    return true;
  } catch {
    return false;
  }
}

/** Smallest units → localized display string (trailing zeros trimmed). */
export function formatUnits(raw: bigint, decimals: number, locale = 'en'): string {
  return formatValue(raw, decimals, locale);
}

/**
 * Smallest units → a plain decimal string (`parseUnits` accepts it back).
 * Unlike {@link formatUnits}, this never inserts locale grouping separators, so
 * it is safe for a Max button / form value.
 */
export function toUnitString(raw: bigint, decimals: number): string {
  if (decimals <= 0) return raw.toString();
  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const frac = (abs % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  const whole = abs / base;
  return `${negative ? '-' : ''}${frac ? `${whole}.${frac}` : `${whole}`}`;
}

/** Shorten an address for lists: 0x1234…abcd. */
export function shortAddress(address: string): string {
  if (address.length <= 12) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}
