/**
 * USDT deposit bridge (Ethereum USDT -> the USDT token created on the L1 order
 * chain).
 *
 * This is the client half of the model `../vmproject` implements server-side
 * (`DepositBatchAction` + `CryptoTokenlist.BinanceETHPayADDRESS`): the user
 * sends USDT on Ethereum to an **issuer-controlled address**, the issuer then
 * pays the same amount of the L1-order USDT token from its own L1 wallet to the
 * user's L1 address.
 *
 * Two address models exist in the issuer, matching exchange practice:
 *  - `apiUrl` set: `GET <api>/deposit-address?account=<l1>` returns the user's
 *    **own** deposit address (HD-derived per user, like Binance) — crediting is
 *    then matched by that address, which is the only attribution key an ERC-20
 *    transfer carries (there is no memo).
 *  - no API: no address is offered. A static shared custody address cannot be
 *    attributed to an account and is never credited, so showing one would
 *    invite funds that are lost in custody.
 *
 * Status: `GET <api>/deposits?account=<l1>` ->
 *   `{ items: [{ hash, amount, status: 'pending'|'credited'|'failed' }] }`.
 */

import { device } from '@/storage';
import { requireAddress } from '@/lib/eth/address';
import { isL1Address } from '@/lib/l1Address';
import { fetchWithTimeout, type DeadlineResponse } from '@/lib/eth/http';
import {
  ISSUER_API_TOKEN,
  ISSUER_API_URL,
  ISSUER_DEPOSIT_ADDRESS,
  ISSUER_MIN_USDT,
} from '@/constants/app';

const KEY = ['eth', 'bridge'];

/**
 * An issuer HTTP failure with its status, so the deposit page can tell a
 * **configuration** error the user can fix in Settings (wrong path, missing or
 * revoked bearer token → 401/403/404) from a **transient** outage (5xx, network,
 * timeout) that only a Retry can help with.
 */
export class IssuerHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'IssuerHttpError';
  }
}

/**
 * The issuer answered, but with a payload the wallet refuses to use (for
 * example an invalid deposit address). Retrying the same request cannot fix it,
 * so the UI treats it as a configuration problem.
 */
export class IssuerResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IssuerResponseError';
  }
}

export interface BridgeSettings {
  /** Issuer status/address API (no trailing slash needed). */
  apiUrl: string;
  /**
   * Legacy shared custody address. Kept so an old configuration still parses,
   * but it is **not** a deposit destination: the issuer cannot attribute a
   * transfer to a shared ERC-20 address, so `getDepositAddress` never returns it.
   */
  issuerAddress: string;
  /** Minimum deposit in whole USDT (display units). */
  minUsdt: string;
  /** Bearer token when the issuer runs `AUTH_MODE=bearer`. */
  apiToken: string;
}

export interface DepositAddress {
  address: string;
  /** Present only when the issuer uses a shared address + memo. */
  memo?: string;
  /** ERC-20 contract the issuer watches for this rail (optional, per-user rails). */
  contract?: string;
  /** Chain label the issuer attributes the rail to (e.g. `ethereum`). */
  chain?: string;
  /** Human label of the issuer rail (e.g. `USDC (Ethereum)`). */
  label?: string;
  /** Where the address came from, for the UI hint. */
  source: 'api' | 'static';
}

export interface BridgeDeposit {
  hash: string;
  /** Display units, as returned by the issuer (fallback: raw wei string). */
  amount: string;
  status: 'pending' | 'credited' | 'failed' | 'refunded';
  creditedAt?: string;
  /** `unwrap` rows are paid back on L1; `deposit` rows are minted on L1. */
  kind?: string;
  /** L1 payout hash once the issuer paid an unwrap. */
  payoutHash?: string;
}

export function getBridgeSettings(): BridgeSettings {
  const raw = device.get(KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<BridgeSettings>;
      return {
        // A device override wins; otherwise the build-time default applies, so
        // the rail works on a fresh install without any user configuration.
        apiUrl: (typeof parsed.apiUrl === 'string' ? parsed.apiUrl.trim() : '') || ISSUER_API_URL,
        issuerAddress:
          (typeof parsed.issuerAddress === 'string' ? parsed.issuerAddress.trim() : '')
          || ISSUER_DEPOSIT_ADDRESS,
        minUsdt: (typeof parsed.minUsdt === 'string' ? parsed.minUsdt.trim() : '') || ISSUER_MIN_USDT,
        apiToken: (typeof parsed.apiToken === 'string' ? parsed.apiToken.trim() : '') || ISSUER_API_TOKEN,
      };
    } catch {
      /* fall through */
    }
  }
  return {
    apiUrl: ISSUER_API_URL,
    issuerAddress: ISSUER_DEPOSIT_ADDRESS,
    minUsdt: ISSUER_MIN_USDT,
    apiToken: ISSUER_API_TOKEN,
  };
}

export function setBridgeSettings(patch: Partial<BridgeSettings>): void {
  device.set(KEY, JSON.stringify({ ...getBridgeSettings(), ...patch }));
}

export function isBridgeConfigured(): boolean {
  const s = getBridgeSettings();
  // The API is what allocates a per-user address; a stored legacy address does
  // not make a deposit possible.
  return !!s.apiUrl;
}

function trimBase(url: string): string {
  return url.replace(/\/+$/, '');
}

function authHeaders(token: string): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

/**
 * Every issuer call sits on a screen's critical path (Home/Trade resolve the
 * issuer-backed quote there, the deposit page its address), so it must never
 * hang: a blackholed host would otherwise leave the market list or the address
 * spinner pending forever. Same pattern as `services/p2p.ts`; shorter, because
 * Home/Trade await this before they can show any market.
 *
 * The deadline must cover the **response body** too. `fetchWithTimeout` keeps
 * its timer armed after the headers arrive and races every `json()` read
 * against it, so a server that answers `200` and then stalls the body cannot
 * leave `res.json()` pending forever (a plain `AbortController` cleared once
 * `fetch()` resolved did exactly that).
 */
const ISSUER_TIMEOUT_MS = 10_000;

async function issuerFetch(url: string, init: RequestInit = {}): Promise<DeadlineResponse> {
  return fetchWithTimeout(url, init, ISSUER_TIMEOUT_MS);
}

/**
 * Deposit address for this account. Only the issuer API can attribute a
 * deposit (per-user address), so there is no static fallback: `null` means the
 * page must not offer a deposit.
 */
export async function getDepositAddress(
  account: string,
  assetId = 'usdt',
): Promise<DepositAddress | null> {
  const s = getBridgeSettings();
  if (s.apiUrl) {
    const res = await issuerFetch(
      `${trimBase(s.apiUrl)}/deposit-address?account=${encodeURIComponent(account)}`
        + `&assetId=${encodeURIComponent(assetId)}`,
      { headers: authHeaders(s.apiToken) }
    );
    if (!res.ok) {
      // Surface the issuer's reason (e.g. "static EVM deposits are not
      // creditable: enable per-user"), not just an HTTP status the user cannot
      // act on.
      let detail = '';
      try {
        const body = (await res.json()) as { error?: string };
        detail = typeof body.error === 'string' ? body.error.trim() : '';
      } catch {
        /* no JSON body */
      }
      throw new IssuerHttpError(res.status, detail || `Deposit address API HTTP ${res.status}`);
    }
    const body = (await res.json()) as {
      address?: string; memo?: string; contract?: string; chain?: string; label?: string;
    };
    if (body.address) {
      // Validate (and normalize to EIP-55) before the caller can render it as
      // a QR/copy target. A poisoned or malformed allocation must fail here,
      // not send funds to a string the user cannot verify.
      let address: string;
      try {
        address = requireAddress(body.address);
      } catch {
        throw new IssuerResponseError('Deposit address API returned an invalid address');
      }
      let contract: string | undefined;
      if (body.contract !== undefined) {
        try {
          contract = requireAddress(body.contract);
        } catch {
          throw new IssuerResponseError('Deposit address API returned an invalid token contract');
        }
      }
      return {
        address,
        memo: body.memo || undefined,
        ...(contract ? { contract } : {}),
        ...(typeof body.chain === 'string' && body.chain ? { chain: body.chain } : {}),
        ...(typeof body.label === 'string' && body.label ? { label: body.label } : {}),
        source: 'api',
      };
    }
    return null;
  }
  // No API: there is no per-user address, and the issuer no longer credits a
  // shared/static address (an ERC-20 transfer carries no memo, so it cannot
  // be attributed). Returning a static address here would show a QR and let
  // the user send USDT that is never credited — fail closed instead.
  return null;
}

/** Issuer-reported deposit status; an unconfigured API simply returns none. */
export async function getBridgeDeposits(
  account: string,
  assetId = 'usdt',
  chain?: string,
): Promise<BridgeDeposit[]> {
  const s = getBridgeSettings();
  if (!s.apiUrl) return [];
  const res = await issuerFetch(
    `${trimBase(s.apiUrl)}/deposits?account=${encodeURIComponent(account)}`
      + `&assetId=${encodeURIComponent(assetId)}`
      + (chain ? `&chain=${encodeURIComponent(chain)}` : ''),
    { headers: authHeaders(s.apiToken) }
  );
  if (!res.ok) throw new Error(`Deposit status API HTTP ${res.status}`);
  const body = (await res.json()) as { items?: BridgeDeposit[] };
  return (body.items ?? []).filter(
    (d): d is BridgeDeposit =>
      !!d && typeof d.hash === 'string' &&
      (d.status === 'pending' || d.status === 'credited' || d.status === 'failed'
        || d.status === 'refunded')
  ).map((d) => ({
    ...d,
    ...(typeof d.kind === 'string' ? { kind: d.kind } : {}),
    ...(typeof d.payoutHash === 'string' ? { payoutHash: d.payoutHash } : {}),
  }));
}

/** The issuer's bridge block for a 1:1 BIG <-> ERC-20 asset. */
export interface IssuerBridge {
  /** ERC-20 contract, validated as a 20-byte address. */
  evmToken: string;
  /** Base58 L1 custody address that receives wrap funding. */
  l1CustodyAddress: string;
  /** Ethereum chain id the issuer mints/monitors on. */
  chainId: number;
  minWrapRaw: string;
  maxWrapRaw: string;
  minUnwrapRaw: string;
  maxUnwrapRaw: string;
  l1FeeFloatRaw: string;
  paused: boolean;
  /** True only when the issuer can actually mint/settle (legacy aggregate). */
  ready: boolean;
  wrapReady: boolean;
  unwrapReady: boolean;
}

export interface IssuerAsset {
  assetId: string;
  symbol: string;
  decimals: number;
  /** L1 address the user must pay to redeem back to Ethereum. */
  redemptionAddress?: string;
  /** Canonical L1 token id that must be returned for a redemption. */
  l1TokenId?: string;
  /** Present for the bidirectional BIG bridge. */
  bridge?: IssuerBridge;
}

/**
 * The issuer's asset list, which publishes the L1 `redemptionAddress`.
 * A redemption is only accepted when the tokens actually returned on L1, so the
 * card needs this address to fund the intent.
 */
export async function getIssuerAssets(): Promise<IssuerAsset[]> {
  const s = getBridgeSettings();
  if (!s.apiUrl) return [];
  const res = await issuerFetch(`${trimBase(s.apiUrl)}/assets`, { headers: authHeaders(s.apiToken) });
  if (!res.ok) throw new Error(`Issuer assets API HTTP ${res.status}`);
  const body = (await res.json()) as { items?: IssuerAsset[] };
  const items: IssuerAsset[] = [];
  for (const a of body.items ?? []) {
    // The redeem card calls `.toLowerCase()` on the token id and parses the
    // address; a malformed row must be dropped here, not crash the screen.
    if (!a || typeof a.assetId !== 'string' || !a.assetId.trim()) continue;
    if (typeof a.symbol !== 'string' || !a.symbol.trim()) continue;
    if (
      typeof a.decimals !== 'number' ||
      !Number.isInteger(a.decimals) ||
      a.decimals < 0 ||
      a.decimals > 36
    ) continue;
    if (
      a.l1TokenId !== undefined &&
      (typeof a.l1TokenId !== 'string' || !a.l1TokenId.trim())
    ) continue;
    let redemptionAddress = a.redemptionAddress;
    if (redemptionAddress !== undefined) {
      // The issuer publishes the L1 funding address (base58) for a redemption,
      // not an EVM address. Accept both shapes but normalize an EVM one; a
      // malformed value must never become a payment target.
      const value = typeof redemptionAddress === 'string' ? redemptionAddress.trim() : '';
      if (/^0x/i.test(value)) {
        try {
          redemptionAddress = requireAddress(value);
        } catch {
          continue;
        }
      } else if (!/^[1-9A-HJ-NP-Za-km-z]{25,64}$/.test(value)) {
        continue;
      } else {
        redemptionAddress = value;
      }
    }
    let bridge: IssuerBridge | undefined;
    const rawBridge = (a as { bridge?: unknown }).bridge;
    if (rawBridge && typeof rawBridge === 'object') {
      try {
        bridge = parseIssuerBridge(rawBridge as Record<string, unknown>);
      } catch {
        // Never offer a half-valid evmToken/custody pair; the screen reports the
        // bridge as unavailable instead.
        bridge = undefined;
      }
    }
    items.push({
      assetId: a.assetId,
      symbol: a.symbol,
      decimals: a.decimals,
      ...(a.l1TokenId !== undefined ? { l1TokenId: a.l1TokenId } : {}),
      ...(redemptionAddress !== undefined ? { redemptionAddress } : {}),
      ...(bridge ? { bridge } : {}),
    });
  }
  return items;
}

function requireRawAmount(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new Error(`bridge.${name} must be a decimal string`);
  }
  return value;
}

function parseIssuerBridge(raw: Record<string, unknown>): IssuerBridge {
  const evmToken = requireAddress(typeof raw.evmToken === 'string' ? raw.evmToken : '');
  const l1CustodyAddress = typeof raw.l1CustodyAddress === 'string' ? raw.l1CustodyAddress.trim() : '';
  if (typeof raw.chainId !== 'number' || !Number.isSafeInteger(raw.chainId) || raw.chainId <= 0) {
    throw new Error('bridge.chainId must be a positive integer');
  }
  if (typeof raw.paused !== 'boolean') throw new Error('bridge.paused must be a boolean');
  const ready = raw.ready === true;
  // Issuers withhold the custody address while a wrap is paused/unready, so it
  // is only mandatory when the wrap direction is actually open. When it is
  // present it must still be a checksummed base58 L1 address: it is a payment
  // target, and an EVM address or a typo would send the user's BIG nowhere.
  const wrapOpen = raw.wrapReady === true && raw.paused !== true;
  if (l1CustodyAddress) {
    if (!isL1Address(l1CustodyAddress)) {
      throw new Error('bridge.l1CustodyAddress must be a base58 L1 address');
    }
  } else if (wrapOpen) {
    throw new Error('bridge.l1CustodyAddress is required while a wrap is open');
  }
  return {
    evmToken,
    l1CustodyAddress,
    chainId: raw.chainId,
    minWrapRaw: requireRawAmount(raw.minWrapRaw, 'minWrapRaw'),
    maxWrapRaw: requireRawAmount(raw.maxWrapRaw, 'maxWrapRaw'),
    minUnwrapRaw: requireRawAmount(raw.minUnwrapRaw, 'minUnwrapRaw'),
    maxUnwrapRaw: requireRawAmount(raw.maxUnwrapRaw, 'maxUnwrapRaw'),
    l1FeeFloatRaw: requireRawAmount(raw.l1FeeFloatRaw ?? '0', 'l1FeeFloatRaw'),
    paused: raw.paused,
    ready,
    wrapReady: typeof raw.wrapReady === 'boolean' ? raw.wrapReady : ready,
    unwrapReady: typeof raw.unwrapReady === 'boolean' ? raw.unwrapReady : ready,
  };
}

// ── USD on-ramp: bank references + hosted instant checkout ───────────────────

export interface DepositMethod {
  method: 'bank' | 'card' | 'google_pay' | 'apple_pay' | 'stripe';
  provider: 'bank' | 'stripe';
  instant: boolean;
  /** Smallest units of the L1 token (6 decimals). */
  minRaw: string;
  maxRaw: string;
  feeBps: number;
  /** Provider (Stripe) fee gross-up added on top and paid by the customer. */
  providerFeeBps: number;
  providerFeeFixedRaw: string;
}

export interface DepositIntent {
  reference: string;
  assetId: string;
  account: string;
  instructions?: string;
  expiresAt?: string;
}

export type PaymentIntentStatus =
  | 'created'
  | 'requires_action'
  | 'processing'
  | 'succeeded'
  | 'failed'
  | 'refunded'
  | 'disputed'
  | 'expired';

export interface PaymentIntent {
  intentId: string;
  account: string;
  assetId: string;
  provider: 'stripe';
  method: 'card' | 'google_pay' | 'apple_pay' | 'stripe';
  amountRaw: string;
  feeRaw: string;
  /** Provider (Stripe) processing fee added on top and paid by the customer. */
  providerFeeRaw?: string;
  /** Total charged by the provider (amountRaw + providerFeeRaw). */
  chargeRaw?: string;
  netRaw: string;
  currency: 'USD';
  status: PaymentIntentStatus;
  checkoutUrl?: string;
  operationId?: string;
  expiresAt?: string;
  error?: string;
}

async function issuerPost(path: string, body: unknown): Promise<DeadlineResponse> {
  const s = getBridgeSettings();
  if (!s.apiUrl) throw new IssuerHttpError(0, 'issuer is not configured');
  return issuerFetch(`${trimBase(s.apiUrl)}${path}`, {
    method: 'POST',
    headers: { ...authHeaders(s.apiToken), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function requireIssuerJson<T>(res: DeadlineResponse, what: string): Promise<T> {
  if (!res.ok) {
    let detail = '';
    try {
      const body = (await res.json()) as { error?: string };
      detail = typeof body.error === 'string' ? body.error.trim() : '';
    } catch {
      /* no JSON body */
    }
    throw new IssuerHttpError(res.status, detail || `${what} HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

/** Enabled deposit methods for an asset, including bank and instant rails. */
export async function getDepositMethods(assetId: string, account: string): Promise<DepositMethod[]> {
  const s = getBridgeSettings();
  if (!s.apiUrl) return [];
  const res = await issuerFetch(
    `${trimBase(s.apiUrl)}/payment-methods?assetId=${encodeURIComponent(assetId)}`
      + `&account=${encodeURIComponent(account)}`,
    { headers: authHeaders(s.apiToken) },
  );
  const body = await requireIssuerJson<{ methods?: unknown[] }>(res, 'payment methods');
  const out: DepositMethod[] = [];
  for (const row of body.methods ?? []) {
    if (!row || typeof row !== 'object') continue;
    const item = row as Record<string, unknown>;
    const method = typeof item.method === 'string' ? item.method : '';
    const provider = typeof item.provider === 'string' ? item.provider : '';
    if (!['bank', 'card', 'google_pay', 'apple_pay', 'stripe'].includes(method)) continue;
    if (!['bank', 'stripe'].includes(provider)) continue;
    if (typeof item.minRaw !== 'string' || typeof item.maxRaw !== 'string') continue;
    if (typeof item.feeBps !== 'number' || !Number.isSafeInteger(item.feeBps)) continue;
    const providerFeeBps =
      typeof item.providerFeeBps === 'number' &&
      Number.isSafeInteger(item.providerFeeBps) &&
      item.providerFeeBps >= 0 &&
      item.providerFeeBps < 10_000
        ? item.providerFeeBps
        : 0;
    const providerFeeFixedRaw =
      typeof item.providerFeeFixedRaw === 'string' &&
      /^\d+$/.test(item.providerFeeFixedRaw)
        ? item.providerFeeFixedRaw
        : '0';
    out.push({
      method: method as DepositMethod['method'],
      provider: provider as DepositMethod['provider'],
      instant: item.instant === true,
      minRaw: item.minRaw,
      maxRaw: item.maxRaw,
      feeBps: item.feeBps,
      providerFeeBps,
      providerFeeFixedRaw,
    });
  }
  return out;
}

/** Server-issued bank reference (one open reference per account/asset). */
export async function createDepositIntent(assetId: string, account: string): Promise<DepositIntent> {
  const res = await issuerPost('/deposit-intents', { assetId, account });
  return requireIssuerJson<DepositIntent>(res, 'deposit intent');
}

/** Create a hosted Stripe Checkout session (card, wallets, or generic Stripe). */
export async function createPaymentIntent(input: {
  assetId: string;
  account: string;
  amount: string;
  method: string;
  idempotencyKey?: string;
}): Promise<PaymentIntent> {
  const res = await issuerPost('/payment-intents', input);
  return requireIssuerJson<PaymentIntent>(res, 'payment intent');
}

export async function getPaymentIntent(id: string): Promise<PaymentIntent> {
  const s = getBridgeSettings();
  if (!s.apiUrl) throw new IssuerHttpError(0, 'issuer is not configured');
  const res = await issuerFetch(
    `${trimBase(s.apiUrl)}/payment-intents/${encodeURIComponent(id)}`,
    { headers: authHeaders(s.apiToken) },
  );
  return requireIssuerJson<PaymentIntent>(res, 'payment intent');
}
