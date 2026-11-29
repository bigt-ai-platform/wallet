/**
 * Pure helpers for the BIG <-> BIG.eth bridge screen.
 *
 * The issuer publishes the ERC-20 contract, the L1 custody address and the
 * min/max limits. The wallet never hardcodes a token address and never derives
 * a limit: both are validated here before the screen can offer an action.
 */

import { isAddress, requireAddress } from '@/lib/eth/address';
import { formatUnits } from '@/lib/eth/units';
import { isL1Address } from '@/lib/l1Address';
import { checkRedeemReadiness } from '@/lib/redeemReadiness';
import type { IssuerAsset } from '@/services/ethBridge';

export type BridgeDirection = 'wrap' | 'unwrap';

export interface BigBridgeAsset {
  assetId: string;
  symbol: string;
  decimals: number;
  /** ERC-20 contract on Ethereum, EIP-55. */
  evmToken: string;
  /** Base58 L1 address that receives wrap funding. */
  l1CustodyAddress: string;
  /** Ethereum chain the issuer mints/monitors on. */
  chainId: number;
  /** Canonical native BIG token id (must be `bc`). */
  l1TokenId: string;
  minWrapRaw: bigint;
  maxWrapRaw: bigint;
  minUnwrapRaw: bigint;
  maxUnwrapRaw: bigint;
  l1FeeFloatRaw: bigint;
  paused: boolean;
  /** Legacy "any direction ready" flag; prefer the per-direction flags. */
  ready: boolean;
  wrapReady: boolean;
  unwrapReady: boolean;
}

function positiveRaw(value: string | undefined): bigint | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const parsed = BigInt(value);
  return parsed > 0n ? parsed : null;
}

function nonNegativeRaw(value: string | undefined): bigint | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  return BigInt(value);
}

/**
 * Normalize the issuer row. Returns `null` when anything that could move funds
 * is missing or ambiguous: the screen then shows "unavailable" rather than a
 * guessed contract/address/limit.
 */
export function normalizeBigBridgeAsset(asset: IssuerAsset | undefined): BigBridgeAsset | null {
  if (!asset?.bridge) return null;
  const { bridge } = asset;
  if (asset.decimals !== 6) return null;
  if (asset.l1TokenId !== 'bc') return null;
  let evmToken: string;
  try {
    evmToken = requireAddress(bridge.evmToken);
  } catch {
    return null;
  }
  const l1CustodyAddress = (bridge.l1CustodyAddress ?? '').trim();
  const wrapOpen = bridge.wrapReady === true && bridge.paused !== true;
  // The issuer withdraws the custody address while a wrap is paused/unready.
  // When it is published it is a payment target, so validate its checksum here
  // (a malformed value must never reach the confirm sheet). A paused/unready
  // bridge may omit it; `bridgeActionBlocker` keeps both actions disabled.
  if (l1CustodyAddress) {
    if (!isL1Address(l1CustodyAddress)) return null;
  } else if (wrapOpen) {
    return null;
  }
  if (typeof bridge.chainId !== 'number' || !Number.isSafeInteger(bridge.chainId) || bridge.chainId <= 0) {
    return null;
  }
  const minWrapRaw = positiveRaw(bridge.minWrapRaw);
  const maxWrapRaw = positiveRaw(bridge.maxWrapRaw);
  const minUnwrapRaw = positiveRaw(bridge.minUnwrapRaw);
  const maxUnwrapRaw = positiveRaw(bridge.maxUnwrapRaw);
  const l1FeeFloatRaw = nonNegativeRaw(bridge.l1FeeFloatRaw);
  if (
    minWrapRaw === null || maxWrapRaw === null || minWrapRaw > maxWrapRaw
    || minUnwrapRaw === null || maxUnwrapRaw === null || minUnwrapRaw > maxUnwrapRaw
    || l1FeeFloatRaw === null
  ) {
    return null;
  }
  return {
    assetId: asset.assetId,
    symbol: asset.symbol,
    decimals: asset.decimals,
    evmToken,
    l1CustodyAddress,
    chainId: bridge.chainId,
    l1TokenId: 'bc',
    minWrapRaw,
    maxWrapRaw,
    minUnwrapRaw,
    maxUnwrapRaw,
    l1FeeFloatRaw,
    paused: bridge.paused === true,
    ready: bridge.ready === true,
    wrapReady: bridge.wrapReady,
    unwrapReady: bridge.unwrapReady,
  };
}

export type BridgeAmountError = 'empty' | 'invalid' | 'too-small' | 'too-large' | null;

/** Validate a raw amount against the direction's operator limits. */
export function bridgeAmountError(
  raw: bigint | null,
  asset: BigBridgeAsset,
  direction: BridgeDirection,
): BridgeAmountError {
  if (raw === null) return 'invalid';
  if (raw <= 0n) return 'empty';
  const min = direction === 'wrap' ? asset.minWrapRaw : asset.minUnwrapRaw;
  const max = direction === 'wrap' ? asset.maxWrapRaw : asset.maxUnwrapRaw;
  if (raw < min) return 'too-small';
  if (raw > max) return 'too-large';
  return null;
}

/** Why an action is currently disabled, or `null` when it can proceed. */
export function bridgeActionBlocker(
  asset: BigBridgeAsset,
  direction: BridgeDirection,
  currentChainId?: number,
): 'unavailable' | 'paused' | 'wrong-network' | null {
  // Both directions touch Ethereum: wrap names an EVM destination and unwrap
  // sends the ERC-20. A wallet on another chain would send to an address the
  // issuer never sees (or receive a mint on another chain).
  if (currentChainId !== undefined && currentChainId !== asset.chainId) return 'wrong-network';
  const ready = direction === 'wrap' ? asset.wrapReady : asset.unwrapReady;
  if (!ready) return 'unavailable';
  if (asset.paused) return 'paused';
  return null;
}

export type WrapReadinessReason =
  | 'unavailable'
  | 'paused'
  | 'token-changed'
  | 'address-changed'
  | 'amount';

/**
 * Re-check a wrap against a *fresh* `/assets` read, immediately before the L1
 * payment and again after the approval sheet. Mirrors the redemption readiness
 * check (the token id and the exact destination the user approved), plus the
 * bridge-specific `wrapReady`, `paused` and min/max gates.
 */
export function checkWrapReadiness(input: {
  amountRaw: bigint;
  /** Custody address shown to the user / approved on the sheet. */
  expectedCustody: string;
  fresh: BigBridgeAsset | null;
}): { ok: true } | { ok: false; reason: WrapReadinessReason } {
  const { fresh } = input;
  if (!fresh || !fresh.wrapReady) return { ok: false, reason: 'unavailable' };
  if (fresh.paused) return { ok: false, reason: 'paused' };
  if (input.amountRaw < fresh.minWrapRaw || input.amountRaw > fresh.maxWrapRaw) {
    return { ok: false, reason: 'amount' };
  }
  const readiness = checkRedeemReadiness({
    expectedTokenId: 'bc',
    expectedAddress: input.expectedCustody,
    fresh: { l1TokenId: fresh.l1TokenId, redemptionAddress: fresh.l1CustodyAddress },
  });
  if (!readiness.ok) {
    return {
      ok: false,
      reason: readiness.reason === 'token-changed' ? 'token-changed' : 'address-changed',
    };
  }
  return { ok: true };
}

export type BridgeStatusGate = 'unverified' | 'unknown' | 'cap' | null;

/**
 * Gate an action on the issuer's live `/bridge/status` reconciliation.
 *
 * A probe failure or a broken invariant means the on-chain state is unknown:
 * the L1 payment and the ERC-20 transfer are both irreversible, so the screen
 * must refuse rather than let the issuer reject after the funds moved. A wrap
 * additionally needs known mint headroom: the contract cap can run out (or be
 * consumed by a concurrent admission) between loading the page and paying L1.
 */
export function bridgeStatusGate(input: {
  ok: boolean;
  probeError?: string;
  direction: BridgeDirection;
  amountRaw?: bigint | null;
  /** Remaining cumulative mint capacity; `null`/absent when unreadable. */
  wrapHeadroomRaw?: bigint | null;
}): BridgeStatusGate {
  if (input.probeError || !input.ok) return 'unverified';
  if (input.direction !== 'wrap') return null;
  if (input.wrapHeadroomRaw === null || input.wrapHeadroomRaw === undefined) return 'unknown';
  if (input.amountRaw !== null && input.amountRaw !== undefined && input.amountRaw > input.wrapHeadroomRaw) {
    return 'cap';
  }
  return null;
}

export type UnwrapReadinessReason =
  | 'unavailable'
  | 'paused'
  | 'wrong-network'
  | 'token-changed'
  | 'amount';

/**
 * Re-check an unwrap against a *fresh* `/assets` read, immediately before the
 * ERC-20 transfer and again after the approval sheet. The page may have been
 * open since before the issuer paused, rotated its Ethereum chain/contract or
 * changed the limits; sending BIG.eth on a chain the issuer does not watch is
 * unrecoverable from the app.
 *
 * `expectedToken`/`expectedChainId` are the values shown to the user and used
 * for the fee preview; a fresh row that differs means the approval no longer
 * describes the transfer.
 */
export function checkUnwrapReadiness(input: {
  amountRaw: bigint;
  expectedToken: string;
  expectedChainId: number;
  fresh: BigBridgeAsset | null;
}): { ok: true } | { ok: false; reason: UnwrapReadinessReason } {
  const { fresh } = input;
  if (!fresh || !fresh.unwrapReady) return { ok: false, reason: 'unavailable' };
  if (fresh.paused) return { ok: false, reason: 'paused' };
  if (fresh.chainId !== input.expectedChainId) return { ok: false, reason: 'wrong-network' };
  let token: string;
  try {
    token = requireAddress(fresh.evmToken);
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  if (token.toLowerCase() !== input.expectedToken.trim().toLowerCase()) {
    return { ok: false, reason: 'token-changed' };
  }
  if (input.amountRaw < fresh.minUnwrapRaw || input.amountRaw > fresh.maxUnwrapRaw) {
    return { ok: false, reason: 'amount' };
  }
  return { ok: true };
}

/** Exact L1 funding memo the issuer verifies; must match `redemptionMemo`. */
export function wrapMemo(assetId: string, amountRaw: string, account: string): string {
  return `wallet-redeem:v1:${assetId.trim().toLowerCase()}:${amountRaw}:${account.trim()}`;
}

/**
 * Human BIG amount for the confirm sheet and the pending-funding list.
 *
 * The form parses to smallest units (1 BIG = 1,000,000 raw). Showing that raw
 * value with a "BIG" label overstates a bridge transfer by 1,000,000×, so every
 * user-facing amount goes through this helper.
 */
export function bridgeDisplayAmount(raw: bigint, decimals = 6): string {
  return formatUnits(raw, decimals);
}

/** Full recipient address (never shortened) for a high-value review step. */
export function reviewAddress(value: string): string {
  try {
    return isAddress(value) ? requireAddress(value) : value.trim();
  } catch {
    return value.trim();
  }
}
