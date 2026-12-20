/**
 * P2P settlement engine (docs/p2p.md).
 *
 *   POST /orders                              seller posts a signed limit order
 *                                             (optional orderId+txid: the order
 *                                              was anchored on L1-SOCIAL by the
 *                                              seller — docs/p2p.md §11)
 *   POST /orders/:orderId/cancel              seller withdraws an ACTIVE order
 *                                             (optional txid, same chain path)
 *   GET  /orders                              admin: list open orders
 *   GET  /public/orders                       wallet: list open orders (no PII, no sig)
 *   POST /orders/:orderId/match               buyer matches (derives escrow)
 *   POST /swaps/:swapId/transitions           signed state transition
 *   POST /swaps/mine                          wallet: party-scoped swap list
 *   POST /swaps/get                           wallet: one party-scoped swap
 *   POST /swaps/:swapId/payment-instructions  buyer: reveal the seller's payment profile (docs/p2p.md §11)
 *   POST /swaps/:swapId/proof                 buyer: claim payment → PAYMENT_CLAIMED
 *   POST /swaps/:swapId/confirm               seller: confirm receipt → PAYMENT_VERIFIED
 *   POST /swaps/:swapId/dispute               party: freeze the swap
 *   POST /swaps/:swapId/dispute/resolve       admin: arbitration (release | refund)
 *   POST /swaps/:swapId/escrow/context        party: escrow signing context (receiveAddress, presigned)
 *   POST /swaps/:swapId/escrow/presign        seller: pre-sign both spend skeletons (settlement closure)
 *   POST /swaps/:swapId/escrow/cosign         party: co-sign a spend → engine broadcasts + settles
 *   POST /profiles                            seller: upsert a CNY collection profile
 *   POST /profiles/mine                       seller: list own profiles
 *   GET  /swaps/:swapId                       admin: swap view (PII redacted)
 *   GET  /swaps?limit=                        admin: latest state per swap
 *
 * Only the engine (or the seller for lock/expire/refund) can advance a swap;
 * the state machine is append-only and every durable transition is anchored as
 * a `social.p2p-swap` record through the injected `anchor` hook — anchor
 * failure fails the transition (the chain record is the durable seed).
 *
 * Fiat rails (docs/p2p.md §7): the buyer pays the seller directly and the
 * seller's own confirmation is the fiat signal — same shape on every rail
 * (WeChat, Alipay, bank); they differ only in conflict evidence (§4).
 * The engine never touches fiat; it enforces instructions → proof → confirm,
 * freezes on dispute, and releases tokens only after the seller (or an
 * arbitration outcome) has confirmed payment.
 */
import Fastify, { type FastifyInstance } from "fastify";
import { pathToFileURL } from "node:url";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  isNonPublicLiteral,
  nonPublicEndpointReason,
  publicOnlyFetch,
} from "./netguard.js";
import { hexToBytes } from "did";
import { pqPubFromDid } from "did/pq";
import { PQKey, Utils } from "bigt-ai-ts";
import type { Escrow } from "bigt-ai-ts";
import {
  P2P_ORDER_ID_RE,
  checkP2pFill,
  compareAmounts,
  subtractAmounts,
  escrowDepositAmount,
  grantAllows,
  machineConfirm,
  normalizeAutoReleasePolicy,
  validatePairingGrant,
  validatePaymentVerdict,
  validateP2pOrderRecord,
  type PaymentVerdict,
  type P2pOrderRecord,
  type VerdictCheck,
  type VerdictExpectation,
} from "p2p-protocol";
import { verifyRecordSig } from "record-sig";
import {
  ACTION_STATUS,
  DEDICATED_ACTIONS,
  canTransition,
  statusForAction,
} from "./state.js";
import {
  reputationDetail,
  reputationForDid,
  reputationFromEvents,
  type ReputationReport,
} from "./reputation.js";
import {
  RATE_LIMIT,
  RATE_LIMIT_READ,
  RATE_WINDOW_MS,
  ReplayGuard,
  validateSignedRequest,
  verifyFundsProof,
  type RateLimits,
} from "./sign.js";
import { PgNonceStore, type NonceStore } from "./nonceStore.js";
import { escrowAddress, settlementParams } from "./escrow.js";
import {
  assembleSpend,
  awaitConfirmed,
  broadcastSpend,
  buildSkeleton,
  destAddress,
  engineSigner,
  engineSignerFor,
  keyFromDid,
  verifyParticipantSig,
  vaultFor,
  type EscrowKind,
} from "./escrowSpend.js";
import {
  HttpChainClient,
  confirmedTxToAddress,
  verifyChainLock,
  verifyChainPayment,
  verifyPaymentOutput,
  type ChainClient,
  type ChainEvidence,
} from "./chain.js";
import { checkDidTokenFunds, type FundsSnapshot } from "./funds.js";
import {
  FIAT_RAILS,
  isFiatRail,
  type CnyRail,
  type EscrowSigning,
  type PaymentInstructions,
  type PaymentProfile,
  type PaymentVerification,
  type P2pOrder,
  type P2pSwapEvent,
  type P2pSwapView,
  type StoredPairing,
  type SwapAction,
  type SwapCursor,
} from "./types.js";
import type { SettlementStore } from "./store.js";

export interface OrderTxCheck {
  txid: string;
  sellerDid: string;
  orderId: string;
  status: "OPEN" | "CANCELLED";
  /** OPEN only: the terms the seller anchored must equal the request's. */
  terms?: {
    giveToken: string;
    giveAmount: string;
    giveChain: string;
    wantCurrency: string;
    wantAmount: string;
    wantRail: string;
    validUntil: number;
  };
}

/** One engine-driven read of the party's own rail app (docs/p2p.md §12). */
export interface DeviceReadArgs {
  grant: Pick<StoredPairing, "endpoint" | "deviceId" | "token">;
  side: "buyer" | "seller";
  rail: string;
  expected: VerdictExpectation;
  evidenceKind?: PaymentVerdict["evidenceKind"];
  receiptVerified?: boolean;
  /** Read the screen tree (default) or the payee's receipt notification (docs/p2p.md §12). */
  via?: "screen" | "notification";
  /** Transport for the endpoint calls; the engine passes a public-only fetch. */
  fetchImpl?: typeof fetch;
}

export interface DeviceReadResult {
  verdict: PaymentVerdict;
  check: VerdictCheck;
  captures?: string[];
  entry?: unknown;
}

export interface SettlementDeps {
  store: SettlementStore;
  env?: NodeJS.ProcessEnv;
  guard?: ReplayGuard;
  /** Persisted nonce set so a restart cannot replay a signed request (§18.1). */
  nonceStore?: NonceStore;
  chain?: ChainClient | null;
  /** L0 clients that must all agree on a lock/payment proof (`SETTLEMENT_L0_QUORUM` > 1); null = quorum unavailable. */
  proofChains?: () => ChainClient[] | null;
  now?: () => number;
  log?: boolean;
  /** Anchor a swap event on chain (returns the txid). Default: no-op. */
  anchor?: (event: P2pSwapEvent) => Promise<{ txid?: string } | void>;
  /**
   * Treat an anchor failure as non-fatal (`SETTLEMENT_ANCHOR_MODE=best-effort`):
   * L1-SOCIAL is the evidence log, while the money leg is L0, so a down or
   * unfunded anchor must not block the settlement. The event is then stored
   * without a chain record (docs/p2p.md §8/§14). Default (false): fail-closed —
   * the store never holds a state the durable chain seed lacks.
   */
  anchorBestEffort?: boolean;
  /**
   * Confirm a seller-anchored order/cancel txid on L1-SOCIAL. When present,
   * POST /orders and /orders/:id/cancel require the txid to land before the
   * index advances (docs/p2p.md §11). Default: no check (mock mode).
   */
  verifyTx?: (txid: string) => Promise<boolean>;
  /**
   * Stronger intake gate: confirm the txid AND prove the confirmed block
   * carries the exact `social.p2p-order` record the request claims (author =
   * seller, orderId, status, terms). Preferred over `verifyTx` when present.
   */
  verifyOrderTx?: (
    check: OrderTxCheck,
  ) => Promise<{ ok: boolean; error?: string }>;
  /** Bounded polls for verifyTx before 409 (default 4; tests set 1). */
  orderTxTries?: number;
  /**
   * Read the party's rail app through their paired mobile-mcp endpoint (§12).
   * Default: p2p-verify's `connectFromGrant` + `verifyPayment`. Tests inject a
   * fake so no device is ever touched.
   */
  readDevice?: (args: DeviceReadArgs) => Promise<DeviceReadResult>;
  /** Mutable watch-loop state surfaced by /capabilities (replay.ts sync). */
  watchState?: {
    height: number | null;
    hash: string | null;
    lastRunAt: number | null;
    lastError: string | null;
  };
}

const ORDER_ID_RE = P2P_ORDER_ID_RE;
const SWAP_ID_RE = /^swap-[0-9a-f]{16}$/;
const TXID_RE = /^[0-9a-f]{64}$/i;

/**
 * `SETTLEMENT_ANCHOR_MODE` — how a failed L1-SOCIAL swap anchor is treated
 * (docs/p2p.md §8/§14):
 *  - `best-effort` (default): log and store the event without a chain record —
 *    L1-SOCIAL is the evidence/attestation log, the value leg is L0, so an
 *    unfunded/down anchor node must not block a settlement;
 *  - `required`: fail closed (the store never holds a state the chain seed
 *    lacks — the old behavior);
 *  - `off`: never anchor (L0-only deploy).
 * Unknown/absent → `best-effort`.
 */
export type AnchorMode = "required" | "best-effort" | "off";

export function normalizeAnchorMode(
  v: string | undefined,
  store?: string,
): AnchorMode {
  const m = (v ?? "").trim().toLowerCase();
  if (store === "blob") {
    // Blob mode keeps swap events only in memory; L1-SOCIAL is their sole durable copy.
    if (m && m !== "required") {
      throw new Error(
        `SETTLEMENT_ANCHOR_MODE=${m} is unsafe with SETTLEMENT_STORE=blob: unanchored swap events are lost on restart`,
      );
    }
    return "required";
  }
  return m === "required" || m === "off" ? m : "best-effort";
}

/**
 * `SETTLEMENT_RATE_LIMIT` / `SETTLEMENT_RATE_LIMIT_READ` — signed requests
 * allowed per DID per 60s window, split by class (writes default `RATE_LIMIT` =
 * 10; reads default `RATE_LIMIT_READ` = 120). The guard is process-local
 * (docs/p2p.md §18.1); per-DID caps are a throttle, not a sybil defence (a DID
 * is a free key), so the write cap stays low while the reads the honest client
 * polls are generous. Unknown/invalid → the built-in defaults.
 */
export function rateLimitsFromEnv(env: NodeJS.ProcessEnv): RateLimits {
  const num = (v: string | undefined, d: number) => {
    const n = Number((v ?? "").trim());
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : d;
  };
  return {
    write: num(env.SETTLEMENT_RATE_LIMIT, RATE_LIMIT),
    read: num(env.SETTLEMENT_RATE_LIMIT_READ, RATE_LIMIT_READ),
  };
}

/** Receipt/QR cap as data-URL characters (≈512 KiB binary image). */
const MAX_RECEIPT_CHARS = 700_000;

const PUBLIC_ORDER_STATUSES = new Set(["ACTIVE", "MATCHED", "CANCELLED"]);

/**
 * Decode a `data:image/…;base64,…` receipt to its bytes, or null when the
 * payload is not base64. The anchored hash is taken over these bytes — not
 * over the data-URL string — so `sha256 <the image file>` reproduces it
 * (docs/p2p.md §14).
 */
function receiptBytes(receipt: string): Buffer | null {
  const comma = receipt.indexOf(",");
  if (comma < 0 || !receipt.slice(0, comma).endsWith(";base64")) return null;
  const payload = receipt.slice(comma + 1).replace(/\s+/g, "");
  if (!payload) return null;
  const bytes = Buffer.from(payload, "base64");
  if (!bytes.length) return null;
  // Buffer.from is lenient — round-trip to reject payloads that were not
  // actually base64 (URL-safe alphabets, truncated padding, garbage).
  if (
    bytes.toString("base64").replace(/=+$/, "") !== payload.replace(/=+$/, "")
  )
    return null;
  return bytes;
}

function redact(swap: P2pSwapEvent): P2pSwapView {
  const { receiveAddress: _r, ...view } = swap;
  return view;
}

/** A PQ (ML-DSA-87) escrow key from a did:key, or null (classic/Ed25519 unsupported here). */
function escrowKeyFromDid(did: string | undefined): PQKey | null {
  if (!did) return null;
  try {
    return PQKey.fromPrefixedPublicKey(pqPubFromDid(did));
  } catch {
    return null;
  }
}

/**
 * Default device reader (docs/p2p.md §12): p2p-verify against the party's own
 * paired endpoint. Imported lazily — an engine without the worker, or a test
 * injecting a fake reader, never loads it.
 */
async function defaultDeviceRead(
  args: DeviceReadArgs,
): Promise<DeviceReadResult> {
  const { connectFromGrant, verifyPayment, verifyPaymentViaNotification } =
    await import("p2p-verify");
  const gateway = await connectFromGrant(
    args.grant,
    args.fetchImpl ? { fetchImpl: args.fetchImpl } : {},
  );
  const spec = {
    side: args.side,
    rail: args.rail as "wechat" | "alipay" | "bank",
    expected: args.expected,
    ...(args.evidenceKind ? { evidenceKind: args.evidenceKind } : {}),
    ...(args.receiptVerified !== undefined
      ? { receiptVerified: args.receiptVerified }
      : {}),
  };
  try {
    // WeChat hides its accessibility tree, so the payee's receipt notification
    // (`notification_list`) is the readable signal on that rail (docs/p2p.md §12).
    return args.via === "notification"
      ? await verifyPaymentViaNotification(gateway, spec)
      : await verifyPayment(gateway, spec);
  } finally {
    gateway.close?.();
  }
}

export { isNonPublicIp, nonPublicEndpointReason } from "./netguard.js";

/** Swap states in which a buyer's claim can hold the seller's escrow hostage. */
const OPEN_SWAP_STATUSES = new Set([
  "MATCHED",
  "ESCROW_LOCKED",
  "PAYMENT_PENDING",
  "PAYMENT_CLAIMED",
]);

/**
 * Per-IP sliding-window cap. The per-DID caps are a throttle, not a sybil
 * defence (a DID is a free key), so bound the actual resource (HTTP + the PQ
 * verify) by client IP; `0` disables it. The IP comes from `request.ip` (Fastify
 * reads `X-Forwarded-For` when `trustProxy` is on — the deploy is behind Caddy,
 * the engine binds loopback).
 */
function makeIpLimiter(limit: number, windowMs: number, now: () => number) {
  const hits = new Map<string, number[]>();
  return (ip: string): boolean => {
    if (limit <= 0) return true;
    const t = now();
    const arr = (hits.get(ip) ?? []).filter((x) => t - x < windowMs);
    if (arr.length >= limit) {
      hits.set(ip, arr);
      return false;
    }
    arr.push(t);
    hits.set(ip, arr);
    return true;
  };
}

/** `0` = off, `all` = every hop, unset/`1` = loopback + private ranges (Caddy, docker bridge), else an IP/CIDR list. */
export function trustProxyFromEnv(raw: string | undefined): boolean | string {
  const v = raw?.trim() ?? "";
  if (v === "0") return false;
  if (v === "all") return true;
  if (v === "" || v === "1") return "loopback,uniquelocal";
  return v;
}

/** Unknown values keep disputes open — never auto-settle by typo. */
export function normalizeDisputeDefault(
  raw: string | undefined,
): "none" | "refund" | "release" {
  const v = raw?.trim();
  return v === "refund" || v === "release" ? v : "none";
}

export async function buildApp(deps: SettlementDeps): Promise<FastifyInstance> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const guard =
    deps.guard ?? new ReplayGuard(now, rateLimitsFromEnv(env), deps.nonceStore);
  // Hydrate the nonce set before serving, so a nonce accepted before a restart
  // is still rejected (docs/p2p.md §18.1).
  if (!deps.guard && deps.nonceStore) {
    guard.hydrate(await deps.nonceStore.load());
  }
  // Trust the deploy's reverse proxy (Caddy) for the client IP; the engine binds
  // loopback. SETTLEMENT_TRUST_PROXY=0 when exposed directly.
  const app = Fastify({
    logger: deps.log ?? env.SETTLEMENT_LOG === "1",
    trustProxy: trustProxyFromEnv(env.SETTLEMENT_TRUST_PROXY),
  });

  // Per-IP cap (docs/p2p.md §27.4): bounds floods the per-DID throttle cannot.
  const ipLimit = Number(env.SETTLEMENT_IP_RATE_LIMIT ?? 600);
  if (Number.isFinite(ipLimit) && ipLimit > 0) {
    const allowIp = makeIpLimiter(ipLimit, RATE_WINDOW_MS, now);
    app.addHook("onRequest", async (request, reply) => {
      if (request.url === "/healthz") return;
      if (!allowIp(request.ip))
        return reply.code(429).send({ error: "rate limit exceeded (ip)" });
    });
  }

  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (req, body, done) => {
      (req as { rawBody?: string }).rawBody = body as string;
      try {
        done(null, JSON.parse(body as string));
      } catch (e) {
        done(e as Error, undefined);
      }
    },
  );

  const corsOrigins = new Set(
    (
      env.CORS_ORIGIN ??
      "http://localhost:3000,http://127.0.0.1:3000,http://localhost,http://127.0.0.1"
    )
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  // Any https subdomain of CORS_ORIGIN_DOMAIN (default bigt.ai) is allowed; empty disables it.
  const corsDomain = (env.CORS_ORIGIN_DOMAIN ?? "bigt.ai")
    .trim()
    .toLowerCase()
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const corsDomainRe = corsDomain
    ? new RegExp("^https://([a-z0-9-]+\\.)*" + corsDomain + "$")
    : null;
  app.addHook("onRequest", async (req, reply) => {
    const origin = req.headers.origin;
    if (!origin || !(corsOrigins.has(origin) || corsDomainRe?.test(origin)))
      return;
    reply.header("access-control-allow-origin", origin);
    reply.header("vary", "origin");
    if (req.method === "OPTIONS") {
      reply.header("access-control-allow-methods", "GET,HEAD,POST,OPTIONS");
      reply.header(
        "access-control-allow-headers",
        String(req.headers["access-control-request-headers"] ?? "*"),
      );
      reply.header("access-control-max-age", "600");
      return reply.code(204).send();
    }
  });

  const engineDid = () => env.SETTLEMENT_ENGINE_DID?.trim() || "";
  const adminToken = () => env.SETTLEMENT_ADMIN_TOKEN?.trim() || "";

  /**
   * Enabled fiat collection methods (docs/p2p.md §11). Unset or empty → all
   * (an env file that forgets the line must not silently kill the rails);
   * `SETTLEMENT_FIAT_RAILS=wechat,stripe` restricts. The older
   * `SETTLEMENT_CNY_RAILS` name is still read as a fallback.
   */
  function fiatRails(): string[] {
    // Compose forwards the newer variable even when a legacy env file only
    // sets SETTLEMENT_CNY_RAILS. Prefer whichever variable is actually set.
    const primary = env.SETTLEMENT_FIAT_RAILS;
    const raw = primary && primary.trim() ? primary : env.SETTLEMENT_CNY_RAILS;
    if (raw === undefined || !raw.trim()) return [...FIAT_RAILS];
    const rails = raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      // Old deployment envs advertised `paypal`; treat it as Stripe so an
      // upgrade does not silently drop the USD collection rail.
      .map((s) => (s === "paypal" ? "stripe" : s))
      .filter((s) => (FIAT_RAILS as readonly string[]).includes(s));
    return [...new Set(rails)];
  }

  /**
   * Advisory token-giver balance check (docs/p2p.md §11):
   * `SETTLEMENT_ORDER_FUNDS_CHECK=off|warn|reject` (default reject).
   * A positive insufficient read rejects a new sell ad / a match; an
   * unreachable node or unknown token metadata is never a rejection — the
   * confirmed escrow lock remains the settlement gate.
   */
  const fundsCheckMode = (env.SETTLEMENT_ORDER_FUNDS_CHECK ?? "reject")
    .trim()
    .toLowerCase();
  const fundsCache = new Map<string, { at: number; value: FundsSnapshot }>();
  async function giverFunds(
    did: string,
    token: string,
    chainName: string,
    amount: string,
    opts: { fresh?: boolean; fundsHash?: string } = {},
  ): Promise<FundsSnapshot> {
    if (!deps.chain || chainName.trim().toUpperCase() !== "L0") {
      return {
        checked: false,
        sufficient: false,
        available: "0",
        reason: "only L0 balances are checked",
      };
    }
    const fundsHash = opts.fundsHash?.trim().toLowerCase() || undefined;
    const key = `${did}|${fundsHash ?? ""}|${token}|${chainName}|${amount}`;
    const hit = fundsCache.get(key);
    if (!opts.fresh && hit && now() - hit.at < 30_000) return hit.value;
    const value = await checkDidTokenFunds(deps.chain, {
      did,
      token,
      amount,
      ...(fundsHash ? { fundsHash } : {}),
    });
    fundsCache.set(key, { at: now(), value });
    if (fundsCache.size > 1000) fundsCache.clear();
    return value;
  }

  /** Buyer-facing payment instructions for a CNY swap (PII: party-scoped only). */
  function paymentWindowSec(swap: P2pSwapEvent): number {
    // The ad's payment window (timeLimit → payWindowSec) wins over the engine
    // default, so the buyer gets the time the seller advertised (docs/p2p.md).
    const envTtl = Number(env.SETTLEMENT_CNY_REMARK_TTL ?? "900");
    return swap.payWindowSec && swap.payWindowSec > 0
      ? Math.floor(swap.payWindowSec)
      : Number.isFinite(envTtl) && envTtl > 0
      ? Math.floor(envTtl)
      : 900;
  }

  /**
   * The window deadline for an issue time. `payBy` in the frozen snapshot is
   * computed from the same instant as the `instructions` event's `at`, so the
   * buyer's deadline and the sweep's expiry can never disagree.
   */
  function paymentDeadlineAt(swap: P2pSwapEvent, issuedAt: number): number {
    return (Math.floor(issuedAt / 1000) + paymentWindowSec(swap)) * 1000;
  }

  /**
   * The payment deadline for a pending swap — the **single** rule used by
   * instruction reads, manual expiry and the sweep.
   *
   *  · a frozen snapshot is authoritative (the buyer's `payBy`);
   *  · a legacy swap is provable only from its anchored ad window
   *    (`payWindowSec`) plus the instructions event's issue time — an
   *    env-derived window was never recorded, and using today's config would
   *    guess the deadline;
   *  · anything else (no snapshot and no provable window, or an unreadable
   *    store) has **no** deadline: the escrow waits for reconciliation instead
   *    of expiring/refunding on a guess.
   */
  async function pendingDeadline(swap: P2pSwapEvent): Promise<number | null> {
    try {
      const frozen = await deps.store.getSwapInstructions(swap.swapId);
      if (frozen) return frozen.payBy * 1000;
    } catch {
      return null;
    }
    if (!swap.payWindowSec || swap.payWindowSec <= 0) return null;
    const issuedAt = [...(await deps.store.events(swap.swapId))]
      .reverse()
      .find((event) => event.eventType === "instructions")?.at;
    if (issuedAt === undefined) return null;
    return paymentDeadlineAt(swap, issuedAt);
  }

  async function expiryDeadline(swap: P2pSwapEvent): Promise<number | null> {
    if (swap.status === "PAYMENT_PENDING") return pendingDeadline(swap);
    const duration = secondsMs(env.SETTLEMENT_CNY_EXPIRE_AFTER, 3600);
    return duration > 0 ? swap.at + duration : null;
  }

  /**
   * Build the payment destination for a swap. Called **once**, when the buyer
   * first pulls instructions: the result is frozen in the store before it is
   * returned, so re-reads cannot drift when the seller edits their profile
   * (docs/p2p.md §9). Amount/currency/remark/payBy belong to the snapshot for
   * the same reason.
   */
  function buildInstructions(
    swap: P2pSwapEvent,
    profile: PaymentProfile,
    remark: string,
    payBySec: number,
    /** The instant `payBy` was derived from (and the event's `at`). */
    issuedAt: number,
  ): PaymentInstructions {
    return {
      method: profile.method,
      rail: swap.wantRail ?? profile.method,
      accountName: profile.accountName,
      account: profile.account,
      ...(profile.bankName ? { bankName: profile.bankName } : {}),
      ...(profile.qr ? { qr: profile.qr } : {}),
      amount: swap.wantAmount ?? "",
      currency: swap.wantCurrency ?? "",
      remark,
      payBy: payBySec,
      issuedAt,
    };
  }

  /** The public read shape — never the snapshot's bookkeeping. `serverNow` /
   *  `serverNowMs` (engine clock) let a client translate the frozen deadline
   *  into its own clocks using elapsed time only, so a skewed device clock
   *  cannot keep a stale destination on screen past the engine's window. */
  function instructionsView(ins: PaymentInstructions, nowMs: number) {
    return {
      method: ins.method,
      rail: ins.rail,
      accountName: ins.accountName,
      account: ins.account,
      ...(ins.bankName ? { bankName: ins.bankName } : {}),
      ...(ins.qr ? { qr: ins.qr } : {}),
      amount: ins.amount,
      currency: ins.currency,
      remark: ins.remark,
      payBy: ins.payBy,
      serverNow: Math.floor(nowMs / 1000),
      serverNowMs: nowMs,
    };
  }

  /**
   * The per-swap reference the buyer must carry. `remark` is store-only (never
   * anchored), so a blob-mode projection rebuild loses the copy on the swap
   * event; the frozen instructions snapshot is then the authoritative source
   * for party-facing reads, proofs and verdict expectations.
   */
  async function frozenRemark(
    swap: P2pSwapEvent,
    strict = false,
  ): Promise<string | undefined> {
    if (swap.remark) return swap.remark;
    if (!isFiatRail(swap.wantRail)) return undefined;
    if (
      swap.status !== "PAYMENT_PENDING" &&
      swap.status !== "PAYMENT_CLAIMED" &&
      swap.status !== "PAYMENT_VERIFIED"
    )
      return undefined;
    try {
      return (await deps.store.getSwapInstructions(swap.swapId))?.remark;
    } catch (e) {
      // List reads must not fail on a store hiccup; the proof/verdict paths
      // pass `strict` so an outage is a retryable 503, never a bogus mismatch.
      if (strict) throw e;
      return undefined;
    }
  }

  function escrowFor(
    sellerDid?: string,
    buyerDid?: string,
    engineHexOverride?: string,
  ): string | undefined {
    const seller = escrowKeyFromDid(sellerDid);
    const buyer = escrowKeyFromDid(buyerDid);
    const engineHex =
      (engineHexOverride ?? "").trim() || env.SETTLEMENT_ENGINE_PUBKEY?.trim();
    if (!seller || !buyer || !engineHex) return undefined;
    try {
      const engine = PQKey.fromPrefixedPublicKey(hexToBytes(engineHex));
      return escrowAddress([seller, buyer, engine], 2);
    } catch {
      return undefined;
    }
  }

  async function persist(
    event: P2pSwapEvent,
    prepared?: () => void,
  ): Promise<P2pSwapEvent> {
    let stored = event;
    await deps.store.appendEvent(event, async () => {
      let txid: string | undefined;
      if (deps.anchor) {
        try {
          const res = await deps.anchor(event);
          txid = res?.txid;
        } catch (e) {
          // L1-SOCIAL carries the *evidence/attestation* log; the value leg is
          // L0 (escrow + fiat). In best-effort mode an anchor failure (node down,
          // anchor key unfunded) is logged and the event is stored without a
          // chain record, so the L0 settlement still advances. `required` keeps
          // the fail-closed default (docs/p2p.md §8/§14).
          if (!deps.anchorBestEffort) throw e;
          console.warn(
            `p2p-engine: anchor failed (best-effort — storing without chain record): ${
              e instanceof Error ? e.message : String(e)
            }`,
          );
        }
      }
      stored = txid ? { ...event, txid } : event;
      prepared?.();
      return stored;
    });
    return stored;
  }

  //────────── escrow settlement closure (docs/p2p.md) ────────────────────────
  // The wallet pre-signs the two deterministic spend skeletons at lock; the
  // engine holds the second signature (its key is the 2-of-3's engine
  // participant), broadcasts the assembled transaction, and moves the state
  // machine only after CONFIRMED. Everything fails closed before a broadcast.

  const enginePubkeyHex = () => env.SETTLEMENT_ENGINE_PUBKEY?.trim() || "";

  /** May this swap's escrow address still hold (or be about to hold) funds? */
  function holdsEscrow(s: P2pSwapEvent): boolean {
    if (
      s.status === "ESCROW_RELEASED" ||
      s.status === "COMPLETED" ||
      s.status === "ESCROW_REFUNDED"
    )
      return false;
    if ((s.status === "CANCELLED" || s.status === "EXPIRED") && !s.escrowTxHash)
      return false;
    return true;
  }

  // Rolling cap on engine co-signs: a stolen process cannot drain every escrow in one sweep.
  const cosignMax = Number(env.SETTLEMENT_COSIGN_MAX_PER_HOUR ?? 120);
  const cosignTimes: number[] = [];
  function takeCosignSlot(): boolean {
    if (!Number.isFinite(cosignMax) || cosignMax <= 0) return true;
    const t = now();
    while (cosignTimes.length && t - cosignTimes[0] >= 3_600_000)
      cosignTimes.shift();
    if (cosignTimes.length >= cosignMax) return false;
    cosignTimes.push(t);
    return true;
  }

  function auditCosign(info: Record<string, unknown>): void {
    app.log.warn(info, "escrow cosign");
    const url = env.SETTLEMENT_COSIGN_ALERT_URL?.trim();
    if (!url) return;
    void fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "escrow_cosign", ...info }),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {});
  }

  /** Confirmation wait for one spend (SETTLEMENT_ESCROW_POLL_MS, default 25s). */
  function escrowPollOpts(): { pollMs: number; intervalMs: number } {
    const raw = Number(env.SETTLEMENT_ESCROW_POLL_MS ?? "");
    const pollMs = Number.isFinite(raw) && raw >= 0 ? raw : 25_000;
    return { pollMs, intervalMs: 2_000 };
  }

  type EscrowContext = { vault: Escrow; engineKey: PQKey };
  type SettleResult =
    | { ok: true; status: string; txHash: string | null; pending: boolean }
    | { ok: false; code: number; reason: string };

  /**
   * Rebuild this swap's vault and check it against the lock: the engine's own
   * key must be a participant and the derived address must be the one the
   * seller funded — anything else is a key/config mismatch, never a spend.
   */
  function escrowContext(
    swap: P2pSwapEvent,
  ): EscrowContext | { code: number; reason: string } {
    // Prefer the swap's PINNED engine key (rotation-safe, docs/p2p.md §26/§27);
    // legacy/unpinned swaps fall back to the current key.
    const declared = enginePubkeyHex();
    const pinned = swap.enginePubkey?.trim() || "";
    const pubHex = pinned || declared;
    if (!pubHex) {
      return { code: 503, reason: "engine escrow key not configured" };
    }
    const vault = vaultFor(swap.sellerDid, swap.buyerDid, pubHex);
    if (!vault)
      return {
        code: 409,
        reason: "swap has no escrow vault (non-PQ party key)",
      };
    let engineKey: PQKey | null;
    if (!pinned || pinned === declared) {
      // The current key — engineSigner also validates KEY against PUBKEY so a
      // misconfigured pair is reported instead of silently failing.
      try {
        engineKey = engineSigner(env);
      } catch (e) {
        return { code: 503, reason: (e as Error).message };
      }
    } else {
      // A rotated/retained key must be present in the keyring to be used.
      engineKey = engineSignerFor(env, pinned);
    }
    if (!engineKey) {
      return {
        code: 503,
        reason:
          "engine holds no key for this swap's pinned enginePubkey (a retired key must be in SETTLEMENT_ENGINE_KEYS)",
      };
    }
    if (vault.indexOf(engineKey) < 0) {
      return { code: 503, reason: "engine key is not an escrow participant" };
    }
    if (
      !swap.escrowAddress ||
      vault.address(settlementParams(env)).toBase58() !== swap.escrowAddress
    ) {
      return {
        code: 409,
        reason: "escrow address does not match the vault keys",
      };
    }
    return { vault, engineKey };
  }

  /** Persist the spend's tx hash (and the signature that made it) before waiting —
   *  the restart path: a crash after broadcast must still find the transaction. */
  async function rememberSpend(
    swap: P2pSwapEvent,
    fields: Partial<EscrowSigning>,
  ): Promise<void> {
    const existing = await deps.store.getEscrowSigning(swap.swapId);
    await deps.store.putEscrowSigning({
      swapId: swap.swapId,
      refundAddress: fields.refundAddress || existing?.refundAddress || "",
      releaseSig: fields.releaseSig || existing?.releaseSig || "",
      refundSig: fields.refundSig || existing?.refundSig || "",
      releaseSignerDid:
        fields.releaseSignerDid || existing?.releaseSignerDid || "",
      refundSignerDid:
        fields.refundSignerDid || existing?.refundSignerDid || "",
      sellerDid: existing?.sellerDid || swap.sellerDid || "",
      releaseTxHash:
        fields.releaseTxHash !== undefined
          ? fields.releaseTxHash
          : existing?.releaseTxHash ?? null,
      refundTxHash:
        fields.refundTxHash !== undefined
          ? fields.refundTxHash
          : existing?.refundTxHash ?? null,
      createdAt: existing?.createdAt ?? now(),
      updatedAt: now(),
    });
  }

  /** CONFIRMED → move the state machine (release then completes CNY swaps). */
  async function finishSettle(
    swap: P2pSwapEvent,
    kind: EscrowKind,
    txHash: string,
    actorDid: string,
  ): Promise<SettleResult> {
    const target = kind === "release" ? "ESCROW_RELEASED" : "ESCROW_REFUNDED";
    const latest = (await deps.store.getSwap(swap.swapId)) ?? swap;
    if (latest.status !== target && !canTransition(latest.status, target)) {
      if (
        latest.status === "ESCROW_REFUNDED" ||
        latest.status === "COMPLETED"
      ) {
        // Already settled by a previous attempt — idempotent success.
        return { ok: true, status: latest.status, txHash, pending: false };
      }
      return {
        ok: false,
        code: 409,
        reason: `cannot ${latest.status} → ${target}`,
      };
    }
    if (latest.status === target)
      return { ok: true, status: latest.status, txHash, pending: false };
    const evidence: Partial<P2pSwapEvent> =
      kind === "release" ? { releaseTxHash: txHash } : { refundTxHash: txHash };
    let stored = await persist({
      ...latest,
      ...evidence,
      seq: latest.seq + 1,
      status: target,
      eventType: kind === "release" ? "release" : "refund",
      actorDid,
      at: now(),
    });
    // Fiat rails have no payout step — the seller already got the fiat,
    // so `complete` closes the loop while the engine is the acting signer.
    if (
      kind === "release" &&
      isFiatRail(stored.wantRail) &&
      canTransition(stored.status, "COMPLETED")
    ) {
      stored = await persist({
        ...stored,
        seq: stored.seq + 1,
        status: "COMPLETED",
        eventType: "complete",
        actorDid,
        at: now(),
      });
    }
    return { ok: true, status: stored.status, txHash, pending: false };
  }

  /**
   * The settlement closure: rebuild the agreed spend, verify the caller's (or
   * the stored presigned) signature over the exact bytes, add the engine's,
   * broadcast, and only move the state machine once CONFIRMED. With no chain
   * client wired (mem/test mode) it falls back to the plain unproved
   * transition — the same behavior `escrow_lock` has there.
   */
  async function settleEscrow(opts: {
    swap: P2pSwapEvent;
    kind: EscrowKind;
    /** Caller's signature over the skeleton; null → the stored presign. */
    sigHex: string | null;
    /** Whose signature `sigHex` is (recorded so the hook can re-verify later). */
    signerDid: string;
    signerKey: PQKey | null;
    refundAddress?: string;
    actorDid: string;
  }): Promise<SettleResult> {
    const { swap, kind } = opts;
    const target = kind === "release" ? "ESCROW_RELEASED" : "ESCROW_REFUNDED";
    const row = await deps.store.getEscrowSigning(swap.swapId);
    const priorTx =
      kind === "release"
        ? row?.releaseTxHash ?? null
        : row?.refundTxHash ?? null;
    if (!canTransition(swap.status, target)) {
      // A retry after a finished spend (client lost the response, hook raced a
      // cosign): report the stored outcome instead of a spurious conflict.
      const settled =
        (kind === "release" &&
          (swap.status === "ESCROW_RELEASED" || swap.status === "COMPLETED")) ||
        (kind === "refund" && swap.status === "ESCROW_REFUNDED");
      if (settled)
        return {
          ok: true,
          status: swap.status,
          txHash: priorTx,
          pending: false,
        };
      return {
        ok: false,
        code: 409,
        reason: `cannot ${swap.status} → ${target}`,
      };
    }
    if (kind === "release") {
      const reason = frozen(swap);
      if (reason)
        return { ok: false, code: 422, reason: `swap frozen: ${reason}` };
    }
    if (!deps.chain) {
      const stored = await persist({
        ...swap,
        seq: swap.seq + 1,
        status: target,
        eventType: kind === "release" ? "release" : "refund",
        actorDid: opts.actorDid,
        at: now(),
      });
      return { ok: true, status: stored.status, txHash: null, pending: false };
    }

    const ctx = escrowContext(swap);
    if ("code" in ctx) return { ok: false, code: ctx.code, reason: ctx.reason };
    if (!swap.escrowTxHash || !swap.escrowAddress) {
      return { ok: false, code: 409, reason: "swap has no locked escrow" };
    }
    const toBase58 =
      kind === "release" ? swap.receiveAddress ?? "" : opts.refundAddress ?? "";
    const to = toBase58 ? destAddress(toBase58) : null;
    if (!to) {
      return {
        ok: false,
        code: kind === "release" ? 409 : 400,
        reason:
          kind === "release"
            ? "swap has no receive address"
            : "refundAddress required",
      };
    }

    const submitted =
      kind === "release" ? row?.releaseTxHash : row?.refundTxHash;
    const sigHex =
      opts.sigHex ??
      (kind === "release" ? row?.releaseSig || null : row?.refundSig || null);

    // A transaction we already broadcast: wait on it instead of rebuilding —
    // the same skeleton would produce the same bytes anyway (idempotent).
    if (submitted) {
      const out = await awaitConfirmed(
        deps.chain,
        submitted,
        to,
        escrowPollOpts(),
      );
      if (out.confirmed)
        return finishSettle(swap, kind, out.txHash, opts.actorDid);
      // The status endpoint can lag the output/address indexes. Both fallback
      // proofs must still identify the exact transaction we broadcast.
      const proof = await verifyPaymentOutput(deps.chain, {
        txHash: submitted,
        toAddress: toBase58,
        token: swap.giveToken ?? "",
        amount: swap.giveAmount ?? "",
      });
      if (proof.ok) {
        app.log.info(
          { swapId: swap.swapId, kind, txHash: submitted, via: "output" },
          "escrow settled",
        );
        return finishSettle(swap, kind, submitted, opts.actorDid);
      }
      // Check the same transaction in the recipient's address index.
      const nodeTx = await confirmedTxToAddress(
        deps.chain,
        toBase58,
        submitted,
      );
      if (nodeTx) {
        app.log.info(
          { swapId: swap.swapId, kind, txHash: nodeTx, via: "index" },
          "escrow settled",
        );
        return finishSettle(swap, kind, nodeTx, opts.actorDid);
      }
      if (out.status !== "DROPPED") {
        app.log.warn(
          {
            swapId: swap.swapId,
            kind,
            status: out.status,
            reason: out.reason,
            output: proof.reason,
          },
          "escrow hook: settlement deferred",
        );
        return {
          ok: true,
          status: swap.status,
          txHash: out.txHash,
          pending: true,
        };
      }
      // Dropped (reorg/conflict): rebuild below and resubmit the same bytes.
    }

    if (!sigHex)
      return { ok: false, code: 409, reason: `no stored ${kind} signature` };
    let signerKey = opts.signerKey;
    for (const did of [opts.signerDid, swap.sellerDid ?? ""]) {
      if (signerKey || !did) break;
      try {
        signerKey = keyFromDid(did);
      } catch {
        // classic/Ed25519 did — cannot hold an escrow key; keep looking
      }
    }
    if (!signerKey) return { ok: false, code: 409, reason: "no escrow signer" };
    const signerIdx = ctx.vault.indexOf(signerKey);
    const engineIdx = ctx.vault.indexOf(ctx.engineKey);
    if (signerIdx < 0 || signerIdx === engineIdx) {
      return {
        ok: false,
        code: 409,
        reason: "signer is not an escrow participant",
      };
    }

    const skeleton = await buildSkeleton({
      chain: deps.chain,
      vault: ctx.vault,
      escrowAddress: swap.escrowAddress,
      escrowTxHash: swap.escrowTxHash,
      to,
    });
    if (!skeleton) {
      return {
        ok: false,
        code: 409,
        reason: "escrow output not found (lock unconfirmed or already spent)",
      };
    }
    if (!verifyParticipantSig(skeleton.sighash, sigHex, signerKey)) {
      return {
        ok: false,
        code: 422,
        reason: `${kind} signature does not verify`,
      };
    }
    if (!takeCosignSlot()) {
      return {
        ok: false,
        code: 429,
        reason:
          "engine co-sign cap reached (SETTLEMENT_COSIGN_MAX_PER_HOUR); settlement deferred",
      };
    }
    const engineSig = Utils.HEX.encode(
      ctx.engineKey.sign(skeleton.sighash).serialize(),
    );
    assembleSpend(
      ctx.vault,
      skeleton.tx,
      new Map([
        [signerIdx, sigHex],
        [engineIdx, engineSig],
      ]),
    );
    const txHash = skeleton.tx.getHash().toString();
    try {
      await broadcastSpend(deps.chain, skeleton.tx);
    } catch (e) {
      return {
        ok: false,
        code: 502,
        reason: `broadcast failed: ${String(e).slice(0, 160)}`,
      };
    }
    auditCosign({
      swapId: swap.swapId,
      kind,
      txHash,
      to: toBase58,
      token: swap.giveToken,
      amount: swap.giveAmount,
      signerDid: opts.signerDid,
      actorDid: opts.actorDid,
    });
    await rememberSpend(
      swap,
      kind === "release"
        ? {
            releaseSig: sigHex,
            releaseSignerDid: opts.signerDid,
            releaseTxHash: txHash,
          }
        : {
            refundSig: sigHex,
            refundSignerDid: opts.signerDid,
            refundAddress: toBase58,
            refundTxHash: txHash,
          },
    );
    const out = await awaitConfirmed(deps.chain, txHash, to, escrowPollOpts());
    if (out.confirmed) return finishSettle(swap, kind, txHash, opts.actorDid);
    // Check the recipient's confirmed output from this exact transaction.
    const proof = await verifyPaymentOutput(deps.chain, {
      txHash,
      toAddress: toBase58,
      token: swap.giveToken ?? "",
      amount: swap.giveAmount ?? "",
    });
    if (proof.ok) {
      app.log.info(
        { swapId: swap.swapId, kind, txHash, via: "output" },
        "escrow settled",
      );
      return finishSettle(swap, kind, txHash, opts.actorDid);
    }
    const nodeTx = await confirmedTxToAddress(deps.chain, toBase58, txHash);
    if (nodeTx) {
      app.log.info(
        { swapId: swap.swapId, kind, txHash: nodeTx, via: "index" },
        "escrow settled",
      );
      return finishSettle(swap, kind, nodeTx, opts.actorDid);
    }
    app.log.warn(
      {
        swapId: swap.swapId,
        kind,
        status: out.status,
        reason: out.reason,
        output: proof.reason,
      },
      "escrow hook: settlement deferred",
    );
    return { ok: true, status: swap.status, txHash, pending: true };
  }

  // ── background workers: status-scoped, paginated scans ────────────────────
  // The workers used to read the newest 500 swaps and filter in memory, so a
  // long tail of finished swaps could push an older eligible one (a verified
  // swap waiting for its presigned release, a claim waiting for its dispute
  // timer) out of every tick. The store filters by status, and a keyset cursor
  // walks the whole eligible set. The cursor is **kept across ticks**: hitting
  // the per-tick page cap resumes where it stopped instead of rescanning the
  // same front page forever.
  function positiveInt(raw: string | undefined, fallback: number): number {
    const n = Number(raw?.trim() || fallback);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  }
  const WORKER_PAGE = positiveInt(env.SETTLEMENT_WORKER_PAGE, 200);
  const WORKER_MAX_PAGES = positiveInt(env.SETTLEMENT_WORKER_MAX_PAGES, 25);
  /** Statuses the escrow hook settles (release / refund). */
  const SETTLE_SCAN_STATUSES = [
    "PAYMENT_VERIFIED",
    "EXPIRED",
    "CANCELLED",
  ] as const;
  /** Statuses the conflict sweep may act on (expiry / auto-dispute / disputes). */
  const SWEEP_SCAN_STATUSES = [
    "MATCHED",
    "ESCROW_LOCKED",
    "PAYMENT_PENDING",
    "PAYMENT_CLAIMED",
  ] as const;
  /** Per-worker continuation position (`undefined` = start from the newest). */
  const settleScan: { cursor?: SwapCursor } = {};
  const sweepScan: { cursor?: SwapCursor } = {};

  async function scanSwaps(
    statuses: readonly string[],
    visit: (swap: P2pSwapEvent) => Promise<void>,
    scan: { cursor?: SwapCursor },
  ): Promise<void> {
    for (let page = 0; page < WORKER_MAX_PAGES; page++) {
      const rows = await deps.store.listSwapsByStatus(
        statuses,
        WORKER_PAGE,
        scan.cursor,
      );
      for (const swap of rows) await visit(swap);
      if (rows.length < WORKER_PAGE) {
        scan.cursor = undefined; // whole eligible set scanned
        return;
      }
      const last = rows[rows.length - 1];
      scan.cursor = { at: last.at, swapId: last.swapId };
    }
    app.log.warn(
      { statuses, pages: WORKER_MAX_PAGES, cursor: scan.cursor },
      "worker scan paused at its page cap; resuming next tick",
    );
  }

  // ── escrow settlement hook ────────────────────────────────────────────────
  // Finishes pre-signed swaps while nobody is watching: release at
  // PAYMENT_VERIFIED, refund at EXPIRED or after a post-lock CANCELLED (the
  // cancel settles through the same refund spend — docs/p2p.md §9). A swap
  // only qualifies when the seller presigned at lock (no stored row → the
  // parties drive it), so e2e/manual flows behave exactly as before.
  // SETTLEMENT_ESCROW_HOOK_MS=0 (the default) disables the timer — the tick
  // stays exported for tests.
  const inFlight = new Set<string>();
  /** Set before the first await: a second tick must not start a parallel scan. */
  let settleRunning = false;
  const escrowHookTick = async () => {
    if (settleRunning || inFlight.size || !deps.chain) return;
    settleRunning = true;
    try {
      await scanSwaps(SETTLE_SCAN_STATUSES, settleOne, settleScan);
    } catch (e) {
      app.log.warn({ err: String(e) }, "escrow hook: scan failed");
    } finally {
      settleRunning = false;
    }
  };

  async function settleOne(swap: P2pSwapEvent): Promise<void> {
    const refundable =
      swap.status === "EXPIRED" || swap.status === "CANCELLED";
    if (swap.status !== "PAYMENT_VERIFIED" && !refundable) return;
    if (inFlight.has(swap.swapId)) return;
    const row = await deps.store.getEscrowSigning(swap.swapId);
    if (!row) return;
    const kind: EscrowKind =
      swap.status === "PAYMENT_VERIFIED" ? "release" : "refund";
    const hasSig = kind === "release" ? !!row.releaseSig : !!row.refundSig;
    const hasTx =
      kind === "release" ? !!row.releaseTxHash : !!row.refundTxHash;
    if (!hasSig && !hasTx) return;
    if (kind === "release" && !swap.receiveAddress) return;
    if (kind === "refund" && !row.refundAddress) return;
    inFlight.add(swap.swapId);
    try {
      const signerDid =
        kind === "release" ? row.releaseSignerDid : row.refundSignerDid;
      let signerKey: PQKey | null = null;
      if (signerDid) {
        try {
          signerKey = keyFromDid(signerDid);
        } catch {
          signerKey = null;
        }
      }
      const res = await settleEscrow({
        swap,
        kind,
        sigHex: null,
        signerDid: signerDid || swap.sellerDid || "",
        signerKey,
        refundAddress: row.refundAddress,
        actorDid:
          kind === "release"
            ? engineDid() || swap.sellerDid || ""
            : swap.sellerDid || "",
      });
      if (!res.ok) {
        app.log.warn(
          { swapId: swap.swapId, kind, reason: res.reason },
          "escrow hook: settlement deferred",
        );
      }
    } catch (e) {
      app.log.warn(
        { swapId: swap.swapId, kind, err: String(e) },
        "escrow hook: settlement failed",
      );
    } finally {
      inFlight.delete(swap.swapId);
    }
  }
  app.decorate("escrowHookTick", escrowHookTick);

  const hookRaw = Number(env.SETTLEMENT_ESCROW_HOOK_MS ?? "");
  const hookMs = Number.isFinite(hookRaw) && hookRaw > 0 ? hookRaw : 0;
  if (hookMs > 0) {
    const timer = setInterval(() => void escrowHookTick(), hookMs);
    timer.unref?.();
    const boot = setTimeout(
      () => void escrowHookTick(),
      Math.min(hookMs, 5_000),
    );
    boot.unref?.();
    app.addHook("onClose", async () => {
      clearInterval(timer);
      clearTimeout(boot);
    });
  }

  /** Apply an arbitration outcome and settle the escrow from the stored presign. */
  async function resolveDispute(
    swap: P2pSwapEvent,
    outcome: "release" | "refund",
    arbiterDid?: string,
  ) {
    let stored = await persist({
      ...swap,
      seq: swap.seq + 1,
      ...(outcome === "release" ? { status: "PAYMENT_VERIFIED" as const } : {}),
      eventType: "dispute_resolve",
      actorDid: arbiterDid || engineDid() || undefined,
      arbiterDid: arbiterDid || undefined,
      dispute: "RESOLVED",
      disputeOutcome: outcome,
      at: now(),
    });
    if (
      outcome === "refund" &&
      stored.status !== "EXPIRED" &&
      canTransition(stored.status, "EXPIRED")
    ) {
      // An arbitration refund unwinds the payment states: expire (the engine's
      // act, ordered by the arbiter) then the refund spend brings the tokens
      // home — the seller does not have to be online to be made whole.
      stored = await persist({
        ...stored,
        seq: stored.seq + 1,
        status: "EXPIRED",
        eventType: "expire",
        actorDid: engineDid() || undefined,
        at: now(),
      });
    }
    const row = await deps.store.getEscrowSigning(swap.swapId);
    const res = await settleEscrow({
      swap: stored,
      kind: outcome,
      sigHex: null,
      signerDid:
        (outcome === "release"
          ? row?.releaseSignerDid
          : row?.refundSignerDid) ||
        swap.sellerDid ||
        "",
      signerKey: null,
      refundAddress: row?.refundAddress || "",
      actorDid: engineDid() || swap.sellerDid || "",
    });
    return {
      swapId: swap.swapId,
      status: res.ok ? res.status : stored.status,
      dispute: stored.dispute,
      disputeOutcome: stored.disputeOutcome,
      settled: res.ok && !res.pending,
      txHash: res.ok ? res.txHash : null,
      pending: res.ok ? res.pending : true,
      ...(!res.ok ? { settleReason: res.reason } : {}),
    };
  }

  // ── conflict sweep: deterministic timers, no judgment (docs/p2p.md §12) ──
  // Two rules, both evidence-free, both fail closed:
  //  · a silent pre-payment swap (no claim ∧ no confirm ∧ no dispute) that
  //    idles past SETTLEMENT_CNY_EXPIRE_AFTER expires and refunds — nobody
  //    asserted payment, so the tokens come home to the seller;
  //  · a payment claim the seller never confirms past
  //    SETTLEMENT_CNY_CONFIRM_TIMEOUT opens a dispute — silence always
  //    resolves through the dispute path, NEVER by auto-refunding over a
  //    claim (the buyer may really have paid).
  // The seller's confirm from PAYMENT_PENDING is the rescue hatch for a paid
  // but unclaimed transfer. SETTLEMENT_SWEEP_MS=0 (the default) disables the
  // timer — the tick stays exported for tests.
  function secondsMs(raw: string | undefined, fallbackSec: number): number {
    const n = Number(raw?.trim() || fallbackSec);
    const sec = Number.isFinite(n) ? n : fallbackSec;
    return sec > 0 ? sec * 1000 : 0;
  }

  const sweepInFlight = new Set<string>();
  /** Set before the first await: a second tick must not share the scan cursor. */
  let sweepRunning = false;
  const sweepTick = async () => {
    if (sweepRunning || sweepInFlight.size) return;
    sweepRunning = true;
    const confirmMs = secondsMs(env.SETTLEMENT_CNY_CONFIRM_TIMEOUT, 900);
    // Unarbitrated disputes past SETTLEMENT_DISPUTE_TTL (s) take SETTLEMENT_DISPUTE_DEFAULT; `none` keeps them open.
    const disputeTtlMs = secondsMs(env.SETTLEMENT_DISPUTE_TTL, 259_200);
    const disputeDefault = normalizeDisputeDefault(
      env.SETTLEMENT_DISPUTE_DEFAULT,
    );
    try {
      await scanSwaps(
        SWEEP_SCAN_STATUSES,
        (swap) => sweepOne(swap, { confirmMs, disputeTtlMs, disputeDefault }),
        sweepScan,
      );
    } catch (e) {
      app.log.warn({ err: String(e) }, "sweep: scan failed");
    } finally {
      sweepRunning = false;
    }
  };

  async function sweepOne(
    swap: P2pSwapEvent,
    opts: {
      confirmMs: number;
      disputeTtlMs: number;
      disputeDefault: ReturnType<typeof normalizeDisputeDefault>;
    },
  ): Promise<void> {
    const { confirmMs, disputeTtlMs, disputeDefault } = opts;
    if (sweepInFlight.has(swap.swapId)) return;
    if (swap.dispute && swap.dispute !== "RESOLVED") {
      const due =
        disputeDefault !== "none" &&
        disputeTtlMs > 0 &&
        now() - swap.at >= disputeTtlMs;
      if (
        due &&
        (disputeDefault === "refund" ||
          canTransition(swap.status, "PAYMENT_VERIFIED"))
      ) {
        sweepInFlight.add(swap.swapId);
        try {
          const res = await resolveDispute(swap, disputeDefault);
          app.log.warn(
            {
              swapId: swap.swapId,
              outcome: disputeDefault,
              settled: res.settled,
            },
            "sweep: dispute timed out",
          );
        } catch (e) {
          app.log.warn(
            { swapId: swap.swapId, err: String(e) },
            "sweep: dispute default failed",
          );
        } finally {
          sweepInFlight.delete(swap.swapId);
        }
      }
      return;
    }
    const idle = now() - swap.at;
    if (swap.status === "PAYMENT_CLAIMED") {
      if (confirmMs > 0 && idle >= confirmMs) {
        sweepInFlight.add(swap.swapId);
        try {
          await persist({
            ...swap,
            seq: swap.seq + 1,
            eventType: "dispute_open",
            actorDid: engineDid() || undefined,
            dispute: "OPEN",
            disputeReason: `auto: payment claim unconfirmed for ${Math.round(
              confirmMs / 1000,
            )}s`,
            at: now(),
          });
        } catch (e) {
          app.log.warn(
            { swapId: swap.swapId, err: String(e) },
            "sweep: auto-dispute failed",
          );
        } finally {
          sweepInFlight.delete(swap.swapId);
        }
      }
      return;
    }
    if (
      swap.status !== "MATCHED" &&
      swap.status !== "ESCROW_LOCKED" &&
      swap.status !== "PAYMENT_PENDING"
    )
      return;
    const deadline = await expiryDeadline(swap);
    if (deadline === null || now() < deadline) return;
    sweepInFlight.add(swap.swapId);
    try {
      const stored = await persist({
        ...swap,
        seq: swap.seq + 1,
        status: "EXPIRED",
        eventType: "expire",
        actorDid: engineDid() || undefined,
        at: now(),
      });
      if (swap.escrowTxHash) {
        // Bring the locked tokens home while nobody is watching: the
        // seller's presign finishes the refund; without one it waits for
        // the seller to cosign (nothing is ever self-asserted).
        const row = await deps.store.getEscrowSigning(swap.swapId);
        const res = await settleEscrow({
          swap: stored,
          kind: "refund",
          sigHex: null,
          signerDid: row?.refundSignerDid || swap.sellerDid || "",
          signerKey: null,
          refundAddress: row?.refundAddress || "",
          actorDid: swap.sellerDid || "",
        });
        if (!res.ok)
          app.log.warn(
            { swapId: swap.swapId, reason: res.reason },
            "sweep: refund deferred",
          );
      }
    } catch (e) {
      app.log.warn(
        { swapId: swap.swapId, err: String(e) },
        "sweep: auto-expire failed",
      );
    } finally {
      sweepInFlight.delete(swap.swapId);
    }
  }
  app.decorate("sweepTick", sweepTick);

  const sweepRaw = Number(env.SETTLEMENT_SWEEP_MS ?? "");
  const sweepMs = Number.isFinite(sweepRaw) && sweepRaw > 0 ? sweepRaw : 0;
  if (sweepMs > 0) {
    const timer = setInterval(() => void sweepTick(), sweepMs);
    timer.unref?.();
    const boot = setTimeout(() => void sweepTick(), Math.min(sweepMs, 5_000));
    boot.unref?.();
    app.addHook("onClose", async () => {
      clearInterval(timer);
      clearTimeout(boot);
    });
  }

  /** Trust-model freeze: an open dispute or a refund arbitration pauses
   *  progress. expire/refund/cancel stay available so locked tokens can still
   *  come home. */
  function frozen(swap: P2pSwapEvent): string | null {
    if (swap.disputeOutcome === "refund")
      return "dispute resolved: refund ordered";
    if (swap.dispute && swap.dispute !== "RESOLVED")
      return `dispute ${swap.dispute}`;
    return null;
  }

  const adminIps = new Set(
    (env.SETTLEMENT_ADMIN_IPS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

  function requireAdmin(
    req: { headers: Record<string, unknown>; ip?: string },
    reply: { code: (n: number) => any },
  ): boolean {
    const token = adminToken();
    const given = req.headers["x-settlement-admin-token"];
    const a = Buffer.from(typeof given === "string" ? given : "");
    const b = Buffer.from(token);
    const tokenOk = !!token && a.length === b.length && timingSafeEqual(a, b);
    const ipOk = adminIps.size === 0 || (!!req.ip && adminIps.has(req.ip));
    if (!tokenOk || !ipOk) {
      reply.code(403).send({ error: "admin token required" });
      return false;
    }
    return true;
  }

  const adminDids = new Set(
    (env.SETTLEMENT_ADMIN_DIDS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const secondApprovalAbove = Number(
    env.SETTLEMENT_DISPUTE_2ND_APPROVAL_ABOVE ?? "",
  );
  const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
  const pendingApprovals = new Map<
    string,
    { did: string; outcome: "release" | "refund"; at: number }
  >();

  /**
   * The arbiter behind a money-moving admin act. With `SETTLEMENT_ADMIN_DIDS`
   * set, only a signed request from one of those DIDs counts (the shared token
   * cannot move funds); otherwise the legacy token. Null = already replied.
   */
  function requireArbiter(
    request: { headers: Record<string, unknown>; ip?: string; url: string },
    reply: { code: (n: number) => any },
    body: Record<string, unknown>,
  ): string | null {
    if (!adminDids.size)
      return requireAdmin(request, reply) ? "admin-token" : null;
    if (adminIps.size && !(request.ip && adminIps.has(request.ip))) {
      reply.code(403).send({ error: "arbiter signature required" });
      return null;
    }
    const did = typeof body.did === "string" ? body.did : "";
    if (!adminDids.has(did)) {
      reply.code(403).send({ error: "arbiter signature required" });
      return null;
    }
    const signed = validateSignedRequest(
      body,
      did,
      guard,
      "write",
      request.url.split("?")[0],
    );
    if (!signed.ok) {
      reply.code(signed.status ?? 400).send({ error: signed.error });
      return null;
    }
    return did;
  }

  /** Large disputes need two distinct arbiters agreeing on the outcome. */
  function needsSecondApproval(swap: P2pSwapEvent): boolean {
    if (
      !adminDids.size ||
      !Number.isFinite(secondApprovalAbove) ||
      secondApprovalAbove <= 0
    )
      return false;
    return Number(swap.wantAmount ?? 0) > secondApprovalAbove;
  }

  /** Run a party-submitted proof on the quorum when configured, else on the routed chain client. */
  async function proveOnChain(
    fn: (c: ChainClient) => Promise<ChainEvidence>,
  ): Promise<ChainEvidence> {
    if (!deps.proofChains) return fn(deps.chain!);
    const clients = deps.proofChains();
    if (!clients)
      return {
        ok: false,
        reason:
          "L0 proof quorum unavailable (needs enough healthy nodes incl. a pinned one)",
      };
    const results = await Promise.all(clients.map(fn));
    return results.find((r) => !r.ok) ?? { ok: true };
  }

  app.get("/healthz", async () => ({ ok: true }));

  /**
   * Public capability report (no auth): which rails this engine serves. Fiat
   * rails are engine config (`SETTLEMENT_FIAT_RAILS`); the wallet reads this at
   * boot and hides rails that would only ever fail (docs/p2p.md).
   * `escrow`/`chain` are diagnostics: `chain.l0` false means lock proofs are
   * accepted WITHOUT verification (server.ts escrow_lock), never a prod state.
   */
  app.get("/capabilities", async () => ({
    ok: true,
    rails: [...fiatRails()],
    escrow: !!env.SETTLEMENT_ENGINE_PUBKEY?.trim(),
    /** Public escrow key: the wallet rebuilds the 2-of-3 vault with it. */
    escrowPubkey: env.SETTLEMENT_ENGINE_PUBKEY?.trim() || null,
    /** Chain clients wired: l0 = escrow proof/broadcast, l1 = social anchor,
     *  orderTxVerify = the engine confirms order/cancel txids before indexing. */
    chain: {
      l0: !!deps.chain,
      l1: !!deps.anchor,
      orderTxVerify: !!(deps.verifyTx || deps.verifyOrderTx),
    },
    /** CNY device-verification auto-release policy (`SETTLEMENT_CNY_AUTO_RELEASE_ON`):
     *  whether a qualifying phone read may act as the confirm. Unknown/absent = off. */
    autoReleaseOn: normalizeAutoReleasePolicy(
      env.SETTLEMENT_CNY_AUTO_RELEASE_ON,
    ),
    /** Chain-scan projector position (null until the watcher has run). */
    watch: deps.watchState ? { ...deps.watchState } : null,
  }));

  /**
   * Confirm a seller-anchored order txid: bounded polls of the intake gate (the
   * tx was just submitted, so one 0-wait check would race confirmation).
   * `verifyOrderTx` (full record match) wins over `verifyTx` (confirmation
   * only); with neither there is no chain check (mock/dev).
   */
  async function orderTxVerified(
    check: OrderTxCheck,
  ): Promise<{ ok: boolean; error?: string }> {
    if (!deps.verifyOrderTx && !deps.verifyTx) return { ok: true };
    const tries = Math.max(1, deps.orderTxTries ?? 4);
    let error = "txid not confirmed on L1-SOCIAL";
    for (let i = 0; i < tries; i++) {
      const r = deps.verifyOrderTx
        ? await deps.verifyOrderTx(check)
        : (await deps.verifyTx!(check.txid))
        ? { ok: true }
        : { ok: false, error: "txid not confirmed on L1-SOCIAL" };
      if (r.ok) return { ok: true };
      error = r.error ?? error;
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 500));
    }
    return { ok: false, error };
  }

  app.post("/orders", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const {
      sellerDid,
      giveToken,
      giveAmount,
      giveChain,
      wantCurrency,
      wantAmount,
      wantRail,
      validUntil,
    } = body as any;
    if (typeof sellerDid !== "string" || !sellerDid)
      return reply.code(400).send({ error: "sellerDid required" });
    for (const [k, v] of Object.entries({
      giveToken,
      giveAmount,
      giveChain,
      wantCurrency,
      wantAmount,
      wantRail,
    })) {
      if (typeof v !== "string" || !v)
        return reply.code(400).send({ error: `${k} required` });
    }
    if (
      !/^\d+(\.\d+)?$/.test(String(giveAmount)) ||
      !/^\d+(\.\d+)?$/.test(String(wantAmount)) ||
      giveAmount.length > 100 ||
      wantAmount.length > 100 ||
      compareAmounts(giveAmount, "0") <= 0 ||
      compareAmounts(wantAmount, "0") <= 0
    ) {
      return reply.code(400).send({ error: "amounts must be decimal strings" });
    }
    // rail must be one of the CNY methods configured for this engine
    if (!fiatRails().includes(String(wantRail))) {
      return reply
        .code(400)
        .send({
          error: `wantRail not enabled (one of: ${fiatRails().join(", ")})`,
        });
    }
    if (typeof validUntil !== "number" || validUntil * 1000 <= now()) {
      return reply
        .code(400)
        .send({ error: "validUntil must be in the future (unix seconds)" });
    }
    // Order side (docs/p2p.md): `limit_buy` is a bid — the poster (buyer) pays
    // fiat and must say where the tokens go; the taker (seller) funds the escrow.
    const type = body.type === "limit_buy" ? "limit_buy" : "limit_sell";
    const buyerReceiveAddress =
      type === "limit_buy" ? String(body.receiveAddress ?? "").trim() : "";
    if (
      type === "limit_buy" &&
      (!buyerReceiveAddress || buyerReceiveAddress.length > 128)
    ) {
      return reply
        .code(400)
        .send({ error: "buy order requires receiveAddress (1..128)" });
    }
    if (type === "limit_buy" && !destAddress(buyerReceiveAddress)) {
      return reply
        .code(400)
        .send({ error: "receiveAddress is not a valid address" });
    }
    // Binance-style ad fields: per-order fiat min/max, payment window, terms.
    const dec = (v: unknown) =>
      typeof v === "string" && v.length <= 100 && /^\d+(\.\d+)?$/.test(v)
        ? v
        : undefined;
    const minOrder = dec(body.minOrder);
    const maxOrder = dec(body.maxOrder);
    if (body.minOrder !== undefined && !minOrder)
      return reply
        .code(400)
        .send({ error: "invalid minOrder (decimal string)" });
    if (body.maxOrder !== undefined && !maxOrder)
      return reply
        .code(400)
        .send({ error: "invalid maxOrder (decimal string)" });
    if (
      (minOrder &&
        (compareAmounts(minOrder, "0") <= 0 ||
          compareAmounts(minOrder, wantAmount) > 0)) ||
      (maxOrder &&
        (compareAmounts(maxOrder, "0") <= 0 ||
          (minOrder && compareAmounts(maxOrder, minOrder) < 0)))
    ) {
      return reply.code(400).send({ error: "invalid order limits" });
    }
    const timeLimit =
      body.timeLimit === undefined
        ? undefined
        : Math.floor(Number(body.timeLimit));
    if (
      timeLimit !== undefined &&
      (!Number.isFinite(timeLimit) || timeLimit < 5 || timeLimit > 1440)
    ) {
      return reply
        .code(400)
        .send({ error: "invalid timeLimit (minutes 5..1440)" });
    }
    const remarks =
      typeof body.remarks === "string" && body.remarks.trim()
        ? body.remarks.trim().slice(0, 256)
        : undefined;
    // Multiple payment methods (Binance allows several): a non-empty subset of
    // the engine's enabled rails.
    const wantRails = Array.isArray(body.wantRails)
      ? (body.wantRails as unknown[]).filter(
          (r): r is string => typeof r === "string" && fiatRails().includes(r),
        )
      : undefined;
    if (
      body.wantRails !== undefined &&
      (!wantRails || wantRails.length === 0)
    ) {
      return reply
        .code(400)
        .send({
          error: `wantRails must be a non-empty subset of: ${fiatRails().join(
            ", ",
          )}`,
        });
    }
    // Seller-anchored orders carry the orderId the record already committed to
    // and the L1-SOCIAL txid that landed it; both are optional so the legacy
    // engine-intake path (mock / no chain) keeps working.
    const orderId =
      body.orderId === undefined
        ? `ord-${randomBytes(8).toString("hex")}`
        : String(body.orderId);
    if (!ORDER_ID_RE.test(orderId))
      return reply.code(400).send({ error: "invalid orderId" });
    const txid = body.txid === undefined ? undefined : String(body.txid);
    if (txid !== undefined && !TXID_RE.test(txid))
      return reply.code(400).send({ error: "invalid txid" });
    const signed = validateSignedRequest(
      body,
      sellerDid,
      guard,
      "write",
      request.url.split("?")[0],
    );
    if (!signed.ok)
      return reply.code(signed.status ?? 400).send({ error: signed.error });
    // Legacy EC wallets sign as a derived ML-DSA DID, so the funds proof is what
    // names the wallet's real chain address (docs/p2p.md §11). It is bound by the
    // body signature above; absent means "no proof" (the old DID-key check).
    const fundsProof = verifyFundsProof(body);
    if (!fundsProof.ok)
      return reply.code(400).send({ error: fundsProof.error ?? "invalid funds proof" });
    const fundsHash = fundsProof.hashHex;
    if (txid !== undefined) {
      const gate = await orderTxVerified({
        txid,
        sellerDid,
        orderId,
        status: "OPEN",
        terms: {
          giveToken,
          giveAmount,
          giveChain,
          wantCurrency,
          wantAmount,
          wantRail,
          validUntil,
        },
      });
      if (!gate.ok)
        return reply
          .code(409)
          .send({ error: gate.error ?? "txid not confirmed on L1-SOCIAL" });
    }
    const existing = await deps.store.getOrder(orderId);
    if (existing) {
      // Idempotent re-register of the same order (app retry after a dropped
      // response); a different seller/order collision is a hard conflict.
      if (existing.sellerDid !== sellerDid)
        return reply.code(409).send({ error: "orderId already in use" });
      // The chain projector may have indexed this order before the signed
      // intake arrived (it has no funds proof); attach the verified legacy-EC
      // funding key now so later book reads check the right address.
      if (type === "limit_sell" && fundsHash && existing.fundsHash !== fundsHash) {
        await deps.store.setOrderFundsHash(orderId, fundsHash);
      }
      return reply
        .code(200)
        .send({
          orderId,
          status: existing.status,
          txid: existing.txid ?? txid ?? null,
        });
    }

    // A fiat sell ad is unserviceable without the seller's collection details
    // for every rail it advertises: without this the buyer only learns at
    // payment-instructions, after escrow is already locked. A buy bid's poster
    // pays fiat, so their profile is irrelevant; the taker-seller is checked
    // at match time instead.
    if (type === "limit_sell") {
      const advertised = wantRails?.length ? wantRails : [wantRail];
      const missing: string[] = [];
      for (const rail of advertised) {
        if (!isFiatRail(rail)) continue;
        if (!(await deps.store.getProfile(sellerDid, rail))) missing.push(rail);
      }
      if (missing.length) {
        return reply.code(422).send({
          error: `seller has no payment profile for: ${missing.join(
            ", ",
          )} — save the channel details before listing`,
        });
      }
    }

    // Advisory proof-of-balance for a sell ad (the poster is the token giver).
    // A buy bid's poster pays fiat, so nothing to check here; the taker is
    // checked at match time. `warn` keeps the order but flags it in the public
    // book; `reject` (default) stops an unfunded ad before it is indexed.
    if (type === "limit_sell" && fundsCheckMode !== "off") {
      // The seller locks the advertised amount + the BIG escrow-spend fee.
      const deposit = escrowDepositAmount(giveAmount, giveToken);
      const funds = await giverFunds(
        sellerDid,
        giveToken,
        giveChain,
        deposit,
        { fundsHash },
      );
      if (funds.checked && !funds.sufficient && fundsCheckMode === "reject") {
        return reply.code(409).send({
          error: `seller balance insufficient: ${funds.available} ${giveToken} on ${giveChain} (needs ${deposit} ${giveToken} incl. the escrow fee)`,
        });
      }
    }

    // The escrow participant this order is pinned to (docs/p2p.md §26): the
    // seller's copy when supplied, else the current engine key (legacy intake).
    const enginePin =
      body.enginePubkey === undefined
        ? enginePubkeyHex()
        : String(body.enginePubkey).trim();
    if (enginePin && !/^[0-9a-f]{64,6000}$/.test(enginePin)) {
      return reply
        .code(400)
        .send({ error: "invalid enginePubkey (prefixed PQ pubkey hex)" });
    }

    const order: P2pOrder = {
      orderId,
      type,
      sellerDid,
      giveToken,
      giveAmount,
      giveChain,
      wantCurrency,
      wantAmount,
      wantRail,
      validUntil,
      status: "ACTIVE",
      signature: String(body.signature),
      ...(txid !== undefined ? { txid } : {}),
      ...(enginePin ? { enginePubkey: enginePin } : {}),
      ...(buyerReceiveAddress ? { buyerReceiveAddress } : {}),
      ...(minOrder ? { minOrder } : {}),
      ...(maxOrder ? { maxOrder } : {}),
      ...(timeLimit !== undefined ? { timeLimit } : {}),
      ...(remarks ? { remarks } : {}),
      ...(wantRails ? { wantRails } : {}),
      ...(type === "limit_sell" && fundsHash ? { fundsHash } : {}),
      createdAt: now(),
    };
    await deps.store.createOrder(order);
    return reply
      .code(201)
      .send({
        orderId: order.orderId,
        status: order.status,
        txid: order.txid ?? null,
      });
  });

  app.post<{ Params: { orderId: string } }>(
    "/orders/:orderId/cancel",
    async (request, reply) => {
      const { orderId } = request.params;
      if (!ORDER_ID_RE.test(orderId))
        return reply.code(400).send({ error: "invalid orderId" });
      const body = (request.body ?? {}) as Record<string, unknown>;
      const sellerDid = body.sellerDid;
      if (typeof sellerDid !== "string" || !sellerDid)
        return reply.code(400).send({ error: "sellerDid required" });
      const order = await deps.store.getOrder(orderId);
      if (!order) return reply.code(404).send({ error: "unknown order" });
      if (order.sellerDid !== sellerDid)
        return reply.code(403).send({ error: "not the seller" });
      const txid = body.txid === undefined ? undefined : String(body.txid);
      if (txid !== undefined && !TXID_RE.test(txid))
        return reply.code(400).send({ error: "invalid txid" });
      const signed = validateSignedRequest(
        body,
        sellerDid,
        guard,
        "write",
        request.url.split("?")[0],
      );
      if (!signed.ok)
        return reply.code(signed.status ?? 400).send({ error: signed.error });
      if (order.status === "CANCELLED")
        return reply.code(200).send({ orderId, status: "CANCELLED" });
      if (order.status !== "ACTIVE")
        return reply.code(409).send({ error: `order is ${order.status}` });
      if (txid !== undefined) {
        const gate = await orderTxVerified({
          txid,
          sellerDid,
          orderId,
          status: "CANCELLED",
        });
        if (!gate.ok)
          return reply
            .code(409)
            .send({ error: gate.error ?? "txid not confirmed on L1-SOCIAL" });
      }
      if (!(await deps.store.markOrderCancelled(orderId))) {
        return reply.code(409).send({ error: "order is no longer active" });
      }
      return reply
        .code(200)
        .send({ orderId, status: "CANCELLED", txid: txid ?? null });
    },
  );

  app.get("/orders", async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const status = (request.query as { status?: string })?.status;
    return { orders: await deps.store.listOrders(status) };
  });

  // Public order book for wallet clients: open sell orders carry no PII, so
  // they are readable without the admin token. Defaults to ACTIVE only.
  /**
   * Derived reputation (docs/p2p.md §25) — a pure projection of the swap event
   * log, memoized briefly so the public order book does not rescan the log on
   * every request. PII-free by construction (counts, rates, latencies, public
   * DIDs).
   */
  let repCache: { at: number; map: Map<string, ReputationReport> } | null =
    null;
  async function reputationMap(): Promise<Map<string, ReputationReport>> {
    const ttlMs = 30_000;
    if (repCache && Date.now() - repCache.at < ttlMs) return repCache.map;
    const map = reputationFromEvents(await deps.store.allEvents());
    repCache = { at: Date.now(), map };
    return map;
  }

  /** Compact seller stats for the public order book (badge). */
  function compactReputation(r: ReputationReport) {
    return {
      tier: r.seller.tier,
      trades: r.seller.trades,
      trades30d: r.seller.trades30d,
      completionRate: r.seller.completionRate,
      disputes: r.seller.disputes,
      lostDisputes: r.seller.lostDisputes,
      cancelledBySelf: r.seller.cancelledBySelf,
      cancelledBySelf30d: r.seller.cancelledBySelf30d,
      unsafe: r.seller.unsafe,
    };
  }

  app.get("/public/orders", async (request, reply) => {
    const q = (request.query as { status?: string }) ?? {};
    const status = q.status === undefined ? "ACTIVE" : q.status;
    if (!PUBLIC_ORDER_STATUSES.has(status)) {
      return reply
        .code(400)
        .send({ error: "status must be ACTIVE, MATCHED or CANCELLED" });
    }
    const orders = await deps.store.listOrders(status);
    // `validUntil` is the ad's own deadline; an expired ACTIVE row is not
    // matchable (the match route 410s) and must not look live in the book.
    const nowMs = now();
    const book =
      status === "ACTIVE"
        ? orders.filter((o) => Number(o.validUntil) * 1000 > nowMs)
        : orders;
    const map = await reputationMap();
    const enriched = await Promise.all(
      book.map(async ({ signature: _s, buyerReceiveAddress: _b, fundsHash, ...o }) => {
        // Advisory balance snapshot for a sell ad (the poster is the token
        // giver). Only the boolean verdict is public — never the seller's
        // exact balance. A buy bid's taker supplies the tokens, so the book
        // cannot judge it at listing time (the match-time check covers that).
        let funds: { checked: boolean; sufficient: boolean } | null = null;
        if (o.type === "limit_sell" && fundsCheckMode !== "off") {
          const f = await giverFunds(
            o.sellerDid,
            o.giveToken,
            o.giveChain,
            escrowDepositAmount(o.remainingGive ?? o.giveAmount, o.giveToken),
            { fundsHash },
          );
          funds = { checked: f.checked, sufficient: f.sufficient };
        }
        return {
          // `buyerReceiveAddress` stays engine-side: the taker does not need it
          // (the engine uses it as the release destination at match).
          ...o,
          sellerReputation: compactReputation(
            reputationForDid(o.sellerDid, map),
          ),
          ...(funds ? { funds } : {}),
        };
      }),
    );
    return { orders: enriched };
  });

  /**
   * Public reputation summary (docs/p2p.md §25): derived from the anchored
   * swap log, role-aware (separate seller/buyer profiles), wash-resistant
   * (pair-capped). Unknown DIDs get zeroed roles so badges render without a
   * 404.
   */
  app.get<{ Params: { did: string } }>(
    "/public/reputation/:did",
    async (request, reply) => {
      const { did } = request.params;
      if (!did || did.length > 512)
        return reply.code(400).send({ error: "invalid did" });
      return reputationForDid(did, await reputationMap());
    },
  );

  /** Admin: the per-swap attribution behind the public summary. */
  app.get<{ Params: { did: string } }>(
    "/admin/reputation/:did",
    async (request, reply) => {
      if (!requireAdmin(request, reply)) return;
      const { did } = request.params;
      if (!did || did.length > 512)
        return reply.code(400).send({ error: "invalid did" });
      return reputationDetail(await deps.store.allEvents(), did);
    },
  );

  app.post<{ Params: { orderId: string } }>(
    "/orders/:orderId/match",
    async (request, reply) => {
      const { orderId } = request.params;
      if (!ORDER_ID_RE.test(orderId))
        return reply.code(400).send({ error: "invalid orderId" });
      const body = (request.body ?? {}) as Record<string, unknown>;
      const signerDid = body.buyerDid;
      if (typeof signerDid !== "string" || !signerDid)
        return reply.code(400).send({ error: "buyerDid required" });
      const order = await deps.store.getOrder(orderId);
      if (!order) return reply.code(404).send({ error: "unknown order" });
      if (order.status !== "ACTIVE")
        return reply.code(409).send({ error: `order is ${order.status}` });
      if (order.validUntil * 1000 <= now())
        return reply.code(410).send({ error: "order expired" });
      if (order.sellerDid === signerDid)
        return reply.code(409).send({ error: "cannot match your own order" });

      // Roles (docs/p2p.md): the token giver funds the escrow and is `sellerDid` on
      // the swap; the buyer pays fiat and is `buyerDid`. A `limit_sell` order has
      // the poster as the giver and the taker as the buyer; a `limit_buy` bid is
      // the reverse — the poster (buyer) pays and the taker (seller) funds.
      const isBuy = order.type === "limit_buy";
      const sellerDid = isBuy ? signerDid : order.sellerDid;
      const buyerDid = isBuy ? order.sellerDid : signerDid;
      const receiveAddress = isBuy
        ? order.buyerReceiveAddress ?? ""
        : String(body.receiveAddress ?? "");
      if (!receiveAddress) {
        return reply
          .code(400)
          .send({
            error: isBuy
              ? "order has no buyer receive address"
              : "receiveAddress required",
          });
      }
      // Release pays this address; reject it before the seller funds an unspendable escrow.
      if (receiveAddress.length > 128 || !destAddress(receiveAddress)) {
        return reply
          .code(400)
          .send({ error: "receiveAddress is not a valid address" });
      }
      const signed = validateSignedRequest(
        body,
        signerDid,
        guard,
        "write",
        request.url.split("?")[0],
      );
      if (!signed.ok)
        return reply.code(signed.status ?? 400).send({ error: signed.error });
      // On a buy bid the taker is the seller who funds the escrow. Its funds
      // proof (docs/p2p.md §11) names the wallet address that really holds the
      // tokens — the derived DID key of a legacy EC wallet holds none.
      const fundsProof = verifyFundsProof(body);
      if (!fundsProof.ok)
        return reply
          .code(400)
          .send({ error: fundsProof.error ?? "invalid funds proof" });
      const takerFundsHash = fundsProof.hashHex;

      // Anti-griefing: a taking buyer may hold only a few sellers' escrows open at once.
      if (!isBuy) {
        const maxOpen = Number(env.SETTLEMENT_MAX_OPEN_SWAPS ?? 5);
        if (Number.isFinite(maxOpen) && maxOpen > 0) {
          const mine = await deps.store.listSwapsForDid(buyerDid, 1000);
          const open = mine.filter(
            (s) => s.buyerDid === buyerDid && OPEN_SWAP_STATUSES.has(s.status),
          ).length;
          if (open >= maxOpen) {
            return reply
              .code(429)
              .send({
                error: `too many open swaps (max ${maxOpen}); finish or cancel one first`,
              });
          }
        }
      }

      // A PINNED order can only be matched by a deployment that holds its engine
      // key (docs/p2p.md §26/§27); the escrow address is then derived from the
      // pin. Unpinned/legacy orders keep the previous behavior (current key).
      const pinned = order.enginePubkey?.trim() || "";
      if (pinned && !engineSignerFor(env, pinned)) {
        return reply
          .code(409)
          .send({
            error: "order is pinned to an engine this deployment does not hold",
          });
      }
      // Retained keys only settle existing swaps; a new swap never forms on a retired key.
      const currentPub = enginePubkeyHex();
      if (pinned && currentPub && pinned !== currentPub) {
        return reply
          .code(409)
          .send({
            error:
              "order is pinned to an engine key retired for new swaps; re-post the order",
          });
      }
      const enginePin = pinned || enginePubkeyHex();

      // Partial fill (Binance's order limit): the taker may take part of the order.
      // `fillAmount` is crypto; the default is the whole remaining amount.
      const total = order.giveAmount;
      const remaining = order.remainingGive ?? total;
      const fill =
        body.fillAmount === undefined
          ? remaining
          : String(body.fillAmount).trim();
      if (!fill) {
        return reply
          .code(400)
          .send({ error: `fillAmount must be 0 < x <= ${remaining}` });
      }
      const check = checkP2pFill(order, fill);
      if (!check.ok) {
        const errors = {
          amount: `fillAmount must be 0 < x <= ${remaining}`,
          min: `order minimum is ${order.minOrder} ${order.wantCurrency}`,
          max: `order maximum is ${order.maxOrder} ${order.wantCurrency}`,
          remainder: `remaining order would be below minimum ${order.minOrder} ${order.wantCurrency}`,
          precision:
            "fill must have an exact fiat value within 8 decimal places",
        };
        return reply
          .code(
            check.reason === "amount" || check.reason === "precision"
              ? 400
              : 409,
          )
          .send({ error: errors[check.reason] });
      }
      const fillFiat = check.fiat;
      const nextRemaining = subtractAmounts(remaining, fill);

      // The taker picks one of the ad's payment methods (Binance multi-rail).
      const rails =
        order.wantRails && order.wantRails.length
          ? order.wantRails
          : [order.wantRail];
      const chosenRail =
        body.rail === undefined
          ? rails[0] ?? order.wantRail
          : String(body.rail);
      if (!rails.includes(chosenRail)) {
        return reply
          .code(400)
          .send({ error: `rail must be one of: ${rails.join(", ")}` });
      }
      // The token giver must be able to collect on the chosen rail. This is
      // the taker-seller check for a buy bid (and defence in depth for a sell
      // ad): reject before any escrow lock or swap event exists.
      if (
        isFiatRail(chosenRail) &&
        !(await deps.store.getProfile(sellerDid, chosenRail))
      ) {
        return reply
          .code(409)
          .send({
            error: `seller has no payment profile for ${chosenRail}; ask them to add it before matching`,
          });
      }

      // Re-check the token giver at the moment of match (advisory): the ad may
      // have gone stale since it was posted, and for a `limit_buy` bid the
      // taker is the seller who must fund the escrow. Unknown → never reject.
      if (fundsCheckMode !== "off") {
        const funds = await giverFunds(
          sellerDid,
          order.giveToken,
          order.giveChain,
          // A partial fill's escrow also carries the BIG spend fee.
          escrowDepositAmount(fill, order.giveToken),
          {
            fresh: true,
            fundsHash: isBuy ? takerFundsHash : order.fundsHash,
          },
        );
        if (funds.checked && !funds.sufficient) {
          return reply.code(409).send({
            error: `counterparty has insufficient ${order.giveToken} balance for this match`,
          });
        }
      }

      const swapId = `swap-${randomBytes(8).toString("hex")}`;
      // The vault is f(seller, buyer, engine) — no per-swap salt — so one unsettled
      // swap per address, or a single lock could back two swaps.
      const swapEscrowAddress = escrowFor(
        sellerDid,
        buyerDid,
        pinned || undefined,
      );
      if (swapEscrowAddress) {
        const sellerSwaps = await deps.store.listSwapsForDid(sellerDid, 1000);
        if (
          sellerSwaps.some(
            (s) => s.escrowAddress === swapEscrowAddress && holdsEscrow(s),
          )
        ) {
          return reply
            .code(409)
            .send({
              error:
                "an unsettled swap between these parties already uses this escrow address; settle it first",
            });
        }
      }
      const event: P2pSwapEvent = {
        swapId,
        seq: 0,
        status: "MATCHED",
        eventType: "match",
        actorDid: signerDid,
        orderId,
        sellerDid,
        buyerDid,
        giveChain: order.giveChain,
        giveToken: order.giveToken,
        giveAmount: fill,
        wantAmount: fillFiat,
        wantRail: chosenRail,
        wantCurrency: order.wantCurrency,
        escrowAddress: swapEscrowAddress,
        ...(enginePin ? { enginePubkey: enginePin } : {}),
        ...(order.timeLimit ? { payWindowSec: order.timeLimit * 60 } : {}),
        receiveAddress,
        at: now(),
      };
      // Conditional ACTIVE→(MATCHED | ACTIVE with reduced remaining): concurrent
      // matches race here and the first claim wins (a loser never double-fills).
      if (
        !(await deps.store.markOrderMatched(
          orderId,
          swapId,
          nextRemaining,
          remaining,
        ))
      ) {
        return reply.code(409).send({ error: "order is no longer active" });
      }
      let stored: P2pSwapEvent;
      let prepared = false;
      try {
        stored = await persist(event, () => {
          prepared = true;
        });
      } catch (e) {
        if (!prepared) await deps.store.reopenOrder(orderId, swapId);
        throw e;
      }
      return reply
        .code(201)
        .send({
          swapId,
          status: stored.status,
          escrowAddress: stored.escrowAddress ?? null,
        });
    },
  );

  app.post<{ Params: { swapId: string } }>(
    "/swaps/:swapId/transitions",
    async (request, reply) => {
      const { swapId } = request.params;
      if (!SWAP_ID_RE.test(swapId))
        return reply.code(400).send({ error: "invalid swapId" });
      const body = (request.body ?? {}) as Record<string, unknown>;
      const action = body.action;
      if (typeof action !== "string")
        return reply.code(400).send({ error: "action required" });
      const target = statusForAction(action);
      if (!target)
        return reply.code(400).send({ error: `unknown action ${action}` });
      const swap = await deps.store.getSwap(swapId);
      if (!swap) return reply.code(404).send({ error: "unknown swap" });
      // The CNY-rail actions have dedicated routes with their own input validation
      // (docs/p2p.md §11); the generic transitions route must not bypass it.
      if (DEDICATED_ACTIONS.has(action)) {
        return reply.code(400).send({
          error: `action ${action} has a dedicated route (/swaps/:swapId/payment-instructions | proof | confirm)`,
        });
      }
      // Who must sign this transition? release/complete are the ENGINE's act
      // (the old engine let the buyer self-assert them).
      const did = typeof body.did === "string" ? body.did : "";
      if (!did) return reply.code(400).send({ error: "did required" });
      if (action === "cancel") {
        if (did !== swap.buyerDid && did !== swap.sellerDid)
          return reply.code(403).send({ error: "not a swap party" });
        // Conflict policy (docs/p2p.md §9): the seller may walk away only before
        // payment instructions exist. Once the buyer may have paid
        // (PAYMENT_PENDING), only the buyer — the only party who knows whether
        // they paid — may cancel, and a claim or a confirmed payment bars cancel
        // entirely: those unwind only through the dispute path.
        if (
          did === swap.sellerDid &&
          swap.status !== "MATCHED" &&
          swap.status !== "ESCROW_LOCKED"
        ) {
          return reply.code(409).send({
            error: `seller cancel requires MATCHED or ESCROW_LOCKED (swap is ${swap.status}) — after instructions the refund paths are expire or dispute`,
          });
        }
      } else if (action === "release" || action === "complete") {
        if (!engineDid() || did !== engineDid())
          return reply.code(403).send({ error: "engine signer required" });
      } else if (did !== swap.sellerDid) {
        return reply.code(403).send({ error: "seller signer required" });
      }
      // An open dispute is arbitration's: nothing advances (release/complete,
      // handled by frozen()) and nothing unwinds (cancel/expire) until the
      // outcome lands — which now settles by itself (docs/p2p.md §12).
      if (
        (action === "cancel" || action === "expire") &&
        swap.dispute &&
        swap.dispute !== "RESOLVED"
      ) {
        return reply
          .code(422)
          .send({ error: `swap frozen: dispute ${swap.dispute}` });
      }
      // A payment claim is an assertion that the fiat moved — a refund over it
      // is reachable only through arbitration (docs/p2p.md §12).
      if (
        action === "expire" &&
        swap.status === "PAYMENT_CLAIMED" &&
        swap.disputeOutcome !== "refund"
      ) {
        return reply.code(409).send({
          error:
            "payment claim in flight — expire requires PAYMENT_PENDING or a resolved refund arbitration (docs/p2p.md §12)",
        });
      }
      const signed = validateSignedRequest(
        body,
        did,
        guard,
        "write",
        request.url.split("?")[0],
      );
      if (!signed.ok)
        return reply.code(signed.status ?? 400).send({ error: signed.error });
      if (!canTransition(swap.status, target))
        return reply
          .code(409)
          .send({ error: `cannot ${swap.status} → ${target}` });
      if (action === "expire" && swap.disputeOutcome !== "refund") {
        const deadline = await expiryDeadline(swap);
        if (deadline === null || now() < deadline) {
          return reply
            .code(409)
            .send({ error: "swap expiry deadline has not elapsed" });
        }
      }
      // An open dispute / refund arbitration freezes the forward path;
      // expire/refund/cancel stay available so locked tokens can still come home.
      if (action === "release" || action === "complete") {
        const reason = frozen(swap);
        if (reason)
          return reply.code(422).send({ error: `swap frozen: ${reason}` });
      }

      const evidence: Partial<P2pSwapEvent> = {};
      if (action === "escrow_lock") {
        if (typeof body.txHash !== "string" || !body.txHash)
          return reply.code(400).send({ error: "txHash required" });
        const lockTx = body.txHash;
        const sellerSwaps = await deps.store.listSwapsForDid(
          swap.sellerDid ?? "",
          1000,
        );
        if (
          sellerSwaps.some(
            (s) => s.swapId !== swapId && s.escrowTxHash === lockTx,
          )
        ) {
          return reply
            .code(409)
            .send({
              error: "this lock transaction already backs another swap",
            });
        }
        if (deps.chain) {
          if (!swap.escrowAddress)
            return reply
              .code(409)
              .send({ error: "swap has no escrow address" });
          const lock = {
            txHash: body.txHash,
            escrowAddress: swap.escrowAddress,
            token: swap.giveToken,
            amount: swap.giveAmount,
          };
          const proof = await proveOnChain((c) => verifyChainLock(c, lock));
          if (!proof.ok)
            return reply
              .code(422)
              .send({ error: proof.reason ?? "chain verification failed" });
        }
        evidence.escrowTxHash = body.txHash;
      } else if (action === "release") {
        if (typeof body.txHash !== "string" || !body.txHash)
          return reply.code(400).send({ error: "txHash required" });
        if (deps.chain) {
          const to = swap.receiveAddress;
          if (!to)
            return reply
              .code(409)
              .send({ error: "swap has no receive address" });
          const proof = await proveOnChain((c) =>
            verifyChainPayment(c, {
              txHash: body.txHash as string,
              toAddress: to,
            }),
          );
          if (!proof.ok)
            return reply
              .code(422)
              .send({ error: proof.reason ?? "chain verification failed" });
        }
        evidence.releaseTxHash = body.txHash;
      } else if (action === "refund") {
        // Same proof rule as release: a refund is only real if the spend landed.
        if (typeof body.txHash !== "string" || !body.txHash)
          return reply.code(400).send({ error: "txHash required" });
        if (deps.chain) {
          const row = await deps.store.getEscrowSigning(swapId);
          const refundAddress =
            (typeof body.refundAddress === "string" &&
              body.refundAddress.trim()) ||
            row?.refundAddress ||
            "";
          if (!destAddress(refundAddress)) {
            return reply
              .code(400)
              .send({ error: "refundAddress required (body or presign)" });
          }
          const proof = await proveOnChain((c) =>
            verifyChainPayment(c, {
              txHash: body.txHash as string,
              toAddress: refundAddress,
            }),
          );
          if (!proof.ok)
            return reply
              .code(422)
              .send({ error: proof.reason ?? "chain verification failed" });
        }
        evidence.refundTxHash = body.txHash;
      }

      const stored = await persist({
        ...swap,
        ...evidence,
        seq: swap.seq + 1,
        status: target,
        eventType: action as SwapAction,
        actorDid: did,
        at: now(),
      });
      return { swapId, status: stored.status, txid: stored.txid ?? null };
    },
  );

  app.get<{ Params: { swapId: string } }>(
    "/swaps/:swapId",
    async (request, reply) => {
      if (!requireAdmin(request, reply)) return;
      const { swapId } = request.params;
      if (!SWAP_ID_RE.test(swapId))
        return reply.code(400).send({ error: "invalid swapId" });
      const swap = await deps.store.getSwap(swapId);
      if (!swap) return reply.code(404).send({ error: "unknown swap" });
      return { swap: redact(swap) };
    },
  );

  // Party-scoped swap reads for wallet clients: signed with the caller's did,
  // PII redacted, and only swaps the caller is a party to are returned.
  /**
   * Wallet-facing swap projection: the redacted view plus whether the seller
   * has pre-signed both spend skeletons (the escrow hook arm state — the UI
   * offers the presign retry only while this is false).
   */
  async function walletView(swap: P2pSwapEvent): Promise<P2pSwapView> {
    const remark = await frozenRemark(swap);
    const view = remark && !swap.remark ? { ...swap, remark } : swap;
    return {
      ...redact(view),
      presigned: !!(await deps.store.getEscrowSigning(swap.swapId)),
      hasReceiveAddress: !!swap.receiveAddress,
    };
  }

  app.post("/swaps/mine", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const did = typeof body.did === "string" ? body.did : "";
    if (!did) return reply.code(400).send({ error: "did required" });
    const signed = validateSignedRequest(
      body,
      did,
      guard,
      "read",
      request.url.split("?")[0],
    );
    if (!signed.ok)
      return reply.code(signed.status ?? 400).send({ error: signed.error });
    const swaps = await deps.store.listSwapsForDid(did);
    return { swaps: await Promise.all(swaps.map(walletView)) };
  });

  app.post("/swaps/get", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const did = typeof body.did === "string" ? body.did : "";
    const swapId = typeof body.swapId === "string" ? body.swapId : "";
    if (!did) return reply.code(400).send({ error: "did required" });
    if (!SWAP_ID_RE.test(swapId))
      return reply.code(400).send({ error: "invalid swapId" });
    const signed = validateSignedRequest(
      body,
      did,
      guard,
      "read",
      request.url.split("?")[0],
    );
    if (!signed.ok)
      return reply.code(signed.status ?? 400).send({ error: signed.error });
    const swap = await deps.store.getSwap(swapId);
    if (!swap) return reply.code(404).send({ error: "unknown swap" });
    if (swap.sellerDid !== did && swap.buyerDid !== did)
      return reply.code(403).send({ error: "not a swap party" });
    return { swap: await walletView(swap) };
  });

  /** Admin: latest state per swap, newest first (dai's p2p_status listing). */
  app.get("/swaps", async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const raw = (request.query as { limit?: string })?.limit;
    const limit = raw === undefined ? 100 : Number(raw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500)
      return reply.code(400).send({ error: "invalid limit" });
    const swaps = await deps.store.listSwaps(limit);
    return { swaps: swaps.map(redact) };
  });

  //────────── Fiat rails (docs/p2p.md) ─────────────────────────────────────
  // No API and no webhook exists for a personal WeChat/Alipay/bank transfer:
  // the buyer pays the seller directly and the seller's own confirmation is
  // the fiat signal. The engine never touches fiat — it enforces the protocol
  // (instructions → proof → confirm), freezes on dispute, and hands release to
  // the engine only after payment is confirmed (by seller or arbiter).

  /**
   * Buyer pulls the seller's fiat payment profile + a per-swap remark code the
   * transfer must carry (§6: the seller checks amount+remark+time+流水号 on
   * their own statements — screenshots never count). Buyer-signed; idempotent
   * while PAYMENT_PENDING; the profile itself stays off the chain record.
   */
  app.post<{ Params: { swapId: string } }>(
    "/swaps/:swapId/payment-instructions",
    async (request, reply) => {
      const { swapId } = request.params;
      if (!SWAP_ID_RE.test(swapId))
        return reply.code(400).send({ error: "invalid swapId" });
      const body = (request.body ?? {}) as Record<string, unknown>;
      const swap = await deps.store.getSwap(swapId);
      if (!swap) return reply.code(404).send({ error: "unknown swap" });
      if (!swap.buyerDid)
        return reply.code(409).send({ error: "swap has no buyer" });
      if (!swap.sellerDid)
        return reply.code(409).send({ error: "swap has no seller" });
      if (!isFiatRail(swap.wantRail))
        return reply.code(400).send({ error: "not a fiat swap" });
      const buyer = typeof body.did === "string" ? body.did : "";
      if (!buyer) return reply.code(400).send({ error: "did required" });
      if (buyer !== swap.buyerDid)
        return reply.code(403).send({ error: "buyer signer required" });
      const signed = validateSignedRequest(
        body,
        swap.buyerDid,
        guard,
        "write",
        request.url.split("?")[0],
      );
      if (!signed.ok)
        return reply.code(signed.status ?? 400).send({ error: signed.error });
      const frozenReason = frozen(swap);
      if (frozenReason)
        return reply.code(422).send({ error: `swap frozen: ${frozenReason}` });
      const noProfile = () =>
        reply
          .code(409)
          .send({ error: "seller has no payment profile for this rail" });
      const unavailable = () =>
        reply
          .code(503)
          .send({ error: "payment instructions unavailable; retry" });
      const expired = () =>
        reply.code(409).send({
          error:
            "payment instructions have expired; the swap is due for expiry — do not pay",
        });
      // The destination was frozen when the instructions were first issued;
      // every re-read returns that snapshot, so a profile edit (or a deleted
      // profile) cannot move the payment of an in-flight swap. A read failure
      // is retryable — it must never look like "legacy swap, rebuild it".
      let frozenInstructions: PaymentInstructions | null;
      try {
        frozenInstructions = await deps.store.getSwapInstructions(swapId);
      } catch {
        return unavailable();
      }
      if (swap.status === "PAYMENT_PENDING") {
        if (frozenInstructions) {
          // Never re-serve a destination whose window is over: the sweep may
          // be about to refund, so "pay here" would be advice to lose money.
          if (frozenInstructions.payBy * 1000 <= now()) return expired();
          return {
            swapId,
            status: swap.status,
            ...instructionsView(frozenInstructions, now()),
          };
        }
        // Legacy swap issued before snapshots existed. The current profile is
        // only provably the one the buyer saw when the seller has not edited it
        // since the instructions were issued; otherwise reconciliation is
        // required (a re-read must never silently re-point the payment).
        const issuedAt = [...(await deps.store.events(swapId))]
          .reverse()
          .find((event) => event.eventType === "instructions")?.at;
        const profile = await deps.store.getProfile(
          swap.sellerDid,
          swap.wantRail,
        );
        if (!profile) return noProfile();
        // The reference, the destination AND the window must be recoverable:
        // the ad's `payWindowSec` is anchored with the swap, while a window
        // taken from SETTLEMENT_CNY_REMARK_TTL was never recorded — guessing it
        // from today's config would both misstate `payBy` and drive expiry.
        if (
          !issuedAt ||
          !swap.remark ||
          !swap.payWindowSec ||
          profile.updatedAt > issuedAt
        ) {
          return reply.code(409).send({
            error:
              "payment instructions predate the frozen destination and cannot be reconstructed; reconciliation required",
          });
        }
        let instructions: PaymentInstructions;
        try {
          instructions = await deps.store.putSwapInstructions(
            swapId,
            buildInstructions(
              swap,
              profile,
              swap.remark,
              Math.floor(paymentDeadlineAt(swap, issuedAt) / 1000),
              issuedAt,
            ),
          );
        } catch {
          return unavailable();
        }
        if (instructions.payBy * 1000 <= now()) return expired();
        return {
          swapId,
          status: swap.status,
          ...instructionsView(instructions, now()),
        };
      }
      if (swap.status !== "ESCROW_LOCKED") {
        return reply
          .code(409)
          .send({
            error: `instructions require ESCROW_LOCKED (swap is ${swap.status})`,
          });
      }
      // First issue. `putSwapInstructions` is first-write-wins, so a concurrent
      // request (or one whose event persist lost the race) uses the stored
      // snapshot for both the event and the response — they cannot diverge.
      let instructions = frozenInstructions;
      if (!instructions) {
        const profile = await deps.store.getProfile(
          swap.sellerDid,
          swap.wantRail,
        );
        if (!profile) return noProfile();
        // One clock read for the window, the snapshot and the event: a tick
        // between them could otherwise make the buyer's `payBy` and the
        // sweep's expiry differ by a second.
        const issuedAt = now();
        try {
          instructions = await deps.store.putSwapInstructions(
            swapId,
            buildInstructions(
              swap,
              profile,
              randomBytes(6).toString("hex"),
              Math.floor(paymentDeadlineAt(swap, issuedAt) / 1000),
              issuedAt,
            ),
          );
        } catch {
          return unavailable();
        }
      }
      // A snapshot left behind by a failed event write can already be stale:
      // never invite payment to a window that is over (the sweep may refund).
      if (instructions.payBy * 1000 <= now()) return expired();
      const stored = await persist({
        ...swap,
        seq: swap.seq + 1,
        status: "PAYMENT_PENDING",
        eventType: "instructions",
        actorDid: swap.buyerDid,
        remark: instructions.remark,
        // Normally the same instant the snapshot used. A snapshot left by an
        // earlier failed event write must never backdate this event before the
        // swap it belongs to.
        at: Math.max(instructions.issuedAt, swap.at),
      });
      // The persist can be slow: re-check so a 201 never carries a deadline
      // that has already passed.
      if (instructions.payBy * 1000 <= now()) return expired();
      return reply
        .code(201)
        .send({
          swapId,
          status: stored.status,
          ...instructionsView(instructions, now()),
        });
    },
  );

  /**
   * Buyer claims the transfer: 流水号 (txId) required, receipt image optional
   * and stored as-is in the proof store while only its sha256 is anchored on
   * the swap event (§8: receipt bytes never reach the chain).
   */
  app.post<{ Params: { swapId: string } }>(
    "/swaps/:swapId/proof",
    async (request, reply) => {
      const { swapId } = request.params;
      if (!SWAP_ID_RE.test(swapId))
        return reply.code(400).send({ error: "invalid swapId" });
      const body = (request.body ?? {}) as Record<string, unknown>;
      const swap = await deps.store.getSwap(swapId);
      if (!swap) return reply.code(404).send({ error: "unknown swap" });
      if (!swap.buyerDid)
        return reply.code(409).send({ error: "swap has no buyer" });
      if (!isFiatRail(swap.wantRail))
        return reply.code(400).send({ error: "not a fiat swap" });
      const buyer = typeof body.did === "string" ? body.did : "";
      if (!buyer) return reply.code(400).send({ error: "did required" });
      if (buyer !== swap.buyerDid)
        return reply.code(403).send({ error: "buyer signer required" });
      const signed = validateSignedRequest(
        body,
        swap.buyerDid,
        guard,
        "write",
        request.url.split("?")[0],
      );
      if (!signed.ok)
        return reply.code(signed.status ?? 400).send({ error: signed.error });
      const frozenReason = frozen(swap);
      if (frozenReason)
        return reply.code(422).send({ error: `swap frozen: ${frozenReason}` });
      if (swap.status !== "PAYMENT_PENDING") {
        return reply
          .code(409)
          .send({
            error: `proof requires PAYMENT_PENDING (swap is ${swap.status})`,
          });
      }
      const txId = typeof body.txId === "string" ? body.txId.trim() : "";
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(txId)) {
        return reply
          .code(400)
          .send({ error: "invalid txId (1..64: alnum . _ -)" });
      }
      // `remark` is not on the anchored swap record, so a projection rebuild
      // loses it; the frozen instructions snapshot keeps the check intact.
      let expectedRemark: string | undefined;
      try {
        expectedRemark = await frozenRemark(swap, true);
      } catch {
        return reply
          .code(503)
          .send({ error: "payment instructions unavailable; retry" });
      }
      if (body.remark !== undefined && body.remark !== expectedRemark) {
        return reply
          .code(400)
          .send({ error: "remark does not match the instructions" });
      }
      const receipt =
        typeof body.receipt === "string" && body.receipt
          ? body.receipt
          : undefined;
      if (receipt !== undefined && receipt.length > MAX_RECEIPT_CHARS) {
        return reply
          .code(413)
          .send({
            error: `receipt too large (max ${MAX_RECEIPT_CHARS} chars)`,
          });
      }
      let sha =
        typeof body.receiptSha256 === "string" ? body.receiptSha256 : undefined;
      if (receipt !== undefined) {
        if (!receipt.startsWith("data:image/"))
          return reply
            .code(400)
            .send({ error: "receipt must be an image data URL" });
        const bytes = receiptBytes(receipt);
        if (!bytes)
          return reply
            .code(400)
            .send({ error: "receipt must be base64 (data:image/…;base64,…)" });
        // The engine hashes the decoded image bytes — a client-computed hash is
        // advisory and is overwritten, so the anchor always matches the stored
        // file (`sha256 <file>` reproduces it).
        sha = createHash("sha256").update(bytes).digest("hex");
      }
      if (sha !== undefined && !/^[0-9a-f]{64}$/.test(sha))
        return reply.code(400).send({ error: "invalid receiptSha256" });

      const paidAt = now();
      await deps.store.addProof({
        swapId,
        txId,
        ...(expectedRemark ? { remark: expectedRemark } : {}),
        ...(sha ? { receiptSha256: sha } : {}),
        ...(receipt !== undefined ? { receipt } : {}),
        paidAt,
        createdAt: paidAt,
      });
      const stored = await persist({
        ...swap,
        seq: swap.seq + 1,
        status: "PAYMENT_CLAIMED",
        eventType: "payment_proof",
        actorDid: swap.buyerDid,
        ...(sha ? { receiptSha256: sha } : {}),
        paidAt,
        at: paidAt,
      });
      return {
        swapId,
        status: stored.status,
        txId,
        receiptSha256: stored.receiptSha256 ?? null,
      };
    },
  );

  /**
   * Seller confirms receipt on their own 流水 (§6). Seller-signed — after it
   * the engine releases tokens.
   */
  app.post<{ Params: { swapId: string } }>(
    "/swaps/:swapId/confirm",
    async (request, reply) => {
      const { swapId } = request.params;
      if (!SWAP_ID_RE.test(swapId))
        return reply.code(400).send({ error: "invalid swapId" });
      const body = (request.body ?? {}) as Record<string, unknown>;
      const swap = await deps.store.getSwap(swapId);
      if (!swap) return reply.code(404).send({ error: "unknown swap" });
      const did = typeof body.did === "string" ? body.did : "";
      if (!did) return reply.code(400).send({ error: "did required" });
      if (did !== swap.sellerDid)
        return reply.code(403).send({ error: "seller signer required" });
      const signed = validateSignedRequest(
        body,
        did,
        guard,
        "write",
        request.url.split("?")[0],
      );
      if (!signed.ok)
        return reply.code(signed.status ?? 400).send({ error: signed.error });
      const frozenReason = frozen(swap);
      if (frozenReason)
        return reply.code(422).send({ error: `swap frozen: ${frozenReason}` });
      // PAYMENT_PENDING is allowed too: the seller may see the transfer land
      // before the buyer uploads proof (docs/p2p.md §9) — and a seller confirm
      // over an unclaimed payment is what rescues it from the silent-expiry timer.
      if (
        swap.status !== "PAYMENT_CLAIMED" &&
        swap.status !== "PAYMENT_PENDING"
      ) {
        return reply
          .code(409)
          .send({
            error: `confirm requires PAYMENT_CLAIMED or PAYMENT_PENDING (swap is ${swap.status})`,
          });
      }
      const stored = await persist({
        ...swap,
        seq: swap.seq + 1,
        status: "PAYMENT_VERIFIED",
        eventType: "payment_confirm",
        actorDid: did,
        at: now(),
      });
      return { swapId, status: stored.status };
    },
  );

  /**
   * Device-side payment verification (docs/p2p.md §12): the caller submits the
   * verdict their own device agent read in their own rail app (mobile-mcp,
   * user-authorized), signed with their DID key. Always store-only evidence
   * (§14); under SETTLEMENT_CNY_AUTO_RELEASE_ON it may also act as the machine
   * confirmation — under exactly the confirm's rules (payment phase, not
   * frozen), never by default.
   */
  app.post<{ Params: { swapId: string } }>(
    "/swaps/:swapId/verify",
    async (request, reply) => {
      const { swapId } = request.params;
      if (!SWAP_ID_RE.test(swapId))
        return reply.code(400).send({ error: "invalid swapId" });
      const body = (request.body ?? {}) as Record<string, unknown>;
      const swap = await deps.store.getSwap(swapId);
      if (!swap) return reply.code(404).send({ error: "unknown swap" });
      const did = typeof body.did === "string" ? body.did : "";
      if (!did) return reply.code(400).send({ error: "did required" });
      if (did !== swap.buyerDid && did !== swap.sellerDid)
        return reply.code(403).send({ error: "not a swap party" });
      const signed = validateSignedRequest(
        body,
        did,
        guard,
        "write",
        request.url.split("?")[0],
      );
      if (!signed.ok)
        return reply.code(signed.status ?? 400).send({ error: signed.error });
      if (!isFiatRail(swap.wantRail))
        return reply.code(400).send({ error: "not a fiat swap" });

      // The verdict's side is the caller's role — a party can never file the
      // other side's story.
      const side = did === swap.buyerDid ? "buyer" : "seller";
      if (body.side !== undefined && body.side !== side) {
        return reply
          .code(422)
          .send({ error: `side must be ${side} (the signer's role)` });
      }
      const counterpartyName =
        typeof body.counterpartyName === "string"
          ? body.counterpartyName.slice(0, 128)
          : undefined;
      const verdict = {
        side,
        observed: body.observed,
        evidenceKind: body.evidenceKind,
        ...(typeof body.txId === "string" ? { txId: body.txId.trim() } : {}),
        ...(typeof body.amount === "string"
          ? { amount: body.amount.trim() }
          : {}),
        ...(counterpartyName ? { counterpartyName } : {}),
        ...(typeof body.remark === "string" ? { remark: body.remark } : {}),
        ...(typeof body.paidAt === "number" ? { paidAt: body.paidAt } : {}),
        ...(body.receiptVerified !== undefined
          ? { receiptVerified: !!body.receiptVerified }
          : {}),
        ...(Array.isArray(body.captures) ? { captures: body.captures } : {}),
      } as PaymentVerdict;

      // The four checks (§12): amount exact, remark = the swap code, entry
      // inside the swap window, 流水号 sane — and any claim mismatch is surfaced
      // as arbitration evidence instead of failing the verdict.
      const claims = await deps.store.proofs(swapId);
      const claimedTxId = claims.length
        ? claims[claims.length - 1].txId
        : undefined;
      const history = await deps.store.events(swapId);
      let expectedRemark: string | undefined;
      try {
        expectedRemark = await frozenRemark(swap, true);
      } catch {
        return reply
          .code(503)
          .send({ error: "payment instructions unavailable; retry" });
      }
      const check = validatePaymentVerdict(verdict, {
        amount: swap.wantAmount ?? "",
        ...(expectedRemark ? { remark: expectedRemark } : {}),
        ...(claimedTxId ? { claimedTxId } : {}),
        paidFrom: history.length ? history[0].at : swap.at,
        paidTo: now(),
      });
      if (!check.ok) return reply.code(422).send({ error: check.error });

      await deps.store.addVerification({
        ...verdict,
        swapId,
        did,
        createdAt: now(),
      } as PaymentVerification);

      // The verdict anchors as its own event (§12/§14): the small evidence —
      // fields + capture hashes. The counterparty name (PII) and any bytes stay
      // store-only; only large blobs stay off chain, as hashes.
      const stored = await persist({
        ...swap,
        seq: swap.seq + 1,
        eventType: "payment_verify",
        actorDid: did,
        verify: {
          side: verdict.side,
          observed: verdict.observed,
          evidenceKind: verdict.evidenceKind,
          ...(verdict.txId !== undefined ? { txId: verdict.txId } : {}),
          ...(verdict.amount !== undefined ? { amount: verdict.amount } : {}),
          ...(verdict.remark !== undefined ? { remark: verdict.remark } : {}),
          ...(verdict.paidAt !== undefined ? { paidAt: verdict.paidAt } : {}),
          ...(verdict.receiptVerified !== undefined
            ? { receiptVerified: verdict.receiptVerified }
            : {}),
          ...(verdict.captures?.length ? { captures: verdict.captures } : {}),
        },
        at: now(),
      });

      // Policy-gated machine confirmation (docs/p2p.md §12). The signature on
      // the qualifying verdict is the attestation — the engine adds no trust of
      // its own, and a frozen swap never advances. Only verdicts that carry the
      // **authoritative** reference may qualify: a receipt filed before the
      // reference was known (legacy swap, lost snapshot) can carry anything, so
      // restoring the reference must not retroactively promote it.
      const verdicts = expectedRemark
        ? (await deps.store.verifications(swapId)).filter(
            (v) => v.remark === expectedRemark,
          )
        : [];
      const confirm = expectedRemark
        ? machineConfirm(env.SETTLEMENT_CNY_AUTO_RELEASE_ON, verdicts)
        : null;
      let advanced = false;
      if (
        confirm &&
        (swap.status === "PAYMENT_CLAIMED" ||
          swap.status === "PAYMENT_PENDING") &&
        !frozen(swap)
      ) {
        await persist({
          ...stored,
          seq: stored.seq + 1,
          status: "PAYMENT_VERIFIED",
          eventType: "payment_confirm",
          actorDid: confirm.side === "seller" ? swap.sellerDid : swap.buyerDid,
          verifySource: confirm.evidenceKind,
          at: now(),
        });
        advanced = true;
      }
      return {
        swapId,
        stored: true,
        side,
        claimMismatch: check.claimMismatch ?? null,
        machineConfirmed: !!confirm,
        advanced,
      };
    },
  );

  /**
   * Pair a device endpoint (docs/p2p.md §12): the user's wallet submits a
   * DID-signed grant — endpoint, device, optional single-swap scope, expiry,
   * pairing id. The whole-body signature **is** the authorization (DID auth),
   * and the grant is the only way the engine ever learns the endpoint's bearer
   * capability. Consent record: store-only (§14). Idempotent on {did, pairingId}.
   */
  app.post("/pairings", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const did = typeof body.did === "string" ? body.did : "";
    if (!did) return reply.code(400).send({ error: "did required" });
    const signed = validateSignedRequest(
      body,
      did,
      guard,
      "write",
      request.url.split("?")[0],
    );
    if (!signed.ok)
      return reply.code(signed.status ?? 400).send({ error: signed.error });
    const grant = {
      did,
      endpoint: typeof body.endpoint === "string" ? body.endpoint.trim() : "",
      deviceId: typeof body.deviceId === "string" ? body.deviceId.trim() : "",
      pairingId: typeof body.pairingId === "string" ? body.pairingId : "",
      issuedAt: body.issuedAt as number,
      expiresAt: body.expiresAt as number,
      ...(typeof body.token === "string" ? { token: body.token } : {}),
      ...(typeof body.swapId === "string" ? { swapId: body.swapId } : {}),
    };
    const check = validatePairingGrant(grant, now());
    if (!check.ok) return reply.code(422).send({ error: check.error });
    if (
      env.SETTLEMENT_PAIRING_ALLOW_PRIVATE !== "1" &&
      isNonPublicLiteral(grant.endpoint)
    ) {
      return reply
        .code(422)
        .send({ error: "pairing endpoint must be a public address" });
    }
    const existing = await deps.store.getPairing(did, grant.pairingId);
    if (existing) {
      // Idempotent re-post of the same grant; a different grant under the same
      // id is a collision.
      const same =
        existing.endpoint === grant.endpoint &&
        existing.deviceId === grant.deviceId &&
        existing.swapId === grant.swapId &&
        existing.expiresAt === grant.expiresAt;
      if (!same) return reply.code(409).send({ error: "pairingId collision" });
      return reply
        .code(200)
        .send({ did, pairingId: grant.pairingId, expiresAt: grant.expiresAt });
    }
    await deps.store.putPairing({
      ...grant,
      createdAt: now(),
    } as StoredPairing);
    return reply
      .code(201)
      .send({ did, pairingId: grant.pairingId, expiresAt: grant.expiresAt });
  });

  /** The caller's own pairings (token values never leave — `tokenSet` only). */
  app.post("/pairings/mine", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const did = typeof body.did === "string" ? body.did : "";
    if (!did) return reply.code(400).send({ error: "did required" });
    const signed = validateSignedRequest(
      body,
      did,
      guard,
      "write",
      request.url.split("?")[0],
    );
    if (!signed.ok)
      return reply.code(signed.status ?? 400).send({ error: signed.error });
    const pairings = await deps.store.pairingsForDid(did);
    return {
      pairings: pairings.map((p) => ({
        pairingId: p.pairingId,
        endpoint: p.endpoint,
        deviceId: p.deviceId,
        swapId: p.swapId ?? null,
        issuedAt: p.issuedAt,
        expiresAt: p.expiresAt,
        revoked: !!p.revoked,
        tokenSet: !!p.token,
      })),
    };
  });

  /** The owner revokes a pairing — the endpoint is never reached again. */
  app.post("/pairings/revoke", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const did = typeof body.did === "string" ? body.did : "";
    if (!did) return reply.code(400).send({ error: "did required" });
    const signed = validateSignedRequest(
      body,
      did,
      guard,
      "write",
      request.url.split("?")[0],
    );
    if (!signed.ok)
      return reply.code(signed.status ?? 400).send({ error: signed.error });
    const pairingId = typeof body.pairingId === "string" ? body.pairingId : "";
    if (!pairingId)
      return reply.code(400).send({ error: "pairingId required" });
    const existing = await deps.store.getPairing(did, pairingId);
    if (!existing) return reply.code(404).send({ error: "unknown pairing" });
    if (existing.revoked) return { ok: true, revoked: true };
    await deps.store.putPairing({ ...existing, revoked: true });
    return { ok: true, revoked: true };
  });

  /**
   * Engine-driven verification through the party's own paired endpoint (§12):
   * the engine controls the user-paired mobile-mcp connection, reads the
   * matching entry in the **caller's own** rail app, and returns the verdict
   * payload for the wallet to sign and POST /verify — the read is never
   * trusted evidence by itself (§14: the model never supplies trusted
   * evidence).
   */
  app.post<{ Params: { swapId: string } }>(
    "/swaps/:swapId/device-read",
    async (request, reply) => {
      const { swapId } = request.params;
      if (!SWAP_ID_RE.test(swapId))
        return reply.code(400).send({ error: "invalid swapId" });
      const body = (request.body ?? {}) as Record<string, unknown>;
      const swap = await deps.store.getSwap(swapId);
      if (!swap) return reply.code(404).send({ error: "unknown swap" });
      const did = typeof body.did === "string" ? body.did : "";
      if (!did) return reply.code(400).send({ error: "did required" });
      if (did !== swap.buyerDid && did !== swap.sellerDid)
        return reply.code(403).send({ error: "not a swap party" });
      const signed = validateSignedRequest(
        body,
        did,
        guard,
        "write",
        request.url.split("?")[0],
      );
      if (!signed.ok)
        return reply.code(signed.status ?? 400).send({ error: signed.error });
      if (!isFiatRail(swap.wantRail))
        return reply.code(400).send({ error: "not a fiat swap" });

      // The caller's own, still-valid pairing — never someone else's endpoint.
      const wanted =
        typeof body.pairingId === "string" ? body.pairingId.trim() : "";
      const pairings = await deps.store.pairingsForDid(did);
      const grant = pairings.find(
        (p) =>
          !p.revoked &&
          grantAllows(p, swapId, now()) &&
          (!wanted || p.pairingId === wanted),
      );
      if (!grant)
        return reply
          .code(409)
          .send({
            error: "no active pairing for this swap (POST /pairings first)",
          });

      const side = did === swap.buyerDid ? "buyer" : "seller";
      const claims = await deps.store.proofs(swapId);
      const history = await deps.store.events(swapId);
      let expectedRemark: string | undefined;
      try {
        expectedRemark = await frozenRemark(swap, true);
      } catch {
        return reply
          .code(503)
          .send({ error: "payment instructions unavailable; retry" });
      }
      const expected: VerdictExpectation = {
        amount: swap.wantAmount ?? "",
        ...(expectedRemark ? { remark: expectedRemark } : {}),
        ...(claims.length
          ? { claimedTxId: claims[claims.length - 1].txId }
          : {}),
        paidFrom: history.length ? history[0].at : swap.at,
        paidTo: now(),
      };
      const evidenceKind =
        body.evidenceKind === "bank_ereceipt" ? "bank_ereceipt" : "device_read";
      const via = body.via === "notification" ? "notification" : "screen";
      if (env.SETTLEMENT_PAIRING_ALLOW_PRIVATE !== "1") {
        const reason = await nonPublicEndpointReason(grant.endpoint);
        if (reason)
          return reply
            .code(422)
            .send({ error: `pairing endpoint rejected: ${reason}` });
      }
      const read = deps.readDevice ?? defaultDeviceRead;
      let result: DeviceReadResult;
      try {
        result = await read({
          grant,
          side,
          rail: swap.wantRail,
          expected,
          evidenceKind,
          via,
          ...(env.SETTLEMENT_PAIRING_ALLOW_PRIVATE !== "1"
            ? { fetchImpl: publicOnlyFetch }
            : {}),
          ...(body.receiptVerified !== undefined
            ? { receiptVerified: !!body.receiptVerified }
            : {}),
        });
      } catch (e) {
        request.log.warn(
          { swapId, err: String(e).slice(0, 500) },
          "device read failed",
        );
        return reply.code(502).send({ error: "device read failed" });
      }
      return {
        swapId,
        side,
        verdict: result.verdict,
        check: result.check,
        entry: result.entry ?? null,
        next: "the wallet signs `verdict` and POSTs it to /swaps/:swapId/verify",
      };
    },
  );

  /** Either party can freeze a fiat swap mid-review; tokens stay locked. */
  app.post<{ Params: { swapId: string } }>(
    "/swaps/:swapId/dispute",
    async (request, reply) => {
      const { swapId } = request.params;
      if (!SWAP_ID_RE.test(swapId))
        return reply.code(400).send({ error: "invalid swapId" });
      const body = (request.body ?? {}) as Record<string, unknown>;
      const swap = await deps.store.getSwap(swapId);
      if (!swap) return reply.code(404).send({ error: "unknown swap" });
      const did = typeof body.did === "string" ? body.did : "";
      if (!did) return reply.code(400).send({ error: "did required" });
      if (did !== swap.buyerDid && did !== swap.sellerDid)
        return reply.code(403).send({ error: "not a swap party" });
      const signed = validateSignedRequest(
        body,
        did,
        guard,
        "write",
        request.url.split("?")[0],
      );
      if (!signed.ok)
        return reply.code(signed.status ?? 400).send({ error: signed.error });
      if (swap.dispute && swap.dispute !== "RESOLVED")
        return reply.code(409).send({ error: "dispute already open" });
      if (
        swap.status !== "PAYMENT_PENDING" &&
        swap.status !== "PAYMENT_CLAIMED"
      ) {
        return reply
          .code(409)
          .send({
            error: `dispute requires PAYMENT_PENDING or PAYMENT_CLAIMED (swap is ${swap.status})`,
          });
      }
      const reason =
        typeof body.reason === "string" && body.reason.trim()
          ? body.reason.trim().slice(0, 512)
          : undefined;
      const stored = await persist({
        ...swap,
        seq: swap.seq + 1,
        eventType: "dispute_open",
        actorDid: did,
        dispute: "OPEN",
        ...(reason ? { disputeReason: reason } : {}),
        at: now(),
      });
      return {
        swapId,
        status: stored.status,
        dispute: stored.dispute,
        disputeReason: stored.disputeReason ?? null,
      };
    },
  );

  /**
   * Admin arbitration (§1: arbiter = the engine operator, off-platform
   * evidence). Self-executing (docs/p2p.md §12): the outcome drives the escrow
   * settlement itself from the stored presign — `release` resumes the forward
   * path and settles the release spend, `refund` brings the tokens home via an
   * engine-act `expire` + the refund spend. Without a presign the outcome stays
   * armed and the winning party finishes via /escrow/cosign (buyer for a forced
   * release, seller for a refund).
   */
  app.post<{ Params: { swapId: string } }>(
    "/swaps/:swapId/dispute/resolve",
    async (request, reply) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const arbiter = requireArbiter(request, reply, body);
      if (arbiter === null) return;
      const { swapId } = request.params;
      if (!SWAP_ID_RE.test(swapId))
        return reply.code(400).send({ error: "invalid swapId" });
      const swap = await deps.store.getSwap(swapId);
      if (!swap) return reply.code(404).send({ error: "unknown swap" });
      if (!swap.dispute || swap.dispute === "RESOLVED")
        return reply.code(409).send({ error: "no active dispute" });
      const outcome = body.outcome;
      if (outcome !== "release" && outcome !== "refund") {
        return reply
          .code(400)
          .send({ error: "outcome must be release | refund" });
      }
      if (
        outcome === "release" &&
        !canTransition(swap.status, "PAYMENT_VERIFIED")
      ) {
        return reply
          .code(409)
          .send({ error: `cannot ${swap.status} → PAYMENT_VERIFIED` });
      }
      if (needsSecondApproval(swap)) {
        const pending = pendingApprovals.get(swapId);
        const live =
          pending && now() - pending.at < APPROVAL_TTL_MS ? pending : undefined;
        if (!live || live.outcome !== outcome || live.did === arbiter) {
          pendingApprovals.set(swapId, { did: arbiter, outcome, at: now() });
          return reply
            .code(202)
            .send({ swapId, outcome, approvals: 1, required: 2 });
        }
        pendingApprovals.delete(swapId);
      }
      app.log.warn({ swapId, outcome, arbiter }, "dispute resolved by arbiter");
      return resolveDispute(
        swap,
        outcome,
        arbiter.startsWith("did:") ? arbiter : undefined,
      );
    },
  );

  /**
   * Seller: pre-sign both escrow spend skeletons once the lock is CONFIRMED
   * (docs/p2p.md — the settlement closure). The engine rebuilds its own copy
   * of each skeleton and verifies both signatures before storing them, so a
   * bad presign can never strand a swap at settlement time. Store-only:
   * nothing here is anchored or broadcast — the escrow hook later spends with
   * its own key as the second signature.
   */
  /**
   * Escrow signing context (party-scoped): what the wallet needs to rebuild
   * the two spend skeletons. The general swap view redacts `receiveAddress`
   * (the release destination) because it is only needed here — both parties
   * pull it over this signed, escrow-only endpoint instead of widening the
   * view. `presigned` mirrors the wallet-view flag for the retry flow.
   */
  /**
   * Buyer: (re)set the release address. The `social.p2p-swap` record omits it
   * (privacy), so a projection rebuild before the store-only copy existed can
   * lose it — without it the seller cannot pre-sign or release the escrow.
   * Only the buyer may choose where their tokens are released.
   */
  app.post<{ Params: { swapId: string } }>(
    "/swaps/:swapId/receive-address",
    async (request, reply) => {
      const { swapId } = request.params;
      if (!SWAP_ID_RE.test(swapId))
        return reply.code(400).send({ error: "invalid swapId" });
      const body = (request.body ?? {}) as Record<string, unknown>;
      const did = typeof body.did === "string" ? body.did : "";
      if (!did) return reply.code(400).send({ error: "did required" });
      const swap = await deps.store.getSwap(swapId);
      if (!swap) return reply.code(404).send({ error: "unknown swap" });
      if (did !== swap.buyerDid)
        return reply.code(403).send({ error: "buyer signer required" });
      const signed = validateSignedRequest(
        body,
        did,
        guard,
        "write",
        request.url.split("?")[0],
      );
      if (!signed.ok)
        return reply.code(signed.status ?? 400).send({ error: signed.error });
      if (
        ![
          "MATCHED",
          "ESCROW_LOCKED",
          "PAYMENT_PENDING",
          "PAYMENT_CLAIMED",
          "PAYMENT_VERIFIED",
        ].includes(swap.status)
      ) {
        return reply.code(409).send({ error: `swap is ${swap.status}` });
      }
      const address =
        typeof body.address === "string" ? body.address.trim() : "";
      if (!address || address.length > 128 || !destAddress(address)) {
        return reply.code(400).send({ error: "invalid receiveAddress" });
      }
      await deps.store.setSwapReceiveAddress(swapId, address);
      return { swapId, receiveAddress: address };
    },
  );

  app.post<{ Params: { swapId: string } }>(
    "/swaps/:swapId/escrow/context",
    async (request, reply) => {
      const { swapId } = request.params;
      if (!SWAP_ID_RE.test(swapId))
        return reply.code(400).send({ error: "invalid swapId" });
      const body = (request.body ?? {}) as Record<string, unknown>;
      const swap = await deps.store.getSwap(swapId);
      if (!swap) return reply.code(404).send({ error: "unknown swap" });
      const did = typeof body.did === "string" ? body.did : "";
      if (!did) return reply.code(400).send({ error: "did required" });
      if (did !== swap.sellerDid && did !== swap.buyerDid)
        return reply.code(403).send({ error: "not a swap party" });
      const signed = validateSignedRequest(
        body,
        did,
        guard,
        "read",
        request.url.split("?")[0],
      );
      if (!signed.ok)
        return reply.code(signed.status ?? 400).send({ error: signed.error });
      if (!swap.escrowAddress || !swap.escrowTxHash)
        return reply.code(409).send({ error: "swap has no locked escrow" });
      const row = await deps.store.getEscrowSigning(swapId);
      return {
        swapId,
        escrowAddress: swap.escrowAddress,
        escrowTxHash: swap.escrowTxHash,
        receiveAddress: swap.receiveAddress ?? "",
        sellerDid: swap.sellerDid ?? "",
        buyerDid: swap.buyerDid ?? "",
        presigned: !!row,
      };
    },
  );

  app.post<{ Params: { swapId: string } }>(
    "/swaps/:swapId/escrow/presign",
    async (request, reply) => {
      const { swapId } = request.params;
      if (!SWAP_ID_RE.test(swapId))
        return reply.code(400).send({ error: "invalid swapId" });
      const body = (request.body ?? {}) as Record<string, unknown>;
      const swap = await deps.store.getSwap(swapId);
      if (!swap) return reply.code(404).send({ error: "unknown swap" });
      const did = typeof body.did === "string" ? body.did : "";
      if (!did) return reply.code(400).send({ error: "did required" });
      if (did !== swap.sellerDid)
        return reply.code(403).send({ error: "seller signer required" });
      const signed = validateSignedRequest(
        body,
        did,
        guard,
        "write",
        request.url.split("?")[0],
      );
      if (!signed.ok)
        return reply.code(signed.status ?? 400).send({ error: signed.error });
      if (!deps.chain)
        return reply.code(503).send({ error: "chain not configured" });
      if (!swap.escrowTxHash || !swap.escrowAddress)
        return reply.code(409).send({ error: "swap has no locked escrow" });
      const releaseSig =
        typeof body.releaseSig === "string" ? body.releaseSig.trim() : "";
      const refundSig =
        typeof body.refundSig === "string" ? body.refundSig.trim() : "";
      const refundAddress =
        typeof body.refundAddress === "string" ? body.refundAddress.trim() : "";
      if (!releaseSig || !refundSig)
        return reply
          .code(400)
          .send({ error: "releaseSig and refundSig required" });
      if (!destAddress(refundAddress))
        return reply
          .code(400)
          .send({ error: "refundAddress must be a base58 address" });
      const receive = swap.receiveAddress
        ? destAddress(swap.receiveAddress)
        : null;
      if (!receive)
        return reply.code(409).send({ error: "swap has no receive address" });

      const ctx = escrowContext(swap);
      if ("code" in ctx)
        return reply.code(ctx.code).send({ error: ctx.reason });
      let sellerKey: PQKey;
      try {
        sellerKey = keyFromDid(did);
      } catch {
        return reply.code(409).send({ error: "did has no PQ escrow key" });
      }
      if (ctx.vault.indexOf(sellerKey) < 0) {
        return reply
          .code(409)
          .send({ error: "seller key is not an escrow participant" });
      }
      const releaseSkel = await buildSkeleton({
        chain: deps.chain,
        vault: ctx.vault,
        escrowAddress: swap.escrowAddress,
        escrowTxHash: swap.escrowTxHash,
        to: receive,
      });
      const refundSkel = await buildSkeleton({
        chain: deps.chain,
        vault: ctx.vault,
        escrowAddress: swap.escrowAddress,
        escrowTxHash: swap.escrowTxHash,
        to: destAddress(refundAddress)!,
      });
      if (!releaseSkel || !refundSkel) {
        return reply
          .code(409)
          .send({
            error:
              "escrow output not found (lock unconfirmed or already spent)",
          });
      }
      if (!verifyParticipantSig(releaseSkel.sighash, releaseSig, sellerKey)) {
        return reply
          .code(422)
          .send({
            error: "releaseSig does not verify against the release skeleton",
          });
      }
      if (!verifyParticipantSig(refundSkel.sighash, refundSig, sellerKey)) {
        return reply
          .code(422)
          .send({
            error: "refundSig does not verify against the refund skeleton",
          });
      }
      await rememberSpend(swap, {
        refundAddress,
        releaseSig,
        refundSig,
        releaseSignerDid: did,
        refundSignerDid: did,
      });
      return { swapId, presigned: true, refundAddress };
    },
  );

  /**
   * Party co-sign (Path A): the wallet signs the exact skeleton, the engine
   * adds its own key, broadcasts, and settles the state machine only after
   * CONFIRMED — the manual counterpart of the escrow hook, which does the same
   * for a presigned swap with nobody watching. `kind=refund` is seller-only:
   * a refund pays the seller's `refundAddress`, which only the seller chooses.
   */
  app.post<{ Params: { swapId: string } }>(
    "/swaps/:swapId/escrow/cosign",
    async (request, reply) => {
      const { swapId } = request.params;
      if (!SWAP_ID_RE.test(swapId))
        return reply.code(400).send({ error: "invalid swapId" });
      const body = (request.body ?? {}) as Record<string, unknown>;
      const swap = await deps.store.getSwap(swapId);
      if (!swap) return reply.code(404).send({ error: "unknown swap" });
      const did = typeof body.did === "string" ? body.did : "";
      if (!did) return reply.code(400).send({ error: "did required" });
      if (did !== swap.sellerDid && did !== swap.buyerDid)
        return reply.code(403).send({ error: "not a swap party" });
      const kind =
        body.kind === "release" || body.kind === "refund"
          ? (body.kind as EscrowKind)
          : null;
      if (!kind)
        return reply.code(400).send({ error: "kind must be release | refund" });
      if (kind === "refund" && did !== swap.sellerDid)
        return reply
          .code(403)
          .send({ error: "seller signer required for a refund" });
      const signed = validateSignedRequest(
        body,
        did,
        guard,
        "write",
        request.url.split("?")[0],
      );
      if (!signed.ok)
        return reply.code(signed.status ?? 400).send({ error: signed.error });
      const sigHex = typeof body.sig === "string" ? body.sig.trim() : "";
      if (!sigHex) return reply.code(400).send({ error: "sig required" });
      let refundAddress = "";
      if (kind === "refund") {
        const fromBody =
          typeof body.refundAddress === "string"
            ? body.refundAddress.trim()
            : "";
        const row = fromBody ? null : await deps.store.getEscrowSigning(swapId);
        refundAddress = fromBody || row?.refundAddress || "";
        if (!destAddress(refundAddress))
          return reply
            .code(400)
            .send({ error: "refundAddress required (body or presign)" });
      }
      let signerKey: PQKey;
      try {
        signerKey = keyFromDid(did);
      } catch {
        return reply.code(409).send({ error: "did has no PQ escrow key" });
      }
      const res = await settleEscrow({
        swap,
        kind,
        sigHex,
        signerDid: did,
        signerKey,
        refundAddress,
        actorDid: kind === "release" ? engineDid() || did : did,
      });
      if (!res.ok) return reply.code(res.code).send({ error: res.reason });
      return reply.code(res.pending ? 202 : 200).send({
        swapId,
        status: res.status,
        txHash: res.txHash,
        pending: res.pending,
      });
    },
  );

  /** Seller: upsert a CNY collection profile. PII: store + instruction reveals only. */
  app.post("/profiles", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const did = typeof body.did === "string" ? body.did : "";
    if (!did) return reply.code(400).send({ error: "did required" });
    const method = typeof body.method === "string" ? body.method : "";
    if (!(FIAT_RAILS as readonly string[]).includes(method)) {
      return reply
        .code(400)
        .send({ error: `method must be one of: ${FIAT_RAILS.join(", ")}` });
    }
    const accountName =
      typeof body.accountName === "string" ? body.accountName.trim() : "";
    if (!accountName || accountName.length > 64)
      return reply.code(400).send({ error: "invalid accountName (1..64)" });
    const account = typeof body.account === "string" ? body.account.trim() : "";
    if (!account || account.length > 128)
      return reply.code(400).send({ error: "invalid account (1..128)" });
    const bankName =
      typeof body.bankName === "string" && body.bankName.trim()
        ? body.bankName.trim()
        : undefined;
    if (bankName && bankName.length > 64)
      return reply.code(400).send({ error: "invalid bankName (1..64)" });
    const qr = typeof body.qr === "string" && body.qr ? body.qr : undefined;
    if (qr && qr.length > MAX_RECEIPT_CHARS)
      return reply
        .code(413)
        .send({ error: `qr too large (max ${MAX_RECEIPT_CHARS} chars)` });
    const signed = validateSignedRequest(
      body,
      did,
      guard,
      "write",
      request.url.split("?")[0],
    );
    if (!signed.ok)
      return reply.code(signed.status ?? 400).send({ error: signed.error });
    const profile: PaymentProfile = {
      sellerDid: did,
      method: method as CnyRail,
      accountName,
      account,
      ...(bankName ? { bankName } : {}),
      ...(qr ? { qr } : {}),
      updatedAt: now(),
    };
    await deps.store.upsertProfile(profile);
    return { ok: true, method, updatedAt: profile.updatedAt };
  });

  /** Seller: list own profiles. */
  app.post("/profiles/mine", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const did = typeof body.did === "string" ? body.did : "";
    if (!did) return reply.code(400).send({ error: "did required" });
    const signed = validateSignedRequest(
      body,
      did,
      guard,
      "read",
      request.url.split("?")[0],
    );
    if (!signed.ok)
      return reply.code(signed.status ?? 400).send({ error: signed.error });
    return { profiles: await deps.store.listProfiles(did) };
  });

  return app;
}

async function main() {
  const { Pool } = await import("pg");
  const { PgSettlementStore, MemSettlementStore } = await import("./store.js");
  const { BlobSettlementStore } = await import("./storeBlob.js");
  const { blobStoreFromEnv } = await import("./blob.js");
  const { anchorFromEnv, l1Anchor } = await import("./anchor.js");
  const { PooledChainClient, poolFromEnv } = await import("./discovery.js");
  const {
    syncOnce,
    HttpSocialSource,
    fetchRecordByTxid,
    pgCursorStore,
    MemCursorStore,
    ensureWatchSchema,
  } = await import("./replay.js");
  const env = process.env;
  const { loadSecretFiles } = await import("./secrets.js");
  loadSecretFiles(env);
  // Store selection: pg (default when POSTGRES_URL is set), blob (no Postgres —
  // chain-derived projection in memory + confidential data in the encrypted
  // blob store), or mem (dev/e2e). A blob deploy without a blob target throws.
  const storeMode =
    env.SETTLEMENT_STORE === "mem" || env.SETTLEMENT_STORE === "blob"
      ? env.SETTLEMENT_STORE
      : env.POSTGRES_URL
      ? "pg"
      : "mem";
  const pool =
    storeMode === "pg"
      ? new Pool({ connectionString: env.POSTGRES_URL! })
      : null;
  const receiptBlobs =
    env.SETTLEMENT_BLOB_URL?.trim() || env.SETTLEMENT_BLOB_DIR?.trim()
      ? blobStoreFromEnv(env)
      : null;
  const store =
    storeMode === "pg"
      ? new PgSettlementStore(pool!, receiptBlobs)
      : storeMode === "blob"
      ? new BlobSettlementStore(blobStoreFromEnv(env))
      : new MemSettlementStore();
  if (pool) await ensureWatchSchema(pool);
  // Persist signed-request nonces in pg so a restart cannot replay one (§18.1);
  // mem/blob have no database and keep the in-memory set only.
  const nonceStore = pool ? new PgNonceStore(pool) : undefined;
  if (nonceStore) {
    await nonceStore.ensureSchema();
    await nonceStore.prune(Date.now()).catch(() => {});
  }
  console.log(`p2p-engine: store=${storeMode}`);
  const anchorCfg = anchorFromEnv(env);
  if (
    (env.SETTLEMENT_L1_URL ||
      env.SETTLEMENT_L1_SOCIAL_URL ||
      env.SETTLEMENT_L1_SOCIAL_URLS) &&
    !anchorCfg
  ) {
    console.warn(
      "p2p-engine: L1-SOCIAL configured but SETTLEMENT_ENGINE_KEY is missing/invalid or SETTLEMENT_ENGINE_DID is mismatched — swap events will NOT be anchored",
    );
  }
  // Discovery (docs/p2p.md): pinned URLs first, optional DNS/registry, and a
  // health-gated pool per role. Boot probes run before listen so the first
  // request already has a verified endpoint (or fails closed, as with no env).
  const l0Pool = poolFromEnv(env, "l0");
  // Without L0 every escrow lock/release proof is skipped — only for mem/dev.
  if (!l0Pool && storeMode !== "mem" && env.SETTLEMENT_ALLOW_NO_CHAIN !== "1") {
    throw new Error(
      "no L0 endpoint configured (SETTLEMENT_L0_URL[S]/SETTLEMENT_SEEDS_URLS): escrow proofs would be skipped; set SETTLEMENT_ALLOW_NO_CHAIN=1 only for dev",
    );
  }
  const socialPool = poolFromEnv(env, "social");
  const l0Quorum = Math.max(
    1,
    Math.floor(Number(env.SETTLEMENT_L0_QUORUM ?? 1)) || 1,
  );
  await Promise.all([l0Pool?.start(), socialPool?.start()]);
  const anchorMode = normalizeAnchorMode(env.SETTLEMENT_ANCHOR_MODE, storeMode);
  if (storeMode === "blob" && !anchorCfg) {
    throw new Error(
      "SETTLEMENT_STORE=blob needs a valid SETTLEMENT_ENGINE_KEY and L1-SOCIAL URL: swap events are only durable on chain",
    );
  }
  const anchor =
    anchorMode !== "off" && anchorCfg
      ? l1Anchor(
          socialPool
            ? { ...anchorCfg, resolveUrl: () => socialPool.best() }
            : anchorCfg,
        )
      : undefined;
  if (anchorMode === "off") {
    console.log(
      "p2p-engine: SETTLEMENT_ANCHOR_MODE=off — swap events are not anchored on L1-SOCIAL",
    );
  }
  // Seller-anchored orders land on L1-SOCIAL before the index sees them: prove
  // the confirmed block carries the exact `social.p2p-order` record the request
  // claims (docs/p2p.md §11). No social endpoint configured → no check
  // (mock/dev). Fail-closed once configured: a node that is down returns
  // `{ok:false}` (409), never a silent accept.
  const socialUrl = () =>
    socialPool?.best() ?? (env.SETTLEMENT_L1_SOCIAL_URL?.trim() || null);
  const socialConfigured = !!(
    socialPool ||
    env.SETTLEMENT_L1_SOCIAL_URL?.trim() ||
    env.SETTLEMENT_L1_SOCIAL_URLS?.trim() ||
    env.SETTLEMENT_L1_URL?.trim() ||
    env.L1_SOCIAL_URL?.trim()
  );
  const verifyOrderTx =
    socialConfigured && env.SETTLEMENT_ORDER_TX_VERIFY !== "0"
      ? async (
          check: OrderTxCheck,
        ): Promise<{ ok: boolean; error?: string }> => {
          const url = socialUrl();
          if (!url)
            return { ok: false, error: "no healthy L1-SOCIAL endpoint" };
          let st;
          try {
            st = await new HttpChainClient(url).transactionStatus(check.txid);
          } catch {
            return { ok: false, error: "L1-SOCIAL unreachable" };
          }
          if (st.status !== "CONFIRMED")
            return { ok: false, error: "txid not confirmed on L1-SOCIAL" };
          if (!st.blockHash)
            return { ok: false, error: "confirmed tx has no block hash" };
          let rec: Record<string, unknown> | null;
          try {
            rec = await fetchRecordByTxid(
              new HttpSocialSource(url, fetch, 10_000, settlementParams(env)),
              st.blockHash,
              check.txid,
            );
          } catch {
            return { ok: false, error: "L1-SOCIAL block read failed" };
          }
          if (!rec)
            return {
              ok: false,
              error: "anchored order record not found in the confirmed block",
            };
          const valid = validateP2pOrderRecord(rec as never);
          if (!valid.ok)
            return {
              ok: false,
              error: `anchored order record invalid: ${valid.error}`,
            };
          if (!verifyRecordSig(rec as never))
            return {
              ok: false,
              error: "anchored order record signature invalid",
            };
          const r = rec as unknown as P2pOrderRecord;
          if (r.from !== check.sellerDid)
            return {
              ok: false,
              error: "anchored record author is not the seller",
            };
          if (r.to !== check.orderId)
            return { ok: false, error: "anchored record orderId mismatch" };
          if (r.status !== check.status)
            return { ok: false, error: "anchored record status mismatch" };
          if (check.status === "OPEN" && check.terms) {
            for (const field of [
              "giveToken",
              "giveAmount",
              "giveChain",
              "wantCurrency",
              "wantAmount",
              "wantRail",
            ] as const) {
              if (String(r[field] ?? "") !== String(check.terms[field])) {
                return {
                  ok: false,
                  error: `anchored record ${field} mismatch`,
                };
              }
            }
            if (Number(r.validUntil) !== check.terms.validUntil) {
              return {
                ok: false,
                error: "anchored record validUntil mismatch",
              };
            }
          }
          return { ok: true };
        }
      : undefined;
  const watchState = {
    height: null as number | null,
    hash: null as string | null,
    lastRunAt: null as number | null,
    lastError: null as string | null,
  };
  // Blob mode keeps its chain-derived projection in memory, so it must replay
  // from the chain at boot (the projector is not optional there).
  const watchOn =
    (env.SETTLEMENT_WATCH === "1" || storeMode === "blob") && socialConfigured;
  if (storeMode === "blob" && !socialConfigured) {
    console.warn(
      "p2p-engine: store=blob without an L1-SOCIAL endpoint — the order/swap projection cannot be rebuilt",
    );
  }
  const app = await buildApp({
    store,
    chain: l0Pool ? new PooledChainClient(l0Pool) : null,
    ...(l0Pool && l0Quorum > 1
      ? {
          proofChains: () =>
            l0Pool.quorumUrls(l0Quorum)?.map((u) => new HttpChainClient(u)) ??
            null,
        }
      : {}),
    ...(nonceStore ? { nonceStore } : {}),
    ...(anchor
      ? { anchor, anchorBestEffort: anchorMode === "best-effort" }
      : {}),
    ...(verifyOrderTx
      ? {
          verifyOrderTx,
          orderTxTries: Number(env.SETTLEMENT_ORDER_TX_TRIES ?? 4),
        }
      : {}),
    ...(watchOn ? { watchState } : {}),
  });
  app.addHook("onClose", async () => {
    l0Pool?.stop();
    socialPool?.stop();
    if (watchTimer) clearInterval(watchTimer);
  });
  // Listen BEFORE the boot chain-scan replay: the projector's first pass walks
  // up to SETTLEMENT_WATCH_MAX_WALK blocks over HTTP (minutes from a cold
  // cursor), and gating listen() on it left the engine unreachable — the
  // health check failed and Caddy served 502 for ~10 min after each (re)start.
  await app.listen({
    port: Number(env.PORT ?? 8108),
    host: env.HOST ?? "127.0.0.1",
  });
  // Chain-scan projector (docs/p2p.md §14): on boot + every interval, walk
  // back from the head to the cursor and apply new records. Mem store replays
  // from genesis each boot (idempotent); PG resumes from p2p_watch_cursor.
  let watchTimer: NodeJS.Timeout | undefined;
  if (watchOn) {
    const cursors = pool ? pgCursorStore(pool) : new MemCursorStore();
    const maxWalk = Number(env.SETTLEMENT_WATCH_MAX_WALK ?? 2000);
    let ticking = false;
    const tick = async () => {
      // A walk slower than the interval (a cold cursor / a long window) must not
      // stack: setInterval does not await, so overlapping walks each re-scan from
      // the head and hammer the L1-SOCIAL endpoint (observed ~69 getBlockByHash/s
      // per region saturating the link). One in flight at a time.
      if (ticking) return;
      ticking = true;
      try {
        const url = socialUrl();
        if (!url) throw new Error("no healthy L1-SOCIAL endpoint");
        const r = await syncOnce(new HttpSocialSource(url), store, cursors, {
          maxWalk,
        });
        if (r.error) watchState.lastError = r.error;
        else {
          watchState.height = r.cursor?.height ?? null;
          watchState.hash = r.cursor?.hash ?? null;
          watchState.lastError = r.conflicts.length
            ? `${r.conflicts.length} conflict(s)`
            : null;
          if (r.conflicts.length)
            console.warn(
              "p2p-engine watch: conflicts",
              r.conflicts.slice(0, 5),
            );
        }
      } catch (e) {
        watchState.lastError = e instanceof Error ? e.message : String(e);
      } finally {
        watchState.lastRunAt = Date.now();
        ticking = false;
      }
    };
    void tick(); // boot replay in the background — must never gate listen()
    watchTimer = setInterval(
      () => void tick(),
      Number(env.SETTLEMENT_WATCH_INTERVAL_MS ?? 15_000),
    );
    watchTimer.unref?.();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
