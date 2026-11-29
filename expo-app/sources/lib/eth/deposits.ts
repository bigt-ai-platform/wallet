/**
 * Deposit-history trust rules.
 *
 * Anyone can deploy a contract that emits `Transfer` events with any symbol,
 * so a log scan that trusts the contract's own `symbol()` lets an attacker put
 * "+1000 USDT" in the wallet. Only tokens the app already knows (built-in or
 * explicitly added by the user) are shown; an unknown contract is dropped
 * regardless of what it reports.
 */

export interface KnownToken {
  address: string;
  symbol: string;
  decimals: number;
}

/** The known token whose contract matches `address` (case-insensitive). */
export function knownTokenFor<T extends KnownToken>(
  address: string,
  tokens: readonly T[]
): T | undefined {
  const clean = address.trim().toLowerCase();
  return tokens.find((token) => token.address.toLowerCase() === clean);
}

/** True when a transfer's emitting contract is a token the user knows. */
export function isTrustedToken(address: string, tokens: readonly KnownToken[]): boolean {
  return !!knownTokenFor(address, tokens);
}
