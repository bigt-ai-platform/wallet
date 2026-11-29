/**
 * Issuer calls for the BIG <-> BIG.eth bridge.
 *
 * The issuer is the only source of the ERC-20 contract, the L1 custody address,
 * the min/max limits and the readiness/pause flags. A failed or malformed read
 * makes the bridge unavailable; the screen must never fall back to a hardcoded
 * address or token.
 */

import { fetchWithTimeout } from '@/lib/eth/http';
import { normalizeBigBridgeAsset, type BigBridgeAsset } from '@/lib/bigBridge';
import {
  getBridgeDeposits,
  getBridgeSettings,
  getDepositAddress,
  getIssuerAssets,
  type BridgeDeposit,
  type DepositAddress,
  type IssuerHttpError,
} from '@/services/ethBridge';

const TIMEOUT_MS = 10_000;

export interface BigBridgeStatus {
  assetId: string;
  reserveRaw: string;
  supplyRaw: string;
  onChainTotalSupply: string | null;
  /** ERC-20 held by the issuer's deposit/custody addresses. */
  erc20CustodyRaw: string | null;
  /** Wrap mints mined but not yet settled in the ledger. */
  pendingWrapRaw: string;
  /** Admitted wraps whose mint has not run yet. */
  admittedWrapRaw: string;
  /**
   * Every unsettled wrap the cumulative mint cap must still cover (includes a
   * `failed` wrap whose mint will be retried). Unlike `admittedWrapRaw`, this is
   * the exact input to `wrapHeadroomRaw`, so headroom and admission agree.
   */
  capReservingWrapRaw?: string;
  /** `min(configured, contract.cap())`; null when the probe did not report it. */
  effectiveSupplyCapRaw: string | null;
  /**
   * Remaining cumulative mint capacity (`effectiveCap - onChain - pending -
   * admitted`). `null` means the issuer could not read on-chain supply, so the
   * wallet must not offer a wrap.
   */
  wrapHeadroomRaw: string | null;
  /** ERC-20 in custody whose L1 payout has not settled yet. */
  pendingUnwrapRaw: string;
  l1CustodyBalanceRaw: string | null;
  /** Set when the issuer could not read on-chain state; the invariant is unknown. */
  probeError?: string;
  paused: boolean;
  invariant: {
    supplyMatches: boolean | null;
    supplyWithinFlight: boolean | null;
    custodyCovers: boolean | null;
    ok: boolean;
  };
  bridge: {
    evmToken: string | null;
    l1CustodyAddress: string;
    chainId: number;
    minWrapRaw: string;
    maxWrapRaw: string;
    minUnwrapRaw: string;
    maxUnwrapRaw: string;
    wrapReady: boolean;
    unwrapReady: boolean;
    paused: boolean;
  };
}

function trimBase(url: string): string {
  return url.replace(/\/+$/, '');
}

function headers(): Record<string, string> {
  const token = getBridgeSettings().apiToken;
  return token ? { authorization: `Bearer ${token}` } : {};
}

async function issuerGet(path: string): Promise<unknown> {
  const apiUrl = getBridgeSettings().apiUrl;
  if (!apiUrl) throw new Error('Issuer API URL is not configured');
  const res = await fetchWithTimeout(`${trimBase(apiUrl)}${path}`, { headers: headers() }, TIMEOUT_MS);
  if (!res.ok) throw new Error(`Issuer API HTTP ${res.status}`);
  return res.json();
}

/**
 * The BIG bridge asset from `/assets`, or `null` when the issuer does not offer
 * a usable bridge. `IssuerHttpError`/network errors are rethrown so the screen
 * can show a retry rather than silently presenting "paused".
 */
export async function getBigBridgeAsset(): Promise<BigBridgeAsset | null> {
  const assets = await getIssuerAssets();
  const raw = assets.find((asset) => asset.assetId === 'big' && asset.symbol === 'BIG')
    ?? assets.find((asset) => asset.assetId === 'big')
    ?? assets.find((asset) => asset.symbol === 'BIG' && !!asset.bridge);
  return normalizeBigBridgeAsset(raw);
}

function rawAmount(value: unknown): string | null {
  return typeof value === 'string' && /^\d+$/.test(value) ? value : null;
}

function nullableAmount(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  return rawAmount(value) ?? undefined;
}

function nullableBoolean(value: unknown): boolean | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * Validate every field the screen reads. A partial response used to reach
 * `status.invariant.ok` and throw during render; an invalid one now fails the
 * read, so the screen shows "unavailable" instead of crashing.
 */
function normalizeStatus(raw: unknown): BigBridgeStatus {
  if (!raw || typeof raw !== 'object') throw new Error('Issuer returned an invalid bridge status');
  const body = raw as Record<string, unknown>;
  if (typeof body.assetId !== 'string' || !body.assetId.trim()) {
    throw new Error('Issuer returned an invalid bridge status');
  }
  const reserveRaw = rawAmount(body.reserveRaw);
  const supplyRaw = rawAmount(body.supplyRaw);
  const pendingWrapRaw = rawAmount(body.pendingWrapRaw) ?? '0';
  // Older issuers do not report admitted/headroom capacity; absence is not a
  // malformed row, but the wrap gate treats unknown headroom as "do not send".
  const admittedWrapRaw = body.admittedWrapRaw === undefined
    ? '0'
    : rawAmount(body.admittedWrapRaw);
  const capReservingWrapRaw = body.capReservingWrapRaw === undefined
    ? undefined
    : rawAmount(body.capReservingWrapRaw);
  const effectiveSupplyCapRaw = nullableAmount(body.effectiveSupplyCapRaw);
  const wrapHeadroomRaw = nullableAmount(body.wrapHeadroomRaw);
  // Older issuers do not report in-flight unwraps; absence means zero.
  const pendingUnwrapRaw = body.pendingUnwrapRaw === undefined
    ? '0'
    : rawAmount(body.pendingUnwrapRaw);
  if (pendingUnwrapRaw === null || admittedWrapRaw === null
    || capReservingWrapRaw === null
    || effectiveSupplyCapRaw === undefined || wrapHeadroomRaw === undefined) {
    throw new Error('Issuer returned an invalid bridge status');
  }
  const probeError = typeof body.probeError === 'string' && body.probeError.trim()
    ? body.probeError.trim()
    : undefined;
  const onChainTotalSupply = nullableAmount(body.onChainTotalSupply);
  const erc20CustodyRaw = nullableAmount(body.erc20CustodyRaw);
  const l1CustodyBalanceRaw = nullableAmount(body.l1CustodyBalanceRaw);
  if (reserveRaw === null || supplyRaw === null
    || onChainTotalSupply === undefined || erc20CustodyRaw === undefined
    || l1CustodyBalanceRaw === undefined) {
    throw new Error('Issuer returned an invalid bridge status');
  }
  if (typeof body.paused !== 'boolean') throw new Error('Issuer returned an invalid bridge status');
  const invariant = body.invariant as Record<string, unknown> | undefined;
  if (!invariant || typeof invariant !== 'object') {
    throw new Error('Issuer returned an invalid bridge status');
  }
  const supplyMatches = nullableBoolean(invariant.supplyMatches);
  const supplyWithinFlight = nullableBoolean(invariant.supplyWithinFlight);
  const custodyCovers = nullableBoolean(invariant.custodyCovers);
  if (supplyMatches === undefined || supplyWithinFlight === undefined
    || custodyCovers === undefined || typeof invariant.ok !== 'boolean') {
    throw new Error('Issuer returned an invalid bridge status');
  }
  const bridge = body.bridge as Record<string, unknown> | undefined;
  if (!bridge || typeof bridge !== 'object') {
    throw new Error('Issuer returned an invalid bridge status');
  }
  const minWrapRaw = rawAmount(bridge.minWrapRaw);
  const maxWrapRaw = rawAmount(bridge.maxWrapRaw);
  const minUnwrapRaw = rawAmount(bridge.minUnwrapRaw);
  const maxUnwrapRaw = rawAmount(bridge.maxUnwrapRaw);
  const chainId = bridge.chainId;
  if (minWrapRaw === null || maxWrapRaw === null
    || minUnwrapRaw === null || maxUnwrapRaw === null
    || typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0
    || typeof bridge.wrapReady !== 'boolean' || typeof bridge.unwrapReady !== 'boolean'
    || typeof bridge.l1CustodyAddress !== 'string' || !bridge.l1CustodyAddress.trim()) {
    throw new Error('Issuer returned an invalid bridge status');
  }
  return {
    assetId: body.assetId,
    reserveRaw,
    supplyRaw,
    onChainTotalSupply,
    erc20CustodyRaw,
    pendingWrapRaw,
    admittedWrapRaw,
    ...(capReservingWrapRaw !== undefined ? { capReservingWrapRaw } : {}),
    effectiveSupplyCapRaw,
    wrapHeadroomRaw,
    pendingUnwrapRaw,
    l1CustodyBalanceRaw,
    ...(probeError ? { probeError } : {}),
    paused: body.paused,
    invariant: {
      supplyMatches,
      supplyWithinFlight,
      custodyCovers,
      // A response that reports a probe failure cannot also claim agreement,
      // whatever the boolean says.
      ok: invariant.ok && !probeError,
    },
    bridge: {
      evmToken: typeof bridge.evmToken === 'string' ? bridge.evmToken : null,
      l1CustodyAddress: bridge.l1CustodyAddress.trim(),
      chainId,
      minWrapRaw,
      maxWrapRaw,
      minUnwrapRaw,
      maxUnwrapRaw,
      wrapReady: bridge.wrapReady,
      unwrapReady: bridge.unwrapReady,
      paused: body.paused,
    },
  };
}

export async function getBigBridgeStatus(assetId = 'big'): Promise<BigBridgeStatus> {
  return normalizeStatus(await issuerGet(`/bridge/status?assetId=${encodeURIComponent(assetId)}`));
}

/** Per-user Ethereum address for an unwrap deposit. */
export async function getUnwrapDepositAddress(account: string): Promise<DepositAddress | null> {
  return getDepositAddress(account, 'big');
}

/** Wrap/unwrap history for the account (issuer-sourced). */
export async function getBigBridgeDeposits(account: string): Promise<BridgeDeposit[]> {
  return getBridgeDeposits(account, 'big');
}

export type { IssuerHttpError };
