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
import {
  ISSUER_API_TOKEN,
  ISSUER_API_URL,
  ISSUER_DEPOSIT_ADDRESS,
  ISSUER_MIN_USDT,
} from '@/constants/app';

const KEY = ['eth', 'bridge'];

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
  /** Where the address came from, for the UI hint. */
  source: 'api' | 'static';
}

export interface BridgeDeposit {
  hash: string;
  /** Display units, as returned by the issuer (fallback: raw wei string). */
  amount: string;
  status: 'pending' | 'credited' | 'failed';
  creditedAt?: string;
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
 */
const ISSUER_TIMEOUT_MS = 10_000;

async function issuerFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ISSUER_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (e) {
    if (controller.signal.aborted) throw new Error('issuer request timed out');
    throw e;
  } finally {
    clearTimeout(timer);
  }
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
      throw new Error(detail || `Deposit address API HTTP ${res.status}`);
    }
    const body = (await res.json()) as { address?: string; memo?: string };
    if (body.address) {
      // Validate (and normalize to EIP-55) before the caller can render it as
      // a QR/copy target. A poisoned or malformed allocation must fail here,
      // not send funds to a string the user cannot verify.
      const address = requireAddress(body.address);
      return { address, memo: body.memo || undefined, source: 'api' };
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
): Promise<BridgeDeposit[]> {
  const s = getBridgeSettings();
  if (!s.apiUrl) return [];
  const res = await issuerFetch(
    `${trimBase(s.apiUrl)}/deposits?account=${encodeURIComponent(account)}`
      + `&assetId=${encodeURIComponent(assetId)}`,
    { headers: authHeaders(s.apiToken) }
  );
  if (!res.ok) throw new Error(`Deposit status API HTTP ${res.status}`);
  const body = (await res.json()) as { items?: BridgeDeposit[] };
  return (body.items ?? []).filter(
    (d): d is BridgeDeposit =>
      !!d && typeof d.hash === 'string' &&
      (d.status === 'pending' || d.status === 'credited' || d.status === 'failed')
  );
}

export interface IssuerAsset {
  assetId: string;
  symbol: string;
  decimals: number;
  /** L1 address the user must pay to redeem back to Ethereum. */
  redemptionAddress?: string;
  /** Canonical L1 token id that must be returned for a redemption. */
  l1TokenId?: string;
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
  return (body.items ?? []).filter(
    (a): a is IssuerAsset =>
      !!a && typeof a.assetId === 'string' && typeof a.symbol === 'string'
  );
}
