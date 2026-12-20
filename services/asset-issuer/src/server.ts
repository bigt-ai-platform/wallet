/**
 * Issuer HTTP service.
 *
 * Implements exactly the contract the wallet already speaks
 * (`expo-app/sources/services/distributor.ts`), so adding the service does not
 * change the client:
 *
 *   GET  /health
 *   GET  /assets
 *   GET  /balances?account=
 *   GET  /statement?account=&limit=
 *   POST /transfers
 *   POST /mint-requests
 *   POST /redeem-requests
 *   GET  /transfers/:id
 *
 * What this service deliberately does *not* do: hold keys. Minting/releasing is
 * an executor job with an HSM/MPC signer; the HTTP layer only validates, records
 * an operation and enforces the invariants. That keeps the request path free of
 * key material and makes every state change replayable.
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { Address, MainNetParams, PQAddress, TestParams } from 'bigt-ai-ts';
import { DEFAULT_ASSETS, evmDepositSources, findAssetConfig, type AssetConfig } from './config.js';
import {
  canMint,
  chainKey,
  formatAmount,
  reconcile,
  withinCaps,
  type ChainRef,
  type Operation,
  type OperationKind,
  type OperationStatus,
} from './domain.js';
import type { Store } from './store.js';
import { emptyStatusCounts, renderMetrics, type BridgeMetrics } from './metrics.js';
import { toChecksumAddress } from './depositAddress.js';
import { ensureDepositAddress } from './depositService.js';
import { AuthError, checkBearer, checkHmac, safeEqual, type AuthConfig } from './auth.js';
import {
  REDEEM_INTENT_DOMAIN,
  intentHash,
  validateIntentFields,
  verifyRedeemIntent,
  type IntentKeyType,
  type RedeemIntent,
  type RedeemNetwork,
} from './intent.js';
import { bytesToHex } from './ethTx.js';
import type { RedemptionMatch } from './l1.js';
import { PaymentService, PaymentError } from './payments/service.js';
import type { BigSaleService } from './payments/bigSale.js';

export interface ServerOptions {
  store: Store;
  assets?: AssetConfig[];
  /**
   * Browser origin allowed to call this service directly. In production the
   * wallet reaches it same-origin behind the proxy, so this stays unset; the
   * wire test (web app on another port) sets it.
   */
  corsOrigin?: string;
  /** Injectable clock for deterministic tests. */
  now?: () => string;
  /** Injectable id generator for deterministic tests. */
  newId?: () => string;
  /**
   * Fallback xpub for per-user deposit addresses. An asset's `depositXpub`
   * wins; this is the service-wide `DEPOSIT_XPUB`.
   */
  depositXpub?: string;
  /** Fallback non-hardened path below the xpub (default `0`). */
  depositXpubPath?: string;
  /** Asset served by `/deposit-address` when the query omits `assetId`. */
  defaultDepositAssetId?: string;
  /** Network bound into signed intents (default Test). */
  network?: RedeemNetwork;
  /**
   * Request authentication. Default `off` for tests; `main`/`serve` refuse
   * `off` outside Test (see `assertAuthAllowsNetwork`).
   */
  auth?: AuthConfig;
  /**
   * Operator credential for `POST /mint-requests`. Mint authority is separate
   * from the wallet-facing bearer: the app's `EXPO_PUBLIC_ISSUER_API_TOKEN` is
   * shipped in the bundle, so it must never be able to mint against the pooled
   * reserve. Absent = the mint API is disabled.
   */
  mintToken?: string;
  /**
   * Operator credential for `POST /bank-deposits`. Falls back to `mintToken` so
   * an existing deployment can use one operator secret; a dedicated
   * `BANK_API_TOKEN` is preferred.
   */
  bankToken?: string;
  /** Bank reference + instant-payment intake. Absent = those routes are 501. */
  payments?: PaymentService;
  /** Direct BIG sale (CNY via Stripe WeChat Pay). Absent = those routes are 501. */
  bigSales?: BigSaleService;
  /**
   * Confirms a redemption is backed by a finalized L1 transfer to the asset's
   * `redemptionAddress`. Without it `/redeem-intents` fails closed.
   */
  verifyRedemption?: (operation: Operation, asset: AssetConfig) => Promise<RedemptionMatch>;
  /**
   * True only when this deployment can actually **pay** a redemption (a live
   * treasury release is wired). Verification alone is not enough: the wallet
   * funds the L1 return before submitting the intent, so advertising the
   * redemption address without a release would take the tokens and strand
   * them behind `RefusingTreasury`.
   */
  redemptionReady?: boolean;
  /**
   * Enables `POST /transfers`. Off unless a distributor settlement executor is
   * wired: otherwise the route would accept a debit it can never complete.
   * Still requires account-bound auth (`AUTH_MODE=hmac`).
   */
  transfersEnabled?: boolean;
  /**
   * True when a wrap can actually be minted on Ethereum (a treasury mint
   * adapter and a payout verifier are wired). `/redeem-intents` refuses a wrap
   * otherwise: the user would send L1 BIG that the issuer could not represent.
   */
  bridgeReady?: boolean;
  /**
   * Per-direction readiness. `bridgeReady` remains the legacy master flag;
   * these let `/assets` publish wrap data while unwrap is still unready (no L1
   * payout signer) instead of claiming the whole bridge works.
   */
  bridgeWrapReady?: boolean;
  bridgeUnwrapReady?: boolean;
  /**
   * Read-only probes for `/bridge/status` and `/health`. Absent probes leave
   * those fields `null`; the ledger invariants are still reported.
   */
  bridgeProbe?: BridgeProbe;
  /**
   * How long an on-chain bridge probe result is reused. `/bridge/status`,
   * `/health` and `/metrics` share it, so a 15 s wallet poll cannot drive an
   * RPC read per request. The probe is two `eth_call`s (`totalSupply`, `cap`)
   * plus one address-indexed L1 custody read; ERC-20 custody is a ledger sum,
   * not a `balanceOf` scan over the allocated deposit addresses. A suspected
   * breach is re-read once per window, so stale data cannot keep `/health` red
   * or green. Default 15 s.
   */
  bridgeProbeTtlMs?: number;
}

export interface BridgeProbe {
  /** ERC-20 `totalSupply()` of the bridge token. */
  totalSupply(asset: AssetConfig): Promise<bigint>;
  /**
   * Immutable ERC-20 `cap()`. Optional so a probe from an older adapter still
   * reports status; when present it bounds admission at the smaller of the
   * configured and on-chain caps, because a mint above the contract cap reverts
   * after the user's L1 BIG is already in custody.
   */
  supplyCap?(asset: AssetConfig): Promise<bigint>;
  /**
   * **Liquid** native BIG at the bridge's L1 custody address: confirmed,
   * not spent and not spend-pending. A historical/spent output is still a valid
   * wrap funding proof but is no longer available to pay an unwrap.
   */
  custodyBalance(asset: AssetConfig): Promise<bigint>;
  /**
   * Unwrap-backed ERC-20 custody (the sum of recorded `unwrap` deposits). It
   * must come from the ledger's recorded unwraps, **not** `balanceOf` over the
   * per-user addresses: a wrap mint to one of those addresses would otherwise
   * be counted as both ledger supply and custody and hide an over-mint.
   * `totalSupply` never falls on unwrap (there is no burn), so the invariant is
   * `totalSupply === ledger supply + ERC-20 custody`.
   */
  erc20Custody?(asset: AssetConfig): Promise<bigint>;
}

/** One cached on-chain read; `null` means that probe was not run/known. */
interface BridgeProbeSnapshot {
  totalSupplyRaw: bigint | null;
  /** Immutable contract cap, when the probe exposes it. */
  contractCapRaw: bigint | null;
  l1CustodyRaw: bigint | null;
  erc20CustodyRaw: bigint | null;
  error?: string;
  fetchedAt: number;
}

/** Ledger-side values read fresh for every status call (cheap DB reads). */
interface BridgeLedgerSnapshot {
  reserveRaw: bigint;
  supplyRaw: bigint;
  dustRaw: bigint;
  pendingWrapRaw: bigint;
  /** Admitted wraps whose mint has not run yet (not in totalSupply). */
  admittedWrapRaw: bigint;
  /** Every unsettled wrap the mint cap must still cover (see the store doc). */
  capReservingWrapRaw: bigint;
  pendingUnwrapRaw: bigint;
  paidUnwrapRaw: bigint;
}

interface OperationBody {
  account?: string;
  assetId?: string;
  amount?: string;
  to?: string;
  memo?: string;
  reference?: string;
  idempotencyKey?: string;
  /** Instant-payment intake. */
  method?: string;
  /** Operator bank-line intake. */
  bankTxId?: string;
  currency?: string;
  valueDate?: string;
  senderName?: string;
  statementHash?: string;
  /** Signed redemption intent. */
  destination?: string;
  /** L1 funding transaction hash for the redemption. */
  l1TxHash?: string;
  nonce?: string;
  expiry?: number;
  keyType?: IntentKeyType;
  publicKey?: string;
  signature?: string;
}

const DIRECTIONS: Record<OperationKind, 'in' | 'out'> = {
  deposit: 'in',
  mint: 'in',
  withdrawal: 'out',
  redeem: 'out',
  transfer: 'out',
  wrap: 'in',
  unwrap: 'out',
  big_buy: 'in',
};

export function buildServer(options: ServerOptions): FastifyInstance {
  const { store } = options;
  const assets = options.assets ?? DEFAULT_ASSETS;
  const now = options.now ?? (() => new Date().toISOString());
  const newId = options.newId ?? (() => `op_${Math.random().toString(36).slice(2, 12)}`);
  const app = Fastify({ logger: false });
  // Stripe signs the exact request bytes. Keep the raw JSON body for the
  // webhook while still giving every other route the parsed object it expects.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    (request as unknown as { rawBody?: Buffer }).rawBody = body as Buffer;
    try {
      done(null, JSON.parse((body as Buffer).toString('utf8')));
    } catch (error) {
      done(error as Error, undefined);
    }
  });
  const auth = options.auth ?? { mode: 'off' as const };

  function header(value: string | string[] | undefined): string | undefined {
    return Array.isArray(value) ? value[0] : value;
  }

  // Default-deny: only `/health` is public. `/metrics` is included so the
  // balance/operation counters are not an unauthenticated leak.
  app.addHook('preValidation', async (request) => {
    const path = request.url.split('?')[0] ?? request.url;
    if (request.method === 'OPTIONS' || path === '/health') return;
    // Provider webhooks are authenticated by their own signature, not the wallet
    // bearer. The route rejects an unverifiable event.
    if (path === '/webhooks/stripe') return;
    if (auth.mode === 'off') return;

    if (auth.mode === 'bearer') {
      checkBearer(auth, header(request.headers.authorization));
      return;
    }

    const query = (request.query ?? {}) as { account?: string };
    const body = (request.body ?? {}) as { account?: string };
    const account = (query.account ?? body.account ?? '').trim();
    const timestamp = header(request.headers['x-timestamp']) ?? '';
    checkHmac(
      auth,
      { method: request.method, path, account, timestamp, body: request.body },
      {
        account: header(request.headers['x-account']),
        timestamp,
        signature: header(request.headers['x-signature']),
      },
    );
  });

  if (options.corsOrigin) {
    app.addHook('onSend', async (_request, reply) => {
      reply.header('access-control-allow-origin', options.corsOrigin as string);
      reply.header('access-control-allow-headers', 'content-type,authorization');
      reply.header('access-control-allow-methods', 'GET,POST,OPTIONS');
    });
    app.options('/*', async (_request, reply) => reply.code(204).send());
  }

  const enabled = () => assets.filter((a) => a.enabled);
  // Redemption is offered only when the whole path exists: the L1 return can be
  // verified *and* the treasury can release. Anything less would let a user
  // send tokens that the issuer then refuses (or cannot pay).
  const redemptionEnabled = !!options.verifyRedemption && options.redemptionReady === true;
  // A wrap needs the L1 funding verifier plus an EVM minter; a published
  // custody address without one would take the user's BIG and strand it.
  const bridgeWrapReady = options.bridgeWrapReady ?? options.bridgeReady === true;
  // An unwrap pays native BIG on L1, so it additionally needs the L1 payout
  // signer. A ready flag without it would allocate an address whose transfer
  // the worker can never settle. `bridgeReady` stays the legacy master switch.
  const bridgeUnwrapReady = options.bridgeUnwrapReady ?? options.bridgeReady === true;

  interface BridgeLedgerSnapshot {
    reserveRaw: bigint;
    supplyRaw: bigint;
    dustRaw: bigint;
    pendingWrapRaw: bigint;
    admittedWrapRaw: bigint;
    capReservingWrapRaw: bigint;
    pendingUnwrapRaw: bigint;
    paidUnwrapRaw: bigint;
  }

  const bridgeProbeTtlMs = options.bridgeProbeTtlMs ?? 15_000;
  const bridgeProbeCache = new Map<string, { snapshot: BridgeProbeSnapshot; forcedAt: number | null }>();
  const bridgeProbeInflight = new Map<string, Promise<BridgeProbeSnapshot>>();

  /**
   * One probe per asset per window, shared by `/bridge/status`, `/health` and
   * `/metrics`, with a single in-flight read so concurrent pollers cannot
   * stampede the RPC. The probe is two `eth_call`s (`totalSupply`, `cap`) plus
   * one address-indexed L1 custody read; ERC-20 custody is a ledger sum, so its
   * cost does not grow with the number of allocated deposit addresses.
   */
  async function readBridgeProbeSnapshot(
    asset: AssetConfig,
    force: boolean,
  ): Promise<{ snapshot: BridgeProbeSnapshot; fromCache: boolean }> {
    const probe = options.bridgeProbe;
    if (!probe) {
      return {
        snapshot: {
          totalSupplyRaw: null, contractCapRaw: null, l1CustodyRaw: null, erc20CustodyRaw: null,
          fetchedAt: 0,
        },
        fromCache: false,
      };
    }
    const key = asset.assetId;
    const clock = Date.now();
    const entry = bridgeProbeCache.get(key);
    if (!force && entry && clock - entry.snapshot.fetchedAt < bridgeProbeTtlMs) {
      return { snapshot: entry.snapshot, fromCache: true };
    }
    // A breach detected from a cached value forces one fresh read per window.
    // Without the cooldown a genuinely down RPC would be probed on every poll.
    if (force && entry && entry.forcedAt !== null && clock - entry.forcedAt < bridgeProbeTtlMs) {
      return { snapshot: entry.snapshot, fromCache: true };
    }
    const inflight = bridgeProbeInflight.get(key);
    if (inflight) return { snapshot: await inflight, fromCache: false };

    const run = (async (): Promise<BridgeProbeSnapshot> => {
      try {
        const totalSupplyRaw = await probe.totalSupply(asset);
        const contractCapRaw = probe.supplyCap ? await probe.supplyCap(asset) : null;
        const l1CustodyRaw = await probe.custodyBalance(asset);
        const erc20CustodyRaw = probe.erc20Custody ? await probe.erc20Custody(asset) : null;
        return {
          totalSupplyRaw, contractCapRaw, l1CustodyRaw, erc20CustodyRaw, fetchedAt: Date.now(),
        };
      } catch (error) {
        return {
          totalSupplyRaw: null,
          contractCapRaw: null,
          l1CustodyRaw: null,
          erc20CustodyRaw: null,
          error: error instanceof Error ? error.message : String(error),
          fetchedAt: Date.now(),
        };
      }
    })();
    bridgeProbeInflight.set(key, run);
    try {
      const snapshot = await run;
      bridgeProbeCache.set(key, {
        snapshot,
        forcedAt: force ? Date.now() : bridgeProbeCache.get(key)?.forcedAt ?? null,
      });
      return { snapshot, fromCache: false };
    } finally {
      if (bridgeProbeInflight.get(key) === run) bridgeProbeInflight.delete(key);
    }
  }

  function assembleBridgeStatus(
    asset: AssetConfig,
    ledger: BridgeLedgerSnapshot,
    snapshot: BridgeProbeSnapshot,
  ): Record<string, unknown> {
    if (!asset.bridge) throw new HttpError(404, `asset ${asset.assetId} is not a bridge asset`);
    const {
      reserveRaw, supplyRaw, dustRaw, pendingWrapRaw, admittedWrapRaw, capReservingWrapRaw,
      pendingUnwrapRaw, paidUnwrapRaw,
    } = ledger;
    const onChainTotalSupply = snapshot.totalSupplyRaw?.toString() ?? null;
    const contractCapRaw = snapshot.contractCapRaw?.toString() ?? null;
    const l1CustodyBalanceRaw = snapshot.l1CustodyRaw?.toString() ?? null;
    const erc20CustodyRaw = snapshot.erc20CustodyRaw?.toString() ?? null;
    const probeError = snapshot.error;

    const onChain = onChainTotalSupply === null ? null : BigInt(onChainTotalSupply);
    const contractCap = contractCapRaw === null ? null : BigInt(contractCapRaw);
    const erc20Custody = erc20CustodyRaw === null ? null : BigInt(erc20CustodyRaw);
    // A configured cap above the immutable contract cap is an operator
    // misconfiguration: admission uses the smaller value, and `/health` stays
    // red until they agree so a mint above the deployed cap cannot be planned.
    const effectiveCapRaw = contractCap === null
      ? asset.maxSupplyRaw
      : (contractCap < asset.maxSupplyRaw ? contractCap : asset.maxSupplyRaw);
    const capConsistent = contractCap === null ? null : asset.maxSupplyRaw <= contractCap;
    // Headroom the wallet can preflight before it sends irreversible L1 BIG.
    // It is the same number the admission check uses
    // (`onChain + capReservingWrap + amount`), where `capReservingWrap` counts
    // every unsettled wrap whose mint may still land — including a `failed` row
    // with a recorded payout, which is retried. `null` means the on-chain
    // supply is unknown: the wallet must treat that as "do not send", never as
    // available capacity.
    const wrapHeadroomRaw = onChain === null
      ? null
      : (effectiveCapRaw > onChain + capReservingWrapRaw
        ? effectiveCapRaw - onChain - capReservingWrapRaw
        : 0n);
    const expectedSupply = erc20Custody === null ? null : supplyRaw + erc20Custody;
    const supplyMatches = onChain === null || expectedSupply === null
      ? null
      : onChain === expectedSupply;
    // The deficit direction is bounded by the ledger supply itself, not by the
    // recorded in-flight unwraps. `erc20Custody` is the ledger's recorded
    // unwrap total, so a mined-but-unfinalized transfer is not in custody yet
    // *and* is still in `supplyRaw`: the identity still holds through the
    // ~13-minute finality/scanner gap. `totalSupply >= supply` also catches a
    // phantom ledger mint without flagging a normal in-flight unwrap.
    const supplyWithinFlight = onChain === null || expectedSupply === null
      ? null
      : onChain >= supplyRaw
        && onChain <= expectedSupply + pendingWrapRaw;
    const requiredCustodyRaw = reserveRaw > paidUnwrapRaw
      ? reserveRaw - paidUnwrapRaw
      : 0n;
    const custodyCovers = l1CustodyBalanceRaw === null
      ? null
      : BigInt(l1CustodyBalanceRaw) >= requiredCustodyRaw + asset.bridge.l1FeeFloatRaw;
    return {
      assetId: asset.assetId,
      symbol: asset.symbol,
      decimals: asset.l1Decimals,
      l1TokenId: asset.l1TokenId ?? null,
      chainId: asset.bridge.chainId,
      contract: asset.contract ?? null,
      reserveRaw: reserveRaw.toString(),
      supplyRaw: supplyRaw.toString(),
      dustRaw: dustRaw.toString(),
      onChainTotalSupply,
      configuredSupplyCapRaw: asset.maxSupplyRaw.toString(),
      contractCapRaw,
      effectiveSupplyCapRaw: effectiveCapRaw.toString(),
      erc20CustodyRaw,
      pendingWrapRaw: pendingWrapRaw.toString(),
      admittedWrapRaw: admittedWrapRaw.toString(),
      capReservingWrapRaw: capReservingWrapRaw.toString(),
      wrapHeadroomRaw: wrapHeadroomRaw === null ? null : wrapHeadroomRaw.toString(),
      pendingUnwrapRaw: pendingUnwrapRaw.toString(),
      paidUnwrapRaw: paidUnwrapRaw.toString(),
      requiredCustodyRaw: requiredCustodyRaw.toString(),
      l1CustodyBalanceRaw,
      l1FeeFloatRaw: asset.bridge.l1FeeFloatRaw.toString(),
      paused: asset.bridge.paused,
      ...(probeError ? { probeError } : {}),
      invariant: {
        // Null means the probe is not wired / unavailable, not a failure.
        // `supplyMatches` is the exact settled identity; `supplyWithinFlight`
        // additionally admits a wrap that is mined but not finalized yet and
        // an unwrap whose token is in custody but not yet paid on L1.
        supplyMatches,
        supplyWithinFlight,
        custodyCovers,
        capConsistent,
        // A failed probe means the on-chain state is unknown, which must never
        // read as agreement: /health would stay green with a dead RPC.
        ok: !probeError
          && (supplyMatches === null || supplyMatches || supplyWithinFlight === true)
          && (custodyCovers === null || custodyCovers)
          && (capConsistent === null || capConsistent),
      },
      bridge: {
        evmToken: asset.contract ?? null,
        l1CustodyAddress: asset.bridge.l1CustodyAddress,
        chainId: asset.bridge.chainId,
        minWrapRaw: asset.bridge.minWrapRaw.toString(),
        maxWrapRaw: asset.bridge.maxWrapRaw.toString(),
        minUnwrapRaw: asset.bridge.minUnwrapRaw.toString(),
        maxUnwrapRaw: asset.bridge.maxUnwrapRaw.toString(),
        wrapReady: bridgeWrapReady,
        unwrapReady: bridgeUnwrapReady,
        ready: bridgeWrapReady || bridgeUnwrapReady,
        paused: asset.bridge.paused,
      },
    };
  }

  async function bridgeStatus(asset: AssetConfig): Promise<Record<string, unknown>> {
    if (!asset.bridge) throw new HttpError(404, `asset ${asset.assetId} is not a bridge asset`);
    const reserve = await store.getReserve(asset.assetId);
    // A wrap mint reaches ERC-20 totalSupply before its receipt finalizes and
    // the ledger supply settles; that in-flight amount is not a breach. An
    // unwrap moves the ERC-20 into custody before the L1 payout retires the
    // ledger supply, so `totalSupply` is below `supply + custody` by exactly
    // that amount until settlement. A broadcast payout spends the custody UTXO
    // immediately while the reserve only falls at settlement, so it is excluded
    // from the cover requirement.
    const ledger: BridgeLedgerSnapshot = {
      reserveRaw: reserve?.reserveRaw ?? 0n,
      supplyRaw: reserve?.supplyRaw ?? 0n,
      dustRaw: reserve?.dustRaw ?? 0n,
      pendingWrapRaw: await store.sumPendingBridgeMints(asset.assetId),
      admittedWrapRaw: await store.sumAdmittedBridgeMints(asset.assetId),
      capReservingWrapRaw: await store.sumCapReservingBridgeMints(asset.assetId),
      pendingUnwrapRaw: await store.sumPendingBridgeUnwraps(asset.assetId),
      paidUnwrapRaw: await store.sumPaidBridgeUnwraps(asset.assetId),
    };
    const first = await readBridgeProbeSnapshot(asset, false);
    let status = assembleBridgeStatus(asset, ledger, first.snapshot);
    // A cached probe can be older than a just-settled wrap (the mint reached
    // the chain before the ledger supply rose) or an RPC recovery. Re-read once
    // before reporting a breach so stale data never keeps /health red; the
    // probe cache is rate-limited by the forced-read cooldown above.
    const invariant = status.invariant as {
      supplyMatches: boolean | null;
      supplyWithinFlight: boolean | null;
      custodyCovers: boolean | null;
      capConsistent: boolean | null;
    };
    const suspectedBreach = typeof status.probeError === 'string'
      || (invariant.supplyMatches === false && invariant.supplyWithinFlight !== true)
      || invariant.custodyCovers === false
      || invariant.capConsistent === false;
    if (first.fromCache && suspectedBreach) {
      const fresh = await readBridgeProbeSnapshot(asset, true);
      status = assembleBridgeStatus(asset, ledger, fresh.snapshot);
    }
    return status;
  }

  /** Asset for the deposit page: explicit id, else the configured default, else the first EVM asset. */
  function requireDepositAsset(assetId: string | undefined): AssetConfig {
    const pool = enabled();
    const id = (assetId ?? options.defaultDepositAssetId ?? '').trim();
    if (id) {
      const asset = findAssetConfig(pool, id);
      if (!asset) throw new HttpError(404, `unknown or disabled asset: ${id}`);
      return asset;
    }
    const asset = pool.find((a) => evmDepositSources(a).length > 0)
      ?? pool.find((a) => a.depositKind === 'evm')
      ?? pool[0];
    if (!asset) throw new HttpError(404, 'no asset is configured for deposits');
    return asset;
  }

  /** EIP-55 when the value is an EVM address; otherwise pass it through. */
  function displayAddress(value: string): string {
    try {
      return toChecksumAddress(value);
    } catch {
      return value;
    }
  }

  function requireAsset(assetId: string | undefined): AssetConfig {
    if (!assetId) throw new HttpError(400, 'assetId is required');
    const asset = findAssetConfig(enabled(), assetId);
    if (!asset) throw new HttpError(404, `unknown or disabled asset: ${assetId}`);
    return asset;
  }

  function requireAmount(raw: string | undefined): bigint {
    if (!raw || !/^\d+$/.test(raw)) throw new HttpError(400, 'amount must be a decimal string of smallest units');
    const value = BigInt(raw);
    if (value <= 0n) throw new HttpError(400, 'amount must be > 0');
    return value;
  }

  function requireAccount(account: string | undefined): string {
    const value = (account ?? '').trim();
    if (!value) throw new HttpError(400, 'account is required');
    return value;
  }

  // A deposit address allocates an L1 beneficiary. A non-address string can be
  // allocated (and later paid to) but no wallet can ever spend it, so validate
  // the beneficiary before deriving/storing a per-user address. Both account
  // forms the chain uses are accepted: a PQ address (35-byte hex envelope) and a
  // legacy EC base58 address with this network's header.
  const l1Network = options.network ?? 'Test';
  const l1Params = l1Network === 'Mainnet' ? new MainNetParams() : new TestParams();
  function requireL1Account(account: string | undefined): string {
    const value = requireAccount(account);
    if (/^[0-9a-fA-F]{70}$/.test(value)) {
      try {
        PQAddress.fromHex(value);
        return value;
      } catch {
        throw new HttpError(400, 'account must be a valid L1 beneficiary address');
      }
    }
    try {
      Address.fromBase58(l1Params, value);
      return value;
    } catch {
      throw new HttpError(400, `account must be a valid ${l1Network} L1 beneficiary address`);
    }
  }

  async function idempotent(key: string | undefined): Promise<Operation | undefined> {
    if (!key) return undefined;
    return store.findOperationByClientKey(key);
  }

  async function createOperation(
    kind: OperationKind,
    fields: Pick<Operation, 'assetId' | 'account' | 'amountRaw' | 'l1AmountRaw'> & {
      destination?: string;
      externalRef?: string;
      ref?: ChainRef;
    },
    idempotencyKey?: string,
  ): Promise<Operation> {
    const timestamp = now();
    const op: Operation = {
      id: newId(),
      kind,
      ...fields,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      status: 'pending',
      attempts: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    await store.saveOperation(op);
    return op;
  }

  /**
   * Operator-only mint authority. The wallet-facing bearer is shipped in the
   * web bundle, so it is not a mint credential: a caller that holds it must not
   * be able to issue supply against the pooled reserve.
   */
  function requireMintAuthority(headers: Record<string, string | string[] | undefined>): void {
    if (!options.mintToken) {
      throw new HttpError(403, 'the mint API is disabled: set MINT_API_TOKEN on the issuer');
    }
    const presented = header(headers['x-mint-token']) ?? '';
    if (!safeEqual(presented, options.mintToken)) {
      throw new HttpError(403, 'invalid mint credential');
    }
  }

  function requireBankAuthority(headers: Record<string, string | string[] | undefined>): void {
    const expected = options.bankToken ?? options.mintToken;
    if (!expected) {
      throw new HttpError(403, 'the bank API is disabled: set BANK_API_TOKEN (or MINT_API_TOKEN) on the issuer');
    }
    const presented = header(headers['x-bank-token']) ?? header(headers['x-mint-token']) ?? '';
    if (!safeEqual(presented, expected)) {
      throw new HttpError(403, 'invalid bank credential');
    }
  }

  function requirePayments(): PaymentService {
    if (!options.payments) {
      throw new HttpError(501, 'payments are not configured on this issuer');
    }
    return options.payments;
  }

  function requireBigSales(): BigSaleService {
    if (!options.bigSales) {
      throw new HttpError(501, 'direct BIG purchase is not configured on this issuer');
    }
    return options.bigSales;
  }

  /**
   * Direct BIG purchases pay native BIG on L1 and prove the payout from the
   * account's address-indexed history, which requires a base58 (EC) L1
   * beneficiary rather than a PQ address envelope.
   */
  function requireBigBuyAccount(account: string | undefined): string {
    const value = requireAccount(account);
    try {
      Address.fromBase58(l1Params, value);
      return value;
    } catch {
      throw new HttpError(
        400,
        `account must be a valid ${l1Network} base58 (EC) L1 beneficiary address for a direct BIG purchase`,
      );
    }
  }

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AuthError) {
      return reply.status(error.status).send({ error: error.message });
    }
    if (error instanceof PaymentError) {
      return reply.status(error.statusCode).send({
        error: error.message,
        ...(error.retryable ? { retryable: true } : {}),
      });
    }
    if (error instanceof HttpError) {
      return reply.status(error.status).send({
        error: error.message,
        ...(error.retryable ? { retryable: true } : {}),
      });
    }
    return reply.status(500).send({ error: 'internal error' });
  });

  app.get('/health', async () => {
    const breaches = reconcile(await store.listReserves());
    // Historical redeem rows cannot have their output index recovered from the
    // hash; surface unsettled index-0 rows so an operator audits them.
    const legacyRedeemRefs = await store.countRedeemRefsAtZero();
    // A bridge that mints against the wrong supply or holds less L1 BIG than its
    // reserve is insolvent even when the ledger itself reconciles.
    const bridgeBreaches: Array<{ assetId: string; reason: string }> = [];
    if (options.bridgeProbe) {
      for (const asset of enabled().filter((candidate) => candidate.bridge)) {
        try {
          const status = await bridgeStatus(asset);
          const invariant = status.invariant as {
            supplyMatches: boolean | null;
            supplyWithinFlight: boolean | null;
            custodyCovers: boolean | null;
            capConsistent: boolean | null;
          };
          if (typeof status.probeError === 'string') {
            // An unreachable probe is unknown state: report it instead of
            // letting the null invariant fields read as agreement.
            bridgeBreaches.push({
              assetId: asset.assetId,
              reason: `bridge probe failed: ${status.probeError}`,
            });
          }
          if (invariant.supplyMatches === false && invariant.supplyWithinFlight !== true) {
            bridgeBreaches.push({
              assetId: asset.assetId,
              reason: 'on-chain totalSupply does not match the ledger supply plus ERC-20 custody',
            });
          }
          if (invariant.custodyCovers === false) {
            bridgeBreaches.push({ assetId: asset.assetId, reason: 'L1 custody balance does not cover the reserve plus fee float' });
          }
          if (invariant.capConsistent === false) {
            bridgeBreaches.push({
              assetId: asset.assetId,
              reason: 'configured maxSupplyRaw exceeds the deployed ERC-20 cap (admission uses the smaller value)',
            });
          }
        } catch (error) {
          bridgeBreaches.push({
            assetId: asset.assetId,
            reason: `bridge probe failed: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
    }
    return {
      ok: breaches.length === 0 && bridgeBreaches.length === 0,
      breaches,
      legacyRedeemRefs,
      ...(bridgeBreaches.length > 0 ? { bridgeBreaches } : {}),
    };
  });

  app.get('/metrics', async (_request, reply) => {
    const reserves = await store.listReserves();
    const counts = emptyStatusCounts();
    let failed: Operation[] = [];
    for (const status of Object.keys(counts) as OperationStatus[]) {
      const rows = await store.listOperationsByStatus(status, 1000);
      counts[status] = rows.length;
      if (status === 'failed') failed = rows;
    }
    // Bridge series mirror what /health and /bridge/status decide, so the same
    // breach can be alerted on (reserve/custody shortfall, on-chain supply
    // mismatch, paused, and failed mints/payouts) instead of only via a probe.
    const bridges: BridgeMetrics[] = [];
    if (options.bridgeProbe) {
      for (const asset of enabled().filter((candidate) => candidate.bridge)) {
        let entry: BridgeMetrics = {
          assetId: asset.assetId,
          paused: asset.bridge!.paused,
          pendingWrapRaw: await store.sumPendingBridgeMints(asset.assetId),
          pendingUnwrapRaw: await store.sumPendingBridgeUnwraps(asset.assetId),
          paidUnwrapRaw: await store.sumPaidBridgeUnwraps(asset.assetId),
          onChainTotalSupply: null,
          erc20CustodyRaw: null,
          l1CustodyBalanceRaw: null,
          invariantOk: -1,
          failedWraps: failed.filter((op) => op.assetId === asset.assetId && op.kind === 'wrap').length,
          failedUnwraps: failed.filter((op) => op.assetId === asset.assetId && op.kind === 'unwrap').length,
        };
        try {
          const status = await bridgeStatus(asset) as {
            onChainTotalSupply: string | null;
            erc20CustodyRaw: string | null;
            l1CustodyBalanceRaw: string | null;
            probeError?: string;
            invariant: { ok: boolean };
          };
          const raw = (value: string | null): bigint | null => (value === null ? null : BigInt(value));
          entry = {
            ...entry,
            onChainTotalSupply: raw(status.onChainTotalSupply),
            erc20CustodyRaw: raw(status.erc20CustodyRaw),
            l1CustodyBalanceRaw: raw(status.l1CustodyBalanceRaw),
            invariantOk: status.probeError ? -1 : (status.invariant.ok ? 1 : 0),
          };
        } catch {
          // Keep the series with unknown on-chain values; invariantOk stays -1.
        }
        bridges.push(entry);
      }
    }
    reply.type('text/plain; version=0.0.4');
    return renderMetrics(reserves, counts, bridges);
  });

  app.get('/assets', async () => ({
    items: await Promise.all(enabled().map(async (a) => {
      // An EVM deposit address must come from `/deposit-address` (per-user):
      // a static shared address cannot be attributed (no memo on an ERC-20
      // transfer), and in per-user mode the configured `depositAddress` is
      // unused. Publishing either would invite a client to send funds into
      // unattributable custody.
      const evmSources = evmDepositSources(a);
      const publishDepositAddress = !!a.depositAddress
        && a.depositKind !== 'evm' && evmSources.length === 0;
      // A wrap payment target is published only while a wrap can actually be
      // admitted. Leaving the custody address visible during a pause or before
      // the minter is wired invites an L1 BIG transfer the issuer will refuse
      // (and an operator then has to reconcile by hand).
      const publishCustody = !!a.bridge && bridgeWrapReady && !a.bridge.paused;
      const depositMethods = options.payments
        ? await options.payments.paymentMethods(a.assetId)
        : undefined;
      return {
        assetId: a.assetId,
        symbol: a.symbol,
        decimals: a.l1Decimals,
        depositKind: a.depositKind,
        ...(a.depositSources
          ? {
            depositSources: a.depositSources.map((source) => (
              source.kind === 'evm'
                ? {
                  kind: 'evm' as const,
                  chain: 'ethereum',
                  contract: source.contract,
                  depositAddressMode: source.depositAddressMode,
                  ...(source.label ? { label: source.label } : {}),
                }
                : { kind: source.kind }
            )),
          }
          : {}),
        ...(a.depositInstructions ? { depositInstructions: a.depositInstructions } : {}),
        ...(publishDepositAddress ? { depositAddress: a.depositAddress } : {}),
        ...(a.depositAddressMode ? { depositAddressMode: a.depositAddressMode } : {}),
        ...(a.referencePrefix ? { referencePrefix: a.referencePrefix } : {}),
        // The wallet must send L1 tokens here before it can sign a redemption;
        // exposing it is what makes the funding leg possible. Published only when
        // the return can be verified **and** released: otherwise the wallet would
        // send the tokens and the intent would be refused. A bridge publishes it
        // only for a wrap (L1 -> ERC-20): an unwrap uses `/deposit-address`.
        // Publishing it while `BRIDGE_LIVE=0` (or paused) strands L1 BIG.
        ...(a.redemptionAddress && (
          a.bridge ? bridgeWrapReady && !a.bridge.paused : redemptionEnabled
        )
          ? { redemptionAddress: a.redemptionAddress }
          : {}),
        // The canonical L1 token id: the wallet must pay this exact token, not a
        // same-named token it happens to hold.
        ...(a.l1TokenId ? { l1TokenId: a.l1TokenId } : {}),
        // Bridge metadata comes from the same issuer row as the contract
        // address; the wallet must never hardcode a token address.
        ...(a.bridge
          ? {
            bridge: {
              evmToken: a.contract ?? null,
              ...(publishCustody ? { l1CustodyAddress: a.bridge.l1CustodyAddress } : {}),
              chainId: a.bridge.chainId,
              minWrapRaw: a.bridge.minWrapRaw.toString(),
              maxWrapRaw: a.bridge.maxWrapRaw.toString(),
              minUnwrapRaw: a.bridge.minUnwrapRaw.toString(),
              maxUnwrapRaw: a.bridge.maxUnwrapRaw.toString(),
              l1FeeFloatRaw: a.bridge.l1FeeFloatRaw.toString(),
              paused: a.bridge.paused,
              // Per-direction readiness: a deployment can mint BIG.eth (wrap)
              // while the L1 payout signer is still absent (unwrap).
              wrapReady: bridgeWrapReady,
              unwrapReady: bridgeUnwrapReady,
              ready: bridgeWrapReady || bridgeUnwrapReady,
            },
          }
          : {}),
        // Deposit rails the wallet can render without a second discovery call:
        // bank is always present for a bank asset; card/Stripe appear only when
        // the provider is configured and PAYMENTS_LIVE=1.
        ...(depositMethods && depositMethods.length > 0
          ? { depositMethods }
          : {}),
      };
    })),
  }));

  // ── USD on-ramp: bank references, instant intents, provider webhooks ──────

  app.post('/deposit-intents', async (request) => {
    const payments = requirePayments();
    const body = (request.body ?? {}) as OperationBody;
    const asset = requireAsset(body.assetId);
    const account = requireL1Account(body.account);
    if (asset.depositKind !== 'bank') {
      throw new HttpError(400, `asset ${asset.assetId} has no bank deposit rail`);
    }
    const intent = await payments.createDepositIntent({ assetId: asset.assetId, account });
    return {
      reference: intent.reference,
      assetId: intent.assetId,
      account: intent.account,
      instructions: asset.depositInstructions,
      expiresAt: intent.expiresAt,
    };
  });

  app.post('/bank-deposits', async (request) => {
    requireBankAuthority(request.headers);
    const payments = requirePayments();
    const body = (request.body ?? {}) as OperationBody;
    const asset = requireAsset(body.assetId);
    if (!body.bankTxId?.trim()) throw new HttpError(400, 'bankTxId is required');
    if (!body.amount?.trim()) throw new HttpError(400, 'amount is required');
    const operatorAccount = body.account?.trim() ? requireL1Account(body.account) : undefined;
    const result = await payments.creditBankDeposit({
      assetId: asset.assetId,
      bankTxId: body.bankTxId,
      amount: body.amount,
      ...(body.reference ? { reference: body.reference } : {}),
      ...(operatorAccount ? { account: operatorAccount } : {}),
      ...(body.currency ? { currency: body.currency } : {}),
      ...(body.valueDate ? { valueDate: body.valueDate } : {}),
      ...(body.senderName ? { senderName: body.senderName } : {}),
      ...(body.statementHash ? { statementHash: body.statementHash } : {}),
    });
    return result;
  });

  app.post('/payment-intents', async (request) => {
    const payments = requirePayments();
    const body = (request.body ?? {}) as OperationBody;
    const asset = requireAsset(body.assetId);
    const account = requireL1Account(body.account);
    if (!body.amount?.trim()) throw new HttpError(400, 'amount is required');
    if (!body.method?.trim()) throw new HttpError(400, 'method is required');
    return payments.createPaymentIntent({
      assetId: asset.assetId,
      account,
      amount: body.amount,
      method: body.method,
      ...(body.idempotencyKey ? { idempotencyKey: body.idempotencyKey } : {}),
    });
  });

  app.get('/payment-intents/:id', async (request) => {
    const payments = requirePayments();
    const { id } = request.params as { id: string };
    return payments.getPaymentIntent(id);
  });

  app.post('/payment-intents/:id/settle', async (request) => {
    requireBankAuthority(request.headers);
    const payments = requirePayments();
    const { id } = request.params as { id: string };
    return payments.settleDelayed(id);
  });

  app.get('/payment-methods', async (request) => {
    const payments = requirePayments();
    const query = request.query as { assetId?: string };
    const asset = requireAsset(query.assetId);
    return { methods: await payments.paymentMethods(asset.assetId) };
  });

  app.post('/webhooks/stripe', async (request, reply) => {
    const payments = requirePayments();
    const raw = (request as unknown as { rawBody?: Buffer }).rawBody ?? Buffer.from('');
    const result = await payments.handleWebhook(
      'stripe',
      raw,
      request.headers as Record<string, string | undefined>,
    );
    return reply.status(200).send(result);
  });

  // ── Direct BIG sale: CNY via Stripe WeChat Pay, auto-paid on L1 ───────────

  app.get('/big-buy/config', async () => requireBigSales().configView());

  app.post('/big-buy/orders', async (request) => {
    const bigSales = requireBigSales();
    const body = (request.body ?? {}) as OperationBody;
    const account = requireBigBuyAccount(body.account);
    if (!body.amount?.trim()) throw new HttpError(400, 'amount is required');
    return bigSales.createOrder({
      account,
      amount: body.amount,
      ...(body.idempotencyKey ? { idempotencyKey: body.idempotencyKey } : {}),
    });
  });

  app.get('/big-buy/orders', async (request) => {
    const bigSales = requireBigSales();
    const query = request.query as { account?: string; limit?: string };
    const account = requireBigBuyAccount(query.account);
    const limit = Math.min(50, Math.max(1, Number(query.limit ?? 20) || 20));
    return { items: await bigSales.listOrders(account, limit) };
  });

  app.get('/big-buy/orders/:id', async (request) => {
    const bigSales = requireBigSales();
    const { id } = request.params as { id: string };
    const query = request.query as { account?: string };
    return bigSales.getOrder(id, requireBigBuyAccount(query.account));
  });

  app.post('/big-buy/orders/:id/settle', async (request) => {
    requireBankAuthority(request.headers);
    const bigSales = requireBigSales();
    const { id } = request.params as { id: string };
    return bigSales.settleOrder(id);
  });

  app.get('/bridge/status', async (request) => {
    const query = request.query as { assetId?: string };
    const asset = requireAsset(query.assetId);
    return bridgeStatus(asset);
  });

  /**
   * Deposit address for the `/deposit` page (`services/ethBridge.ts`).
   *
   * `per-user` derives a BIP32 address for the L1 account, so the address — not
   * the sender — attributes an exchange-origin ERC-20 deposit. `static` returns
   * the shared custody address.
   */
  app.get('/deposit-address', async (request) => {
    const query = request.query as { account?: string; assetId?: string };
    const account = requireL1Account(query.account);
    const asset = requireDepositAsset(query.assetId);
    // An unwrap pays native BIG back to this account and the issuer proves the
    // payout with a confirmed output for its pubkey hash. A PQ address envelope
    // does not expose that hash, so a PQ account could never be verified: fail
    // before allocating an address that would take the user's ERC-20.
    if (asset.bridge) {
      // Never allocate an address the worker cannot pay out or that the
      // operator has paused: the user would send ERC-20 into custody with no
      // settlement path.
      if (!bridgeUnwrapReady) {
        throw new HttpError(
          503,
          'bridge unwrap is not enabled on this deployment: the L1 payout signer is not configured',
        );
      }
      if (asset.bridge.paused) {
        throw new HttpError(409, 'the BIG bridge is paused; try again later');
      }
      try {
        Address.fromBase58(l1Params, account);
      } catch {
        throw new HttpError(
          400,
          'bridge unwrap requires a legacy EC (base58) L1 account so the L1 payout can be verified',
        );
      }
    }
    const memo = asset.depositMemo ? { memo: asset.depositMemo } : {};
    const evmSources = evmDepositSources(asset);
    const source = evmSources[0];
    // An asset can carry both a bank rail and an ERC-20 rail (e.g. USD-X via
    // bank USD or USDC on Ethereum). The EVM rail's address model wins when it
    // exists; legacy top-level fields apply otherwise.
    const perUser = source
      ? source.depositAddressMode === 'per-user'
      : (asset.depositAddressMode ?? 'static') === 'per-user';

    if (perUser) {
      const xpub = source?.depositXpub ?? asset.depositXpub ?? options.depositXpub;
      if (!xpub) {
        throw new HttpError(503, 'per-user deposit addresses are not configured: set DEPOSIT_XPUB');
      }
      try {
        const record = await ensureDepositAddress({
          store,
          asset,
          xpub,
          path: source?.depositXpubPath ?? asset.depositXpubPath ?? options.depositXpubPath ?? '0',
          chain: evmSources.length > 0 || asset.depositKind === 'evm' ? 'ethereum' : asset.assetId,
          now,
        }, account);
        return {
          address: displayAddress(record.address),
          ...(source
            ? {
              chain: 'ethereum',
              contract: source.contract,
              ...(source.label ? { label: source.label } : {}),
            }
            : {}),
          ...memo,
        };
      } catch (error) {
        throw new HttpError(
          503,
          `deposit address derivation failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const address = source?.depositAddress ?? source?.custodyAddress
      ?? asset.depositAddress ?? asset.custodyAddress;
    if (!address) throw new HttpError(404, `no deposit address configured for ${asset.assetId}`);
    // A shared ERC-20 address has no memo, so a transfer to it cannot say which
    // L1 account it belongs to: attributing it by sender credits an exchange
    // hot wallet (or an address that cannot be paid on L1 at all). Refuse to
    // hand out an address whose deposits we cannot credit, instead of losing
    // them in custody.
    if (evmSources.length > 0 || asset.depositKind === 'evm') {
      throw new HttpError(
        503,
        `static EVM deposits are not creditable for ${asset.assetId}: `
          + 'enable depositAddressMode="per-user" (DEPOSIT_XPUB) so each account has its own address',
      );
    }
    return { address: displayAddress(address), ...memo };
  });

  /**
   * Deposit history for the `/deposit` page: display units, and the page's
   * `pending | credited | failed` vocabulary. Amounts use the L1 scale, which
   * is the amount the user will see credited.
   */
  app.get('/deposits', async (request) => {
    const query = request.query as {
      account?: string;
      assetId?: string;
      limit?: string;
      chain?: string;
    };
    const account = requireL1Account(query.account);
    const assetFilter = (query.assetId ?? '').trim().toLowerCase();
    const chainFilter = (query.chain ?? '').trim().toLowerCase();
    const limit = Math.min(200, Math.max(1, Number(query.limit ?? 50) || 50));
    const operations = await store.listDeposits(
      account,
      assetFilter || undefined,
      limit,
      chainFilter ? { chain: chainFilter } : undefined,
    );

    const items = operations
      .map((op) => {
        const asset = findAssetConfig(assets, op.assetId);
        const status = op.status === 'completed'
          ? 'credited'
          : op.status === 'refunded'
            ? 'refunded'
            : op.status === 'failed'
              ? 'failed'
              : 'pending';
        return {
          hash: op.ref?.txHash ?? op.externalRef ?? op.id,
          amount: formatAmount(op.l1AmountRaw, asset?.l1Decimals ?? 6),
          status,
          kind: op.kind,
          ...(op.kind === 'unwrap' ? { direction: 'unwrap' } : {}),
          ...(op.payoutRef ? { payoutHash: op.payoutRef } : {}),
          ...(op.status === 'completed' ? { creditedAt: op.updatedAt } : {}),
        };
      });

    return { items };
  });

  app.get('/balances', async (request) => {
    const account = requireAccount((request.query as { account?: string }).account);
    const items = [];
    for (const asset of enabled()) {
      const balance = await store.getHolderBalance(asset.assetId, account);
      items.push({
        assetId: asset.assetId,
        available: (balance?.availableRaw ?? 0n).toString(),
        pending: (balance?.pendingRaw ?? 0n).toString(),
      });
    }
    return { items };
  });

  app.get('/statement', async (request) => {
    const query = request.query as { account?: string; limit?: string };
    const account = requireAccount(query.account);
    const limit = Math.min(200, Math.max(1, Number(query.limit ?? 50) || 50));
    const operations = await store.listOperations(account, limit);
    return {
      items: operations.map((op) => ({
        id: op.id,
        assetId: op.assetId,
        direction: DIRECTIONS[op.kind],
        amount: op.l1AmountRaw,
        status: op.status,
        at: op.createdAt,
        ...(op.externalRef || op.payoutRef ? { hash: op.externalRef ?? op.payoutRef } : {}),
      })),
    };
  });

  app.post('/transfers', async (request) => {
    // A distributor transfer is a write against a holder's balance. Two gates:
    //
    // 1. A shared bearer (the token shipped in the web bundle) cannot prove it
    //    owns the account it debits, so transfers require account-bound auth.
    // 2. Without a configured transfer executor the operation could never
    //    settle, leaving the debit in `pending` forever. Refuse instead of
    //    accepting work the service cannot complete.
    if (auth.mode === 'bearer') {
      throw new HttpError(
        403,
        'transfers require account-bound auth: set AUTH_MODE=hmac (a shared bearer cannot prove account ownership)',
      );
    }
    if (!options.transfersEnabled) {
      throw new HttpError(
        501,
        'transfers are not configured: wire the distributor settlement executor before enabling this route',
      );
    }
    const body = (request.body ?? {}) as OperationBody;
    const account = requireAccount(body.account);
    const asset = requireAsset(body.assetId);
    const amount = requireAmount(body.amount);
    const to = (body.to ?? '').trim();
    if (!to) throw new HttpError(400, 'recipient is required');
    if (body.idempotencyKey) {
      const existing = await idempotent(body.idempotencyKey);
      if (existing) return { id: existing.id, status: existing.status };
    }
    const timestamp = now();
    const op: Operation = {
      id: newId(),
      kind: 'transfer',
      assetId: asset.assetId,
      account,
      amountRaw: amount.toString(),
      l1AmountRaw: amount.toString(),
      // The executor needs the recipient; dropping it turned every transfer
      // into a payment to the empty address.
      externalRef: to,
      ...(body.idempotencyKey ? { idempotencyKey: body.idempotencyKey } : {}),
      status: 'pending',
      attempts: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    // Debit and enqueue in one write: a holder's balance must never be held by
    // an operation that was not recorded, or vice versa.
    const reserved = await store.putTransfer(op, amount);
    if (reserved === 'insufficient') throw new HttpError(409, 'insufficient balance');
    if (reserved === 'replay') throw new HttpError(409, 'operation already exists');
    return { id: op.id, status: op.status };
  });

  app.post('/mint-requests', async (request) => {
    requireMintAuthority(request.headers);
    const body = (request.body ?? {}) as OperationBody;
    const account = requireAccount(body.account);
    const asset = requireAsset(body.assetId);
    const amount = requireAmount(body.amount);
    if (body.idempotencyKey) {
      const existing = await idempotent(body.idempotencyKey);
      if (existing) return { id: existing.id, status: existing.status };
    }
    const reserve = await store.getReserve(asset.assetId);
    if (!reserve) throw new HttpError(409, 'no reserve credited for this asset; deposit first');
    const caps = { maxSupplyRaw: asset.maxSupplyRaw, maxMintRaw: asset.maxMintRaw };
    if (!canMint(reserve, amount) || !withinCaps(reserve, amount, caps)) {
      throw new HttpError(409, 'mint exceeds the reserve or the asset cap');
    }
    // The reserve is debited only when the mint executor confirms the block;
    // recording the intent first keeps the request replayable.
    const op = await createOperation('mint', {
      assetId: asset.assetId,
      account,
      amountRaw: amount.toString(),
      l1AmountRaw: amount.toString(),
    }, body.idempotencyKey);
    return { id: op.id, status: op.status };
  });

  /**
   * Signed redemption: the destination is bound to the L1 account by an L1-key
   * signature, and the nonce/hash is stored so it cannot be replayed. This is
   * the only path that authorizes a treasury release.
   *
   * The signature proves *who* chose the destination; it does not prove the
   * tokens were returned. The intent therefore names the L1 funding transaction,
   * and the release is refused unless that transaction pays the exact token and
   * amount to the issuer's redemption address at finality. Its
   * `(chain, txHash, logIndex)` is unique, so one L1 return backs one release.
   */
  app.post('/redeem-intents', async (request) => {
    const body = (request.body ?? {}) as OperationBody;
    const account = requireAccount(body.account);
    const asset = requireAsset(body.assetId);
    const amount = requireAmount(body.amount);
    if (body.idempotencyKey) {
      const existing = await idempotent(body.idempotencyKey);
      if (existing) return { id: existing.id, status: existing.status };
    }
    if (!body.keyType || !body.publicKey || !body.signature) {
      throw new HttpError(400, 'keyType, publicKey and signature are required');
    }

    const intent: RedeemIntent = {
      domain: REDEEM_INTENT_DOMAIN,
      network: options.network ?? 'Test',
      assetId: asset.assetId,
      account,
      amountRaw: amount.toString(),
      destination: (body.destination ?? '').trim(),
      l1TxHash: (body.l1TxHash ?? '').trim(),
      nonce: (body.nonce ?? '').trim(),
      expiry: Number(body.expiry),
    };

    const fields = validateIntentFields(intent, Date.now());
    if (!fields.ok) throw new HttpError(400, fields.error);

    const proof = {
      keyType: body.keyType,
      publicKey: body.publicKey,
      signature: body.signature,
    };
    const verified = verifyRedeemIntent(intent, proof);
    if (!verified.ok) throw new HttpError(401, verified.error);

    if (!options.verifyRedemption) {
      throw new HttpError(
        503,
        'redemption is not configured: the issuer needs L1_URL + a redemption address to verify the L1 return',
      );
    }
    const isBridge = !!asset.bridge;
    /** On-chain totalSupply read for a bridge wrap; undefined otherwise. */
    let wrapOnChain: bigint | undefined;
    /** `min(config, contract.cap())`, stored with the admission. */
    let wrapEffectiveCap: bigint | undefined;
    // Checked before anything is stored or debited: accepting the intent would
    // make the wallet's L1 return unspendable and the release impossible.
    if (isBridge) {
      if (!bridgeWrapReady) {
        throw new HttpError(
          503,
          'the BIG bridge is not enabled on this deployment: no ERC-20 mint adapter is configured',
        );
      }
      if (asset.bridge!.paused) {
        throw new HttpError(409, 'the BIG bridge is paused; try again later');
      }
      if (amount < asset.bridge!.minWrapRaw || amount > asset.bridge!.maxWrapRaw) {
        throw new HttpError(
          400,
          `wrap amount must be between ${asset.bridge!.minWrapRaw} and ${asset.bridge!.maxWrapRaw} (smallest units)`,
        );
      }
      // The contract cap bounds **cumulative minted** supply, not the ledger
      // supply (which falls on unwrap because the token is held in custody, not
      // burned). Checking the ledger alone admitted a wrap that then reverted
      // on chain, stranding the user's L1 BIG. Use the on-chain total plus
      // already-recorded in-flight mints; without a probe, fail closed.
      const probe = options.bridgeProbe;
      if (!probe) {
        throw new HttpError(
          503,
          'the BIG bridge cannot verify the ERC-20 supply cap: set ETH_RPC_URL on the issuer',
        );
      }
      let onChain: bigint;
      try {
        onChain = await probe.totalSupply(asset);
        wrapOnChain = onChain;
      } catch (error) {
        throw new HttpError(
          503,
          `the BIG bridge could not read the ERC-20 supply: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      // The configured cap can be higher than the immutable contract cap (a
      // typo, or a cap changed at deployment). Admitting against the config
      // alone would take the user's L1 BIG and then revert the mint on chain.
      let contractCap: bigint | undefined;
      if (probe.supplyCap) {
        try {
          contractCap = await probe.supplyCap(asset);
        } catch (error) {
          throw new HttpError(
            503,
            `the BIG bridge could not read the ERC-20 cap: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const effectiveCap = contractCap !== undefined && contractCap < asset.maxSupplyRaw
        ? contractCap
        : asset.maxSupplyRaw;
      // Reserve capacity for every unsettled wrap whose mint may still land —
      // the same number `/bridge/status` reports as headroom and the same one
      // the in-transaction admission uses. A `failed` wrap with a recorded
      // payout is retried, so its capacity cannot be handed to a newer wrap; if
      // it already landed it is in `onChain`, and counting it again is merely
      // conservative (the wallet is refused, never a stranded L1 payment).
      const capReservingWrap = await store.sumCapReservingBridgeMints(asset.assetId);
      if (onChain + capReservingWrap + amount > effectiveCap) {
        throw new HttpError(409, 'wrap would exceed the ERC-20 cumulative mint cap; contact the issuer');
      }
      const reserve = await store.getReserve(asset.assetId);
      if ((reserve?.supplyRaw ?? 0n) + amount > effectiveCap) {
        throw new HttpError(409, 'wrap would exceed the asset supply cap; contact the issuer');
      }
      wrapEffectiveCap = effectiveCap;
    } else if (options.redemptionReady !== true) {
      throw new HttpError(
        503,
        'redemption is not enabled on this deployment: no treasury release is configured '
          + '(TREASURY_RELEASE_COMMAND + ALLOW_LIVE_TREASURY=1)',
      );
    }

    const timestamp = now();
    const op: Operation = {
      id: newId(),
      // A bridge asset turns the signed intent into a wrap: the L1 funding is
      // the native BIG return and the destination receives the ERC-20.
      kind: isBridge ? 'wrap' : 'redeem',
      assetId: asset.assetId,
      account,
      amountRaw: amount.toString(),
      l1AmountRaw: amount.toString(),
      destination: intent.destination,
      ref: { chain: 'l1-order', txHash: intent.l1TxHash, logIndex: 0 },
      ...(body.idempotencyKey ? { idempotencyKey: body.idempotencyKey } : {}),
      status: 'pending',
      attempts: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    const check = await options.verifyRedemption(op, asset);
    if (check.status === 'pending') {
      throw new HttpError(
        409,
        'the L1 funding transfer is not confirmed yet; retry shortly',
        true,
      );
    }
    if (check.status !== 'ok' || check.txHash === undefined || check.logIndex === undefined) {
      throw new HttpError(
        409,
        `no confirmed L1 transfer of ${amount.toString()} to the ${asset.assetId} `
          + `${isBridge ? 'bridge custody' : 'redemption'} address`,
      );
    }

    // Store the outpoint the verifier actually matched (canonical hash + real
    // output index), never the client's spelling or a hardcoded index 0. The
    // unique index then enforces "one matched return, one release".
    op.ref = { chain: 'l1-order', txHash: check.txHash, logIndex: check.logIndex };

    // Nonce, intent hash, L1 funding ref, pending operation and the (optional)
    // holder-balance debit are one atomic write, so a worker cannot claim a
    // release before its debit is committed. A wrap also credits the reserve in
    // that same transaction: the L1 BIG is already observed in custody.
    const stored = await store.putRedeemRequest({
      assetId: asset.assetId,
      account,
      nonce: intent.nonce,
      intentHash: bytesToHex(intentHash(intent).getBytes()),
      destination: intent.destination,
      amountRaw: amount.toString(),
      expiry: intent.expiry,
      operationId: op.id,
      createdAt: timestamp,
    }, op, isBridge ? 0n : amount, isBridge && wrapOnChain !== undefined && wrapEffectiveCap !== undefined
      ? { reserveDeltaRaw: amount, admission: { onChainRaw: wrapOnChain, maxSupplyRaw: wrapEffectiveCap } }
      : undefined);
    if (!stored.ok) {
      if (stored.reason === 'exceeds-cap') {
        // The in-transaction check is the authoritative one: a concurrent
        // admission could have consumed the remaining capacity after the
        // pre-check above.
        throw new HttpError(409, 'wrap would exceed the ERC-20 cumulative mint cap; contact the issuer');
      }
      throw new HttpError(409, 'redeem intent nonce, hash or L1 funding was already used');
    }
    return { id: op.id, status: op.status };
  });

  // Kept for compatibility, but a destination cannot be authorized without a
  // signature. Redirect callers to the signed-intent path instead of debiting
  // a balance that could never be released.
  app.post('/redeem-requests', async () => {
    throw new HttpError(400, 'redeem requires a signed intent: POST /redeem-intents');
  });

  app.get('/transfers/:id', async (request) => {
    const { id } = request.params as { id: string };
    const op = await store.getOperation(id);
    if (!op) throw new HttpError(404, `unknown operation: ${id}`);
    return { id: op.id, status: op.status };
  });

  return app;
}

/** Idempotency guard used by the deposit watcher before it creates anything. */
export async function alreadyObserved(store: Store, chain: string, txHash: string, logIndex: number): Promise<boolean> {
  return !!(await store.findOperationByKey(chainKey({ chain, txHash, logIndex })));
}

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly retryable = false) {
    super(message);
    this.name = 'HttpError';
  }
}
