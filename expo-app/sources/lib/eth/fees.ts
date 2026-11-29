/**
 * EIP-1559 fee bumping for replacement transactions.
 *
 * A replacement must reuse the pending transaction's nonce and pay at least
 * 12.5% more on both the priority fee and the max fee (the de-facto rule used
 * by geth and most providers). `ceil` keeps the result at or above the
 * threshold even for small values instead of rounding down below it.
 */

export const REPLACEMENT_NUMERATOR = 9n;
export const REPLACEMENT_DENOMINATOR = 8n;

/** Smallest integer strictly above 12.5% more than `value`. */
export function bumpFee(value: bigint): bigint {
  if (value <= 0n) return 1n;
  return (value * REPLACEMENT_NUMERATOR + REPLACEMENT_DENOMINATOR - 1n) / REPLACEMENT_DENOMINATOR;
}

export interface FeePair {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/**
 * Fees for a replacement: at least 12.5% above the pending transaction, and
 * at least the current network estimate (a replacement must be attractive to
 * miners now, not only relative to the old fee).
 */
export function replacementFees(previous: FeePair, current: FeePair): FeePair {
  const maxPriorityFeePerGas = maxBigInt(
    bumpFee(previous.maxPriorityFeePerGas),
    current.maxPriorityFeePerGas
  );
  const maxFeePerGas = maxBigInt(
    bumpFee(previous.maxFeePerGas),
    current.maxFeePerGas,
    maxPriorityFeePerGas
  );
  return { maxFeePerGas, maxPriorityFeePerGas };
}

function maxBigInt(...values: bigint[]): bigint {
  return values.reduce((a, b) => (b > a ? b : a));
}
