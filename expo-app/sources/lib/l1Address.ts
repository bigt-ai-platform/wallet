/**
 * Base58 L1 address validation.
 *
 * A Bigt-Ai address is base58check over a version byte + 20-byte hash, so a
 * plausible-looking string is not enough: the checksum is what proves the
 * issuer's published custody/payout address was not truncated or mistyped.
 * Both the mainnet and testnet headers are accepted because the wallet may be
 * pointed at either network; the caller that knows the network can compare the
 * decoded version itself.
 */

import { Address, MainNetParams, TestParams } from 'bigt-ai-ts';

const BASE58_SHAPE = /^[1-9A-HJ-NP-Za-km-z]{25,50}$/;

const PARAMS = [new MainNetParams(), new TestParams()];

/** True when `value` is a checksum-valid base58 L1 address on either network. */
export function isL1Address(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const candidate = value.trim();
  if (!BASE58_SHAPE.test(candidate)) return false;
  for (const params of PARAMS) {
    try {
      Address.fromBase58(params, candidate);
      return true;
    } catch {
      /* try the other network */
    }
  }
  return false;
}

/** True when `value` is a checksum-valid address for the given network. */
export function isL1AddressOnNetwork(value: unknown, network: 'Test' | 'Mainnet'): value is string {
  if (!isL1Address(value)) return false;
  const params = network === 'Mainnet' ? PARAMS[0]! : PARAMS[1]!;
  try {
    // `isL1Address` already proved a checksum; this re-parses with the exact
    // network so a mainnet address is not accepted on Test (or vice versa).
    Address.fromBase58(params, value);
    return true;
  } catch {
    return false;
  }
}
