/**
 * Payment-provider fee gross-up for customer-paid surcharges.
 *
 * Mirrors the issuer's `grossUpChargeRaw` (services/asset-issuer/src/payments/
 * amount.ts) so the preview on the wallet matches the charge Stripe creates.
 * All math is 6-decimal raw bigint; amounts and the fixed fee must be whole
 * cents (Stripe's charge unit) and the result rounds up to the next cent.
 */

const RAW_PER_CENT = 10_000n;

export function grossUpChargeRaw(
  netRaw: bigint,
  feeBps: number,
  fixedRaw: bigint,
): bigint {
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps >= 10_000) {
    throw new RangeError('feeBps must be an integer between 0 and 9999');
  }
  if (fixedRaw < 0n) throw new RangeError('fixed fee must not be negative');
  if (netRaw <= 0n) throw new RangeError('amount must be greater than zero');
  if (netRaw % RAW_PER_CENT !== 0n || fixedRaw % RAW_PER_CENT !== 0n) {
    throw new RangeError('amounts must be whole cents');
  }
  const netCents = netRaw / RAW_PER_CENT;
  const fixedCents = fixedRaw / RAW_PER_CENT;
  const denom = 10_000n - BigInt(feeBps);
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
