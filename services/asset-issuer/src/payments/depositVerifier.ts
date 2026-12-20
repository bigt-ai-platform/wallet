/**
 * Deposit verification for the fiat rails.
 *
 * A bank line or a card/PayPal capture does not live on Ethereum, so the
 * Ethereum receipt verifier cannot prove it. Its durable evidence is the
 * store row that was written atomically with the reserve credit and the
 * pending `deposit` operation:
 *
 *   - bank: the credited `bank_deposits` row for `(asset, bankTxId)`
 *   - card/PayPal: the `payment_intents` row, still `succeeded`, for the
 *     issuer intent id in `operation.externalRef`
 *
 * The executor calls this again before minting, so a row that was merely
 * inserted (or a payment later refunded/disputed before settlement) cannot
 * mint against the reserve.
 */

import type { AssetConfig } from '../config.js';
import type { Operation } from '../domain.js';
import type { DepositVerifier } from '../executor.js';
import type { Store } from '../store.js';

function sameKey(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
}

function sameAmount(expected: string | undefined, actual: string | undefined): boolean {
  if (!expected || !actual) return false;
  try {
    const want = BigInt(expected);
    const got = BigInt(actual);
    return want > 0n && want === got;
  } catch {
    return false;
  }
}

/** Re-check a bank or provider deposit against the durable intake record. */
export async function verifyFiatDeposit(
  store: Store,
  operation: Operation,
  asset: AssetConfig,
): Promise<boolean> {
  const ref = operation.ref;
  if (!ref || ref.logIndex !== 0) return false;
  if (!sameKey(operation.assetId, asset.assetId)) return false;

  const chain = ref.chain.trim().toLowerCase();

  if (chain.startsWith('bank:')) {
    const [, assetId, ...extra] = chain.split(':');
    if (extra.length > 0 || !sameKey(assetId, asset.assetId)) return false;
    const row = await store.getBankDeposit(asset.assetId, ref.txHash);
    return !!row
      && row.status === 'credited'
      && row.operationId === operation.id
      && sameKey(row.assetId, asset.assetId)
      && row.account === operation.account
      && sameAmount(row.amountRaw, operation.amountRaw)
      && sameAmount(row.amountRaw, operation.l1AmountRaw);
  }

  if (chain === 'stripe' || chain === 'paypal') {
    if (!operation.externalRef) return false;
    const row = await store.getPaymentIntent(operation.externalRef);
    if (!row) return false;
    if (row.provider !== chain) return false;
    if (!sameKey(row.assetId, asset.assetId)) return false;
    if (row.status !== 'succeeded') return false;
    if (row.operationId !== operation.id) return false;
    if (row.account !== operation.account) return false;
    if (row.currency !== 'USD') return false;
    if (!sameAmount(row.netRaw, operation.amountRaw)) return false;
    if (!sameAmount(row.netRaw, operation.l1AmountRaw)) return false;
    // `creditCaptured` uses the provider intent id when known, else the charge
    // id. The reference must be the same id, not a different payment.
    if (row.providerIntentId) {
      if (row.providerIntentId !== ref.txHash) return false;
    } else if (!row.providerChargeId || row.providerChargeId !== ref.txHash) {
      return false;
    }
    return true;
  }

  return false;
}

/**
 * Compose the EVM receipt verifier with the fiat store check. The worker may
 * run with no `ETH_RPC_URL` (bank-only deployment) or with a temporarily
 * unreachable one; fiat operations still have to settle from their store row.
 * An EVM deposit without an on-chain client fails closed.
 */
export function composeDepositVerifier(
  onchain: DepositVerifier | undefined,
  store: Store,
): DepositVerifier {
  return async (operation: Operation, asset: AssetConfig) => {
    const chain = operation.ref?.chain?.trim().toLowerCase() ?? '';
    if (chain === 'stripe' || chain === 'paypal' || chain.startsWith('bank:')) {
      return verifyFiatDeposit(store, operation, asset);
    }
    return onchain ? onchain(operation, asset) : false;
  };
}
