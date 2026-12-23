/**
 * HTTP Service for Bigt-Ai API
 *
 * Handles all HTTP communication with Bigt-Ai network
 */

import { device } from '@/storage';
import {
  type ApiResponse,
  type GetBalancesResponse,
  type GetOutputsResponse,
  type GetTokensResponse,
  type GetMarketPricesResponse,
  type GetUserDataResponse,
  type GetTransactionStatusesResponse,
  type TransactionStatusInfo,
  ReqCmd,
  UserDataType,
  type WalletAccountItem,
  type UTXO,
  type TokenItem,
  type MarketPrice,
  type ContactInfo,
  type L1ChainConfig,
  type BridgeInfo,
  type OrderInfo,
  type OrderBookData,
  type OrderTickerData,
  type RecentTrade,
  type ChainNumberInfo,
  type OutputDetail,
} from '@/types/api';
import { PQKey, ECKey, Utils, MainNetParams, TestParams } from 'bigt-ai-ts';
import { decimalsFor, formatTokenAmount } from '@/lib/tokenformat';
import { collapseTokenEmissions } from '@/lib/tokenlist';
import { findExchangeToken as findExchangeTokenIn } from '@/lib/exchangeToken';
import { withSlash } from 'chain-discovery';
import { autoDiscoverEnabled, orderedBases, markDown, rememberPeer } from '@/services/discovery';
import {
  DEFAULT_L1_CHAINS_MAINNET,
  DEFAULT_L1_CHAINS_TESTNET,
  DEFAULT_L1_MAINNET_URL,
  DEFAULT_L1_TESTNET_URL,
  E2E_ALLOW_TESTNET,
  IS_DEV,
  IS_WEB_BROWSER,
  DEV_L0_URL,
  DEV_L1_URL,
  PROD_L0_URL,
  PROD_WEB_L0_BASE,
} from '@/constants/app';

/**
 * True when running as the static web export served over http(s) in
 * production (`npx expo export` sets __DEV__ = false). Native platforms have
 * no mixed-content or CORS restrictions, so they talk to the network hosts
 * directly; the browser build must go through the app origin.
 */
function isWebProd(): boolean {
  return !IS_DEV && IS_WEB_BROWSER;
}

/**
 * Default API endpoints.
 *
 * The L0 (main chain) server URL:
 *  - dev builds point at the local dev-server endpoints (dev.sh: L0 :24089,
 *    L1 :24086);
 *  - the production web build uses the same-origin reverse proxy base (/l0/
 *    — host Caddy from deploy/region.sh, fallback deploy/nginx.conf), because
 *    browsers can neither call the plain-http network seeds (mixed content)
 *    nor the https endpoints directly (no CORS headers);
 *  - native production builds use the https entry point of the production
 *    deployment (PROD_L0_URL, helper/prod/prod.sh), which has no CORS
 *    restrictions.
 *
 * The L1 (order match) chains carry no seed list of their own, so they use
 * the constants in constants/app.ts (same-origin /l1/ on web, PROD_L1_URL on
 * native; the legacy m.bigt-ai.org host is the JSF webapp, not the
 * JSON-RPC order API).
 */
function discoverL0Url(useTestnet: boolean): string {
  if (IS_DEV) {
    return DEV_L0_URL;
  }
  if (!useTestnet) {
    return isWebProd() ? PROD_WEB_L0_BASE : PROD_L0_URL;
  }
  // Testnet L0 is dev-only; keep the TestParams seeds (no public HTTPS entry).
  const seeds = TestParams.get().serverSeeds();
  if (seeds && seeds.length > 0) {
    return `http://${seeds[0].trim()}/`;
  }
  return '';
}

/** The default L1 order-match URL for the given network (local in dev). */
function defaultL1Url(useTestnet: boolean): string {
  if (IS_DEV) {
    return DEV_L1_URL;
  }
  return useTestnet ? DEFAULT_L1_TESTNET_URL : DEFAULT_L1_MAINNET_URL;
}

/**
 * Convert a hex string to a Uint8Array.
 */
function hexToBytes(hex: string): Uint8Array {
  if (hex.startsWith('0x')) hex = hex.slice(2);
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substr(i, 2), 16);
  }
  return bytes;
}

/**
 * Storage keys
 */
const STORAGE_KEYS = {
  SERVER_URL: ['settings', 'serverUrl'],
  L1_URL: ['settings', 'l1Url'],
  USE_TESTNET: ['settings', 'useTestnet'],
  L1_CHAINS: ['settings', 'l1Chains'],
  ACTIVE_L1: ['settings', 'activeL1Index'],
};

/**
 * Subscribers notified whenever the L1 chain configuration or the active L1
 * chain changes, so every screen can re-render from one source of truth.
 */
type L1Listener = () => void;
const l1Listeners = new Set<L1Listener>();

/**
 * HTTP Service class
 */
export class HttpService {
  private static instance: HttpService;

  private constructor() {
    // Testnet is no longer exposed in Settings. Migrate any stale flag left by
    // older builds so a production install cannot silently point at the empty
    // test order chain; development/e2e builds can still set it programmatically.
    if (!IS_DEV && !E2E_ALLOW_TESTNET && this.getUseTestnet()) this.setTestnet(false);
    if (E2E_ALLOW_TESTNET && typeof globalThis !== 'undefined') {
      (globalThis as { __bigtAiSetTestnet?: (value: boolean) => void })
        .__bigtAiSetTestnet = (value: boolean) => this.setTestnet(value);
    }
  }

  static getInstance(): HttpService {
    if (!HttpService.instance) {
      HttpService.instance = new HttpService();
    }
    return HttpService.instance;
  }

  /**
   * Whether testnet mode is switched on (settings 'useTestnet' flag).
   */
  getUseTestnet(): boolean {
    return device.get(STORAGE_KEYS.USE_TESTNET) === 'true';
  }

  /**
   * Get the current server URL
   */
  getServerUrl(): string {
    // Auto-select owns endpoint choice. A URL saved by an older build (or a
    // manual pin) must not keep overriding it, especially when it names a
    // testnet/dead host: the request layer would use that one base alone and
    // never fail over to the live mainnet set.
    if (autoDiscoverEnabled()) return this.getDefaultServerUrl();
    const savedUrl = device.get(STORAGE_KEYS.SERVER_URL);
    if (savedUrl) {
      // A saved testnet host outlives the removed toggle; never let it pin a
      // mainnet build to the empty test network.
      if (!this.getUseTestnet() && /(^|\.)testm\.bigt-ai\.org|testnet/i.test(savedUrl)) {
        return this.getDefaultServerUrl();
      }
      // Values saved by older builds may name the raw network seeds
      // (http://92.5.34.128:80/ etc.) — browsers block those (mixed content),
      // so ignore them and fall back to the current network default.
      const seeds = this.isWebProd()
        ? [MainNetParams.get().serverSeeds(), TestParams.get().serverSeeds()].flat().map((s) => `http://${s}`)
        : [];
      if (seeds.some((s) => savedUrl.startsWith(s))) {
        return this.getDefaultServerUrl();
      }
      return savedUrl;
    }

    return this.getDefaultServerUrl();
  }

  private isWebProd(): boolean {
    return !IS_DEV && IS_WEB_BROWSER;
  }

  /**
   * The network default L0 URL — discovered from the seeds for the currently
   * selected network. Ignored when a URL is explicitly saved in settings.
   */
  getDefaultServerUrl(): string {
    const useTestnet = device.get(STORAGE_KEYS.USE_TESTNET) === 'true';
    return discoverL0Url(useTestnet);
  }

  /**
   * Set the server URL
   */
  setServerUrl(url: string): void {
    device.set(STORAGE_KEYS.SERVER_URL, url);
  }

  /**
   * Get the L1 (Order Match) server URL — the ACTIVE chain's URL.
   */
  getL1Url(): string {
    const active = this.getActiveL1Chain();
    if (active?.url) {
      return active.url;
    }
    const savedUrl = device.get(STORAGE_KEYS.L1_URL);
    if (savedUrl) {
      return savedUrl;
    }
    const useTestnet = device.get(STORAGE_KEYS.USE_TESTNET) === 'true';
    return defaultL1Url(useTestnet);
  }

  /**
   * The on-chain id of the currently active L1 chain (single source of truth
   * for all screens). Falls back to the first configured chain; returns ''
   * when none are configured.
   */
  getActiveL1ChainId(): string {
    const chains = this.getL1Chains();
    if (chains.length === 0) return '';
    const activeId = (device.get(STORAGE_KEYS.ACTIVE_L1) ?? '').trim();
    if (!activeId) return chains[0].chainId;
    // Migration: an older build stored a numeric index here.
    if (/^\d+$/.test(activeId)) {
      const oldIdx = Math.min(Math.max(Number(activeId), 0), chains.length - 1);
      return chains[oldIdx].chainId;
    }
    return chains.some((c) => c.chainId === activeId) ? activeId : chains[0].chainId;
  }

  /**
   * Set the active L1 chain by on-chain id and notify subscribers.
   */
  setActiveL1ChainId(chainId: string): void {
    device.set(STORAGE_KEYS.ACTIVE_L1, chainId);
    this.notifyL1Change();
  }

  /**
   * The currently active L1 chain config (or null when none configured).
   */
  getActiveL1Chain(): L1ChainConfig | null {
    const chains = this.getL1Chains();
    const id = this.getActiveL1ChainId();
    return chains.find((c) => c.chainId === id) ?? null;
  }

  /**
   * Subscribe to L1 chain config / active-chain changes.
   * Returns an unsubscribe function.
   */
  subscribeL1Change(listener: L1Listener): () => void {
    l1Listeners.add(listener);
    return () => l1Listeners.delete(listener);
  }

  private notifyL1Change(): void {
    for (const fn of Array.from(l1Listeners)) {
      try { fn(); } catch { /* listener errors must not break others */ }
    }
  }

  /**
   * Set the L1 (Order Match) server URL
   */
  setL1Url(url: string): void {
    device.set(STORAGE_KEYS.L1_URL, url);
  }

  /**
   * Set testnet mode — resets the L0 URL AND swaps the L1 chain set to the
   * matching network defaults, so the layer display always follows network.
   */
  setTestnet(useTestnet: boolean): void {
    device.set(STORAGE_KEYS.USE_TESTNET, useTestnet.toString());
    this.setL1Chains(useTestnet ? DEFAULT_L1_CHAINS_TESTNET.slice() : DEFAULT_L1_CHAINS_MAINNET.slice());
    const defaults = useTestnet ? DEFAULT_L1_CHAINS_TESTNET : DEFAULT_L1_CHAINS_MAINNET;
    this.setActiveL1ChainId(defaults[0].chainId);
    this.notifyL1Change();
  }

  /**
   * Legacy L1 chain URLs saved by older builds. The legacy `m.bigt-ai.org`
   * host serves the JSF webapp, not the order API, and raw-network seeds are
   * equally unreachable from the browser — replace both with the current
   * mainnet default (/l1/ on web, the public order node on native).
   */
  private normalizeLegacyL1Url(url: string): string {
    if (!url) return url;
    const useTestnet = device.get(STORAGE_KEYS.USE_TESTNET) === 'true';
    if (useTestnet) return url;
    if (/^https?:\/\/m\.bigt-ai\.org\/?$/.test(url)) return defaultL1Url(false);
    if (/^https?:\/\/testm\.bigt-ai\.org\/?$/i.test(url)
        || /(^|\.)testm\.bigt-ai\.org|testnet/i.test(url)) return defaultL1Url(false);
    const seeds = MainNetParams.get().serverSeeds().map((s) => `http://${s}`);
    if (seeds.some((s) => url.startsWith(s))) return defaultL1Url(false);
    return url;
  }

  /**
   * Get all configured L1 chains. Older configs saved without a chainId are
   * back-filled on read so every chain is keyable by its unique on-chain id;
   * configs still pinned to the legacy JSF host are migrated to the current
   * mainnet default (/l1/ on web, the public order node on native).
   *
   * With nothing stored the network defaults are used, keeping a saved order
   * URL for `ordermatch`. Prediction markets live on that chain, so there is
   * no separate prediction row to resolve.
   */
  getL1Chains(): L1ChainConfig[] {
    const stored = device.get(STORAGE_KEYS.L1_CHAINS);
    if (stored) {
      try {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed) && parsed.length > 0) {
          // `prediction` was a separate L1 node until prediction markets were
          // merged into l1-order (blockchain 20d1ef204). Drop the retired row
          // from stored configs; prediction now talks to `ordermatch`.
          const filtered = parsed.filter((c: any) => c?.chainId !== 'prediction');
          if (filtered.length === 0) throw new Error('only retired chains configured');
          return filtered.map((c: any, i: number) => {
            const chainId = typeof c?.chainId === 'string' && c.chainId
              ? c.chainId
              : (i === 0 ? 'ordermatch' : `chain-${i}`);
            const url = this.normalizeLegacyL1Url(c?.url || '');
            return {
              chainId,
              name: c?.name || '',
              url,
            };
          });
        }
      } catch { /* fall through */ }
    }
    const savedUrl = device.get(STORAGE_KEYS.L1_URL);
    const useTestnet = device.get(STORAGE_KEYS.USE_TESTNET) === 'true';
    const singleUrl = this.normalizeLegacyL1Url(savedUrl || defaultL1Url(useTestnet));
    const defaults = useTestnet ? DEFAULT_L1_CHAINS_TESTNET : DEFAULT_L1_CHAINS_MAINNET;
    // Name the order chain after its configured network ("Main"/"Test"/"Local")
    // instead of the old meaningless "Default"; the layer screens further name
    // it by role ("L1-order") — see lib/layerLabel.
    const orderDefault = defaults.find((c) => c.chainId === 'ordermatch');
    return [
      { chainId: 'ordermatch', name: orderDefault?.name ?? 'order', url: singleUrl },
      ...defaults
        .filter((c) => c.chainId !== 'ordermatch')
        .map((c) => ({ chainId: c.chainId, name: c.name, url: c.url })),
    ];
  }

  /**
   * Save all L1 chains
   */
  setL1Chains(chains: L1ChainConfig[]): void {
    device.set(STORAGE_KEYS.L1_CHAINS, JSON.stringify(chains));
    this.notifyL1Change();
  }

  /**
   * Add a new L1 chain. chainId must be a non-empty, unique on-chain id
   * ('0' is reserved for Layer 0/settlement). Returns a machine error code
   * ('chainIdEmpty' | 'chainIdReserved' | 'chainIdExists') or null on success.
   */
  addL1Chain(chainId: string, name: string, url: string): string | null {
    const id = chainId.trim();
    if (!id) return 'chainIdEmpty';
    if (id === '0') return 'chainIdReserved';
    const chains = this.getL1Chains();
    if (chains.some((c) => c.chainId === id)) return 'chainIdExists';
    chains.push({ chainId: id, name: name.trim(), url: url.trim() });
    this.setL1Chains(chains);
    this.notifyL1Change();
    return null;
  }

  /**
   * Remove an L1 chain by index
   */
  removeL1Chain(index: number): void {
    const chains = this.getL1Chains();
    if (index < 0 || index >= chains.length) return;
    const removed = chains[index];
    chains.splice(index, 1);
    this.setL1Chains(chains);
    // If the removed chain was the active one, fall back to the first remaining.
    if (removed.chainId === this.getActiveL1ChainId()) {
      this.setActiveL1ChainId(chains.length > 0 ? chains[0].chainId : '');
    }
    this.notifyL1Change();
  }

  /**
   * Update an L1 chain at index. chainId must stay non-empty and unique among
   * the other chains ('0' is reserved for Layer 0/settlement). Returns a
   * machine error code or null on success.
   */
  updateL1Chain(index: number, chainId: string, name: string, url: string): string | null {
    const chains = this.getL1Chains();
    if (index < 0 || index >= chains.length) return 'chainNotFound';
    const id = chainId.trim();
    if (!id) return 'chainIdEmpty';
    if (id === '0') return 'chainIdReserved';
    if (chains.some((c, i) => i !== index && c.chainId === id)) return 'chainIdExists';
    const wasActive = chains[index].chainId === this.getActiveL1ChainId();
    chains[index] = { chainId: id, name: name.trim(), url: url.trim() };
    this.setL1Chains(chains);
    if (wasActive) {
      device.set(STORAGE_KEYS.ACTIVE_L1, id);
    }
    this.notifyL1Change();
    return null;
  }

  /**
   * Ordered L0 candidates for callers that build their own request (raw
   * transaction broadcast): user-pinned URL first, then the discovered ranking.
   */
  l0Bases(): string[] {
    return orderedBases('l0', this.getServerUrl());
  }

  /**
   * Ordered L1 candidates for a chain URL (defaults to the active chain). Used
   * by SDK-submitted order/payment transactions so they target the freshest
   * order node rather than a fixed host.
   */
  l1Bases(preferred?: string): string[] {
    return orderedBases('l1', preferred ?? this.getL1Url());
  }

  /** Demote a base that just failed (used by the raw broadcast path). */
  reportDown(role: 'l0' | 'l1', base: string): void {
    markDown(role, base);
  }

  /**
   * Make HTTP request. Without an explicit `baseUrl` the request fails over
   * across the discovered L0 candidates; with one it is a single attempt at
   * that base (L1 chains / caller-pinned URLs).
   */
  async request<T>(
    endpoint: string,
    method: 'GET' | 'POST' = 'POST',
    body?: any,
    baseUrl?: string
  ): Promise<ApiResponse<T>> {
    if (baseUrl) return this.requestBase<T>(baseUrl, endpoint, method, body);
    return this.requestBases<T>(orderedBases('l0', this.getServerUrl()), 'l0', endpoint, method, body);
  }

  /** Try each base in order; the first success wins, failures are demoted. */
  private async requestBases<T>(
    bases: string[],
    role: 'l0' | 'l1',
    endpoint: string,
    method: 'GET' | 'POST',
    body?: any
  ): Promise<ApiResponse<T>> {
    let last: ApiResponse<T> = { success: false, error: 'Unknown error' };
    for (const base of bases) {
      const r = await this.requestBase<T>(base, endpoint, method, body);
      if (r.success) {
        rememberPeer(role, base);
        return r;
      }
      last = r;
      markDown(role, base);
    }
    return last;
  }

  private async requestBase<T>(
    base: string,
    endpoint: string,
    method: 'GET' | 'POST',
    body?: any
  ): Promise<ApiResponse<T>> {
    try {
      // Base URLs may be configured without a trailing slash (settings input,
      // L1 chain URL, defaults) — normalize so `${base}${endpoint}` is valid.
      const url = `${withSlash(base)}${endpoint}`;

      const options: RequestInit = {
        method,
        headers: {
          'Content-Type': 'application/json',
        },
      };

      if (body && method === 'POST') {
        options.body = JSON.stringify(body);
      }

      console.log(`[HTTP] ${method} ${url}`);

      const response = await fetch(url, options);

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const data = await response.json();

      return {
        success: true,
        data,
      };
    } catch (error) {
      console.error('[HTTP] Request failed:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Get account balances. The Java server's getBalances expects a JSON array
   * of hex pubkey hashes (not an address), so the wallet's private key is
   * required to derive the pubkey hash.
   */
  async getBalances(privateKeyHex: string, keyType?: 'PQ' | 'EC'): Promise<ApiResponse<WalletAccountItem[]>> {
    const items = await this.fetchAccountBalances(privateKeyHex, undefined, keyType);
    return { success: true, data: items };
  }

  /**
   * Balances across **every key** of a multi-key wallet, merged by token:
   * a legacy EC key and a new PQ key can both hold funds, and the send form
   * must see the total it can spend.
   */
  async getBalancesForKeys(
    keys: Array<{ privateKeyHex: string; keyType?: 'PQ' | 'EC' }>
  ): Promise<ApiResponse<WalletAccountItem[]>> {
    return this.getBalancesForKeysOn(undefined, keys);
  }

  /**
   * Same as {@link getBalancesForKeys} but against one chain URL (e.g. an L1
   * order chain), so multi-key wallets see L1 funds held on any key.
   */
  async getBalancesForKeysOn(
    baseUrl: string | undefined,
    keys: Array<{ privateKeyHex: string; keyType?: 'PQ' | 'EC' }>
  ): Promise<ApiResponse<WalletAccountItem[]>> {
    const merged = new Map<string, WalletAccountItem>();
    for (const key of keys) {
      const items = await this.fetchAccountBalances(key.privateKeyHex, baseUrl, key.keyType);
      for (const item of items) {
        const raw = BigInt(item.raw ?? '0');
        const current = merged.get(item.tokenid);
        if (!current) {
          merged.set(item.tokenid, { ...item });
          continue;
        }
        const total = BigInt(current.raw ?? '0') + raw;
        current.raw = total.toString();
        current.balance = formatTokenAmount(total, current.decimals);
        current.confirmedBalance = current.balance;
      }
    }
    return { success: true, data: Array.from(merged.values()) };
  }

  /**
   * Get account balances from a specific chain URL (e.g. an L1 order chain),
   * not just the default L0 server.
   */
  async getBalancesOn(baseUrl: string, privateKeyHex: string, keyType?: 'PQ' | 'EC'): Promise<ApiResponse<WalletAccountItem[]>> {
    const items = await this.fetchAccountBalances(privateKeyHex, baseUrl, keyType);
    return { success: true, data: items };
  }

  /**
   * Fetch L0 bridge info (vault script + active flag) for the peg-in flow.
   */
  async getBridgeInfo(): Promise<ApiResponse<BridgeInfo>> {
    const response = await this.request<any>(ReqCmd.GetBridgeInfo, 'POST', {});
    if (!response.success || !response.data) {
      return { success: false, error: 'Failed to fetch bridge info' };
    }
    return {
      success: true,
      data: {
        active: !!response.data.active,
        vaultAddress: response.data.vaultAddress || '',
        vaultScriptHex: response.data.vaultScriptHex || '',
      },
    };
  }

  /**
   * Hex pubKeyHash the server indexes outputs/balances under. Legacy EC
   * (secp256k1) wallets from an old .wallet import hold their funds under the
   * ECKey hash160 — deriving a PQKey from those bytes throws or yields the
   * wrong hash, so the key type must be respected.
   */
  private pubKeyHashHex(privateKeyHex: string, keyType?: 'PQ' | 'EC'): string {
    const raw = hexToBytes(privateKeyHex);
    if (keyType === 'EC') {
      return Utils.HEX.encode(ECKey.fromPrivate(raw, true).getPubKeyHash());
    }
    const pqKey = PQKey.fromPrivateKey(raw);
    return Utils.HEX.encode(pqKey.getPubKeyHash());
  }

  private async fetchAccountBalances(privateKeyHex: string, baseUrl?: string, keyType?: 'PQ' | 'EC'): Promise<WalletAccountItem[]> {
    const pubKeyHash = this.pubKeyHashHex(privateKeyHex, keyType);
    const response = await this.request<any>(ReqCmd.GetBalances, 'POST', [pubKeyHash], baseUrl);
    if (!response.success || !response.data) return [];
    const balances: any[] = response.data.balance || [];
    const tokennames: Record<string, any> = response.data.tokennames || {};
    return balances.map((c: any) => {
      const tokenid: string = c.tokenHex || c.tokenid || 'bc';
      const token = tokennames[tokenid] || {};
      // Token metadata decimals (bc = BIGT_AI_DECIMAL) — Java formats
      // balances with the token's own decimals, never a hardcoded 8.
      const decimals = decimalsFor(tokenid, token.decimals);
      const raw = BigInt(c.value || 0);
      const human = formatTokenAmount(raw, decimals);
      return {
        tokenid,
        tokenname: token.tokenname || (tokenid === 'bc' ? 'BIG' : tokenid),
        balance: human,
        confirmedBalance: human,
        unconfirmedBalance: '0',
        decimals,
        raw: raw.toString(),
      };
    });
  }

  /**
   * Get UTXOs for a wallet. The Java server's getOutputs expects a JSON array
   * of hex pubkey hashes (not an address).
   */
  async getOutputs(privateKeyHex: string, keyType?: 'PQ' | 'EC'): Promise<ApiResponse<UTXO[]>> {
    const pubKeyHash = this.pubKeyHashHex(privateKeyHex, keyType);
    const response = await this.request<any>(ReqCmd.GetOutputs, 'POST', [pubKeyHash]);
    if (response.success && response.data) {
      return {
        success: true,
        data: (response.data.outputs || []) as UTXO[],
      };
    }

    // Return a properly typed failure response
    return {
      success: false,
      error: response.error || 'Failed to get outputs',
    } as ApiResponse<UTXO[]>;
  }

  /**
   * Get UTXO history for an address with optional from/to date filter.
   * starttime/endtime are epoch seconds. Filters by toaddress when provided.
   */
  async getOutputsHistory(params: {
    address?: string;
    toAddress?: string;
    fromTime?: number;
    toTime?: number;
    baseUrl?: string;
  }): Promise<ApiResponse<UTXO[]>> {
    const response = await this.request<GetOutputsResponse>(
      ReqCmd.GetOutputsHistory,
      'POST',
      {
        fromaddress: params.address || '',
        toaddress: params.toAddress || '',
        starttime: params.fromTime ?? null,
        endtime: params.toTime ?? null,
      },
      params.baseUrl
    );
    if (response.success && response.data) {
      return { success: true, data: response.data.outputs };
    }
    return {
      success: false,
      error: response.error || 'Failed to get outputs history',
    } as ApiResponse<UTXO[]>;
  }

  /**
   * Every open (unspent) output of one token (`outputsOfTokenid`). The server
   * has no rich-list query, so the public balance page sums these per address
   * itself (Java `WalletService.searchTotalNoSave`). `bc` is the base token.
   */
  async getOpenOutputsOfToken(tokenid: string, baseUrl?: string): Promise<ApiResponse<UTXO[]>> {
    const pageCount = 2000;
    const maxPages = 1000;
    const outputs: UTXO[] = [];
    let offset = 0;
    for (let page = 0; page < maxPages; page++) {
      const response = await this.request<GetOutputsResponse>(
        ReqCmd.OutputsOfTokenid,
        'POST',
        { tokenid, offset, count: pageCount },
        baseUrl
      );
      if (!response.success || !response.data) {
        return {
          success: false,
          error: response.error || 'Failed to get token outputs',
        } as ApiResponse<UTXO[]>;
      }
      const pageOutputs = response.data.outputs || [];
      outputs.push(...pageOutputs);
      if (!response.data.hasMore) {
        return { success: true, data: outputs };
      }
      const nextOffset = Number(response.data.nextOffset);
      if (
        !Number.isFinite(nextOffset) ||
        nextOffset <= offset ||
        pageOutputs.length === 0
      ) {
        return {
          success: false,
          error: 'Invalid paging response for token outputs',
        } as ApiResponse<UTXO[]>;
      }
      offset = nextOffset;
    }
    return {
      success: false,
      error: 'Too many token output pages',
    } as ApiResponse<UTXO[]>;
  }

  /**
   * Get the chain's justified/finalized Casper checkpoints (finalizedChainLength
   * is used to mark UTXOs as finalized on the balance screen).
   */
  async getChainNumber(baseUrl?: string): Promise<ApiResponse<ChainNumberInfo>> {
    return this.request<ChainNumberInfo>(ReqCmd.GetChainNumber, 'POST', {}, baseUrl);
  }

  /**
   * Fetch one output's detail + its containing block info (balance "… for more").
   * `hex` is "blockHashHex:outputIndex" (same format as getOutputByKey).
   */
  async getOutputDetail(hex: string, baseUrl?: string): Promise<ApiResponse<OutputDetail>> {
    return this.request<OutputDetail>(ReqCmd.GetOutputDetail, 'POST', { hex }, baseUrl);
  }

  /**
   * Block explorer: the chain's latest blocks (`findBlockEvaluation`).
   * `lastNum` caps the list (Java's page defaults to 50). Returns the raw
   * evaluation rows (normalize with lib/blockinfo toBlockRow).
   */
  async findBlockEvaluations(lastNum: number, baseUrl?: string): Promise<ApiResponse<any[]>> {
    const response = await this.request<any>(
      ReqCmd.FindBlockEvaluation,
      'POST',
      { lastestAmount: String(lastNum) },
      baseUrl
    );
    if (response.success && response.data) {
      return { success: true, data: response.data.evaluations || [] };
    }
    return {
      success: false,
      error: response.error || 'Failed to find blocks',
    } as ApiResponse<any[]>;
  }

  /**
   * Block explorer: look up blocks by their hashes
   * (`searchBlockByBlockHashs`).
   */
  async searchBlockByHashs(blockhashs: string[], baseUrl?: string): Promise<ApiResponse<any[]>> {
    const response = await this.request<any>(
      ReqCmd.SearchBlockByBlockHashs,
      'POST',
      { blockhashs },
      baseUrl
    );
    if (response.success && response.data) {
      return { success: true, data: response.data.evaluations || [] };
    }
    return {
      success: false,
      error: response.error || 'Failed to search blocks',
    } as ApiResponse<any[]>;
  }

  /**
   * Block explorer: raw serialized block of one hash (`getBlockByHash`
   * answers { dataHex }) for client-side decoding — the app turns it into a
   * full block dump like Java's block2string dialog.
   */
  async getBlockDataHex(hashHex: string, baseUrl?: string): Promise<ApiResponse<string>> {
    const response = await this.request<{ dataHex?: string }>(
      ReqCmd.GetBlockByHash,
      'POST',
      { hashHex },
      baseUrl
    );
    if (response.success && response.data?.dataHex) {
      return { success: true, data: response.data.dataHex };
    }
    return {
      success: false,
      error: response.error || 'Failed to get block',
    } as ApiResponse<string>;
  }

  /**
   * Get the on-chain lifecycle status of a single transaction
   */
  async getTransactionStatus(txHash: string): Promise<ApiResponse<TransactionStatusInfo>> {
    const response = await this.request<TransactionStatusInfo>(
      ReqCmd.GetTransactionStatus,
      'POST',
      { txHash }
    );

    if (response.success && response.data) {
      return { success: true, data: response.data };
    }
    return {
      success: false,
      error: response.error || 'Failed to get transaction status',
    } as ApiResponse<TransactionStatusInfo>;
  }

  /**
   * Get the on-chain lifecycle status of a single transaction on a specific
   * chain (L1 order chains inherit the endpoint from BaseDispatcherController).
   */
  async getTransactionStatusOnChain(
    txHash: string,
    baseUrl: string
  ): Promise<ApiResponse<TransactionStatusInfo>> {
    const response = await this.request<TransactionStatusInfo>(
      ReqCmd.GetTransactionStatus,
      'POST',
      { txHash },
      baseUrl
    );

    if (response.success && response.data) {
      return { success: true, data: response.data };
    }
    return {
      success: false,
      error: response.error || 'Failed to get transaction status',
    } as ApiResponse<TransactionStatusInfo>;
  }

  /**
   * Get transaction lifecycle statuses for all transactions of an address
   */
  async getTransactionsStatusByAddress(address: string): Promise<ApiResponse<TransactionStatusInfo[]>> {
    const response = await this.request<GetTransactionStatusesResponse>(
      ReqCmd.GetTransactionsStatusByAddress,
      'POST',
      { address }
    );

    if (response.success && response.data) {
      return {
        success: true,
        data: response.data.transactions || [],
      };
    }
    return {
      success: false,
      error: response.error || 'Failed to get transaction statuses',
    } as ApiResponse<TransactionStatusInfo[]>;
  }

  /**
   * Get all available tokens.
   *
   * `searchTokens` returns one record per *emission* (the same `tokenid` again
   * with an incremented `tokenindex`) plus an `amountMap` holding the total
   * supply per `tokenid` (Java `getTokenAmountMap` sums the emission amounts).
   * Collapse the records to one row per token carrying that sum, so the UI never
   * lists the same token several times.
   */
  async getTokensItemList(): Promise<ApiResponse<TokenItem[]>> {
    // The L0 server exposes the confirmed-token list via `searchTokens` (empty
    // name returns all tokens); there is no `getTokensItemList` ReqCmd.
    const response = await this.request<GetTokensResponse>(
      'searchTokens',
      'POST',
      { name: '' },
    );

    if (!response.success || !response.data) {
      return {
        success: false,
        error: response.error || 'Failed to get tokens list',
      } as ApiResponse<TokenItem[]>;
    }

    const { tokens = [], amountMap = {} } = response.data;
    // One row per token, supply summed over its emissions (see the helper).
    return { success: true, data: collapseTokenEmissions(tokens, amountMap) };
  }

  /**
   * Get user's tokens with balances
   */
  async getMyValidTokenItemList(privateKeyHex: string): Promise<ApiResponse<WalletAccountItem[]>> {
    const items = await this.fetchAccountBalances(privateKeyHex);
    return {
      success: true,
      data: items,
    };
  }

  /**
   * Get market prices
   */
  async getMarketPrices(): Promise<ApiResponse<MarketPrice[]>> {
    const response = await this.request<GetMarketPricesResponse>(
      'getMarketPrices',
      'POST'
    );

    if (response.success && response.data) {
      return {
        success: true,
        data: response.data.prices,
      };
    }

    // Return a properly typed failure response
    return {
      success: false,
      error: response.error || 'Failed to get market prices',
    } as ApiResponse<MarketPrice[]>;
  }

  /**
   * Make HTTP request to the L1 (Order Match) server
   */
  async requestL1<T>(
    endpoint: string,
    method: 'GET' | 'POST' = 'POST',
    body?: any,
  ): Promise<ApiResponse<T>> {
    return this.requestBases(orderedBases('l1', this.getL1Url()), 'l1', endpoint, method, body);
  }

  /**
   * Make HTTP request to a specific L1 chain by index
   */
  async requestL1ByIndex<T>(
    index: number,
    endpoint: string,
    method: 'GET' | 'POST' = 'POST',
    body?: any,
  ): Promise<ApiResponse<T>> {
    const chains = this.getL1Chains();
    if (index < 0 || index >= chains.length) {
      return { success: false, error: 'L1 chain not found' };
    }
    return this.requestL1OnChain(chains[index], endpoint, method, body);
  }

  /**
   * Make HTTP request to a specific L1 chain by on-chain id
   */
  async requestL1ByChainId<T>(
    chainId: string,
    endpoint: string,
    method: 'GET' | 'POST' = 'POST',
    body?: any,
  ): Promise<ApiResponse<T>> {
    const chain = this.getL1Chains().find((c) => c.chainId === chainId);
    if (!chain) {
      return { success: false, error: 'L1 chain not found' };
    }
    return this.requestL1OnChain(chain, endpoint, method, body);
  }

  /**
   * Route one request to one configured chain. Only the ORDER chain joins the
   * shared l1 failover pool (probe ranking, learned peers, demotion): every
   * other chain is a DIFFERENT node on a different chain (prediction), so it is
   * called directly. Otherwise its base would be learned into the order
   * candidate set and — being a longer chain — rank first for order traffic,
   * putting a failed round-trip in front of every trade.
   */
  private async requestL1OnChain<T>(
    chain: L1ChainConfig,
    endpoint: string,
    method: 'GET' | 'POST' = 'POST',
    body?: any,
  ): Promise<ApiResponse<T>> {
    if (!chain.url) return { success: false, error: 'L1 chain has no URL' };
    if (chain.chainId === 'ordermatch') {
      return this.requestBases(orderedBases('l1', chain.url), 'l1', endpoint, method, body);
    }
    return this.requestBase<T>(chain.url, endpoint, method, body);
  }

  /**
   * Get orders for given token IDs (L1)
   */
  async getOrders(tokenids: string[], baseToken?: string): Promise<ApiResponse<any>> {
    const response = await this.requestL1<any>('getOrders', 'POST', { tokenids, basetoken: baseToken || '' });
    if (response.success && response.data) return { success: true, data: response.data };
    return { success: false, error: response.error || 'Failed to get orders' } as ApiResponse<any>;
  }

  /**
   * Get open orders for an address on the L1 order chain
   */
  /**
   * Orders of **every** wallet address, merged and deduplicated by order id.
   * L1 indexes an order under the address that placed it, so a dual-key wallet
   * must ask for each key (orders placed before a key upgrade stay visible).
   */
  async getOrdersByAddresses(addresses: string[]): Promise<ApiResponse<OrderInfo[]>> {
    const seen = new Map<string, OrderInfo>();
    let lastError = '';
    for (const address of Array.from(new Set(addresses.filter(Boolean)))) {
      const res = await this.getOrdersByAddress(address);
      if (res.success && res.data) {
        for (const order of res.data) {
          const id = order.blockHashHex || JSON.stringify(order);
          if (!seen.has(id)) seen.set(id, order);
        }
      } else if (res.error) {
        lastError = res.error;
      }
    }
    if (seen.size > 0) return { success: true, data: Array.from(seen.values()) };
    return lastError
      ? { success: false, error: lastError }
      : { success: true, data: [] };
  }

  async getOrdersByAddress(address: string): Promise<ApiResponse<OrderInfo[]>> {
    const response = await this.requestL1<any>('getOrders', 'POST', { address });
    if (response.success && response.data) {
      const orders = response.data.allOrdersSorted || response.data.orders || [];
      return { success: true, data: orders };
    }
    return { success: false, error: response.error || 'Failed to get orders' } as ApiResponse<OrderInfo[]>;
  }

  /**
   * Get order tickers (L1)
   */
  async getOrdersTicker(tokenids: string[], baseToken: string): Promise<ApiResponse<any>> {
    const response = await this.requestL1<any>('getOrdersTicker', 'POST', { tokenids, count: 50, basetoken: baseToken });
    if (response.success && response.data) return { success: true, data: response.data };
    return { success: false, error: response.error || 'Failed to get tickers' } as ApiResponse<any>;
  }

  /**
   * Get the full open-order book for a market (L1 `getOrders`). The server
   * expects the plural `tokenids` array; the legacy singular `tokenid` is
   * silently treated as an empty filter. `tokennames` carries the metadata
   * decimals used to scale the raw price/amount fields (decimal strings).
   */
  async getOrderBook(tokenId?: string): Promise<ApiResponse<OrderBookData>> {
    const response = await this.requestL1<any>(
      'getOrders',
      'POST',
      tokenId ? { tokenids: [tokenId] } : {},
    );
    if (response.success && response.data) {
      return {
        success: true,
        data: {
          orders: response.data.allOrdersSorted || response.data.orders || [],
          tokennames: response.data.tokennames || {},
        },
      };
    }
    return { success: false, error: response.error || 'Failed to get order book' } as ApiResponse<OrderBookData>;
  }

  /**
   * Get the last executed matches for a market (L1 `getOrdersTicker` in count
   * mode → `getLastMatchingEvents`). Feeds the recent-trades list.
   */
  async getRecentTrades(tokenId: string, baseToken: string): Promise<ApiResponse<OrderTickerData>> {
    const response = await this.requestL1<any>(
      'getOrdersTicker',
      'POST',
      { tokenids: [tokenId], count: 50, basetoken: baseToken },
    );
    if (response.success && response.data) {
      return {
        success: true,
        data: {
          tickers: (response.data.tickers as RecentTrade[]) || [],
          tokennames: response.data.tokennames || {},
        },
      };
    }
    return { success: false, error: response.error || 'Failed to get recent trades' } as ApiResponse<OrderTickerData>;
  }

  /**
   * Get a time series of price / executedQuantity for a token from the L1
   * order chain over the given interval (minutes). Mirrors the chartdata
   * `jsondata` endpoint: it calls getOrdersTicker in time-series mode
   * (no `count`, with startDate/endDate/interval) and returns per-token
   * data points [{ price, inserttime, executedQuantity }].
   */
  async getOrdersTickerSeries(
    tokenid: string,
    intervalMinutes: number,
    baseToken: string,
    endDateMs: number = Date.now()
  ): Promise<ApiResponse<any>> {
    const response = await this.requestL1<any>(
      'getOrdersTicker',
      'POST',
      {
        tokenids: [tokenid],
        basetoken: baseToken,
        interval: String(intervalMinutes),
        // Cover enough intervals to fill the candle pane (≥24h) rather than a
        // single bar, so the OHLC aggregation has data to work with.
        startDate: endDateMs - Math.max(intervalMinutes * 60 * 1000 * 120, 24 * 60 * 60 * 1000),
        endDate: endDateMs,
      }
    );
    if (response.success && response.data) return { success: true, data: response.data };
    return { success: false, error: response.error || 'Failed to get ticker series' } as ApiResponse<any>;
  }

  /**
   * Submit an order transaction (raw hex) (L1)
   */
  async submitOrderTransaction(txHex: string): Promise<ApiResponse<string>> {
    const response = await this.requestL1<string>('submitTransaction', 'POST', { txhex: txHex });
    if (response.success) return { success: true, data: 'ok' };
    return { success: false, error: response.error || 'Failed to submit order' };
  }

  /**
   * Search exchange tokens (L1)
   */
  async searchExchangeTokens(keyword?: string): Promise<ApiResponse<TokenItem[]>> {
    const response = await this.requestL1<GetTokensResponse>(
      ReqCmd.SearchExchangeTokens,
      'POST',
      { keyword }
    );

    if (response.success && response.data) {
      // Collapse per-emission records to one row per token (the L1 does not
      // send an amountMap, so the supply is summed client-side).
      return {
        success: true,
        data: collapseTokenEmissions(response.data.tokens ?? [], response.data.amountMap),
      };
    }

    // Return a properly typed failure response
    return {
      success: false,
      error: response.error || 'Failed to search exchange tokens',
    } as ApiResponse<TokenItem[]>;
  }

  /**
   * Search the L0 token index. A token created on L0 keeps the same token id
   * when the bridge wraps it onto an L1 order chain, but only L0 carries its
   * metadata. Quote discovery uses this fallback for wrapped tokens such as
   * USDT that have no L1 token-index row.
   */
  async searchExchangeTokensOnL0(keyword?: string): Promise<ApiResponse<TokenItem[]>> {
    const response = await this.request<GetTokensResponse>(
      ReqCmd.SearchExchangeTokens,
      'POST',
      { keyword }
    );

    if (response.success && response.data) {
      return {
        success: true,
        data: collapseTokenEmissions(response.data.tokens ?? [], response.data.amountMap),
      };
    }

    return {
      success: false,
      error: response.error || 'Failed to search L0 tokens',
    } as ApiResponse<TokenItem[]>;
  }

  /**
   * Exact symbol/name lookup for quote discovery. Prefer the L0 index: a
   * wrapped quote keeps its L0 token id, while a same-named legacy L1 token
   * can have different decimals and a different id (USDT@BIG is decimals 0,
   * the wrapped USDT is decimals 6). Fall back to L1 for native quotes (CNY).
   */
  /**
   * Exact token-id lookup across the same providers as
   * {@link findExchangeToken}. No symbol matching: an issuer-backed market must
   * bind to the canonical token, not to whatever shares its name.
   */
  async findExchangeTokenById(tokenid: string): Promise<TokenItem | undefined> {
    const wanted = (tokenid ?? '').trim();
    if (!wanted) return undefined;
    for (const search of [
      this.searchExchangeTokensOnL0.bind(this),
      this.searchExchangeTokens.bind(this),
    ]) {
      try {
        const res = await search(wanted);
        const hit = res.success && res.data
          ? res.data.find((tk) => tk.tokenid === wanted)
          : undefined;
        if (hit) return hit;
      } catch {
        // Try the next provider.
      }
    }
    return undefined;
  }

  async findExchangeToken(name: string): Promise<TokenItem | undefined> {
    return findExchangeTokenIn(name, [
      this.searchExchangeTokensOnL0.bind(this),
      this.searchExchangeTokens.bind(this),
    ]);
  }

  /**
   * Get user data (contacts, settings, etc.)
   */
  async getUserData<T = any>(
    address: string,
    dataType: UserDataType
  ): Promise<ApiResponse<T[]>> {
    const response = await this.request<GetUserDataResponse<T>>(
      ReqCmd.GetUserData,
      'POST',
      { address, dataType }
    );

    if (response.success && response.data) {
      return {
        success: true,
        data: response.data.data,
      };
    }

    // Return a properly typed failure response
    return {
      success: false,
      error: response.error || 'Failed to get user data',
    } as ApiResponse<T[]>;
  }

  /**
   * Get contacts
   */
  async getContacts(address: string): Promise<ApiResponse<ContactInfo[]>> {
    return this.getUserData<ContactInfo>(address, UserDataType.ContactInfo);
  }

  /**
   * Download wallet file
   */
  async downloadWalletFile(filename: string): Promise<ApiResponse<Blob>> {
    try {
      const url = `${this.getServerUrl()}downloadWallet?filename=${encodeURIComponent(filename)}`;
      const response = await fetch(url);

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const blob = await response.blob();

      return {
        success: true,
        data: blob,
      };
    } catch (error) {
      console.error('[HTTP] Download wallet failed:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }
}

/**
 * Export singleton instance
 */
export const httpService = HttpService.getInstance();
