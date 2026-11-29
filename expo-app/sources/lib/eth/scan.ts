/**
 * Withdraw-form prefill from a scanned EIP-681 URI.
 *
 * The scanner hands the screen raw text, but a QR can name another chain or a
 * different token contract. Coercing those into the current form is how funds
 * go to the wrong place, so the decision is a pure function with an explicit
 * error kind. The caller only translates the reason.
 */

import { parseEthPaymentUri } from './eip681';

export interface ScanAsset {
  /** Present for an ERC-20 asset; absent for the native coin. */
  token?: { address: string };
  decimals: number;
}

export type WithdrawScanPlan =
  | { kind: 'native'; to: string; valueWei?: bigint }
  | { kind: 'token'; to: string; amount?: bigint }
  | { kind: 'error'; reason: 'invalid' | 'wrong-chain' | 'wrong-token' };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function planWithdrawScan(
  content: string,
  asset: ScanAsset,
  chainId: number
): WithdrawScanPlan {
  const parsed = parseEthPaymentUri(content);
  if (!parsed) return { kind: 'error', reason: 'invalid' };
  if (parsed.chainId !== undefined && parsed.chainId !== chainId) {
    return { kind: 'error', reason: 'wrong-chain' };
  }
  if (parsed.tokenTransfer) {
    if (!asset.token || !same(parsed.address, asset.token.address)) {
      return { kind: 'error', reason: 'wrong-token' };
    }
    return { kind: 'token', to: parsed.tokenTransfer.to, amount: parsed.tokenTransfer.amount };
  }
  if (asset.token) {
    // A native-value URI is not a token transfer, and a bare address is just a
    // recipient; the amount must stay untouched.
    if (parsed.valueWei !== undefined && parsed.valueWei > 0n) {
      return { kind: 'error', reason: 'wrong-token' };
    }
    return { kind: 'token', to: parsed.address };
  }
  return { kind: 'native', to: parsed.address, valueWei: parsed.valueWei };
}
