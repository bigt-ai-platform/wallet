/**
 * Settlement store (docs/p2p.md). Orders are the engine's intake; swaps are an
 * append-only event log whose current state is the latest event. Both are
 * rebuildable (the on-chain `social.p2p-swap` records are the durable audit
 * seed), so Postgres here is a projection, per AGENTS.md invariant #1 — the
 * append-only shape means a replay never mutates history.
 */
import type {
  EscrowSigning,
  PaymentInstructions,
  PaymentProfile,
  PaymentProof,
  PaymentVerification,
  P2pOrder,
  P2pSwapEvent,
  StoredPairing,
  SwapCursor,
} from "./types.js";
import type { BlobStore } from "./blob.js";
import { isPaymentInstructions } from "./types.js";
import { isDeepStrictEqual } from "node:util";
import { addAmounts, subtractAmounts, compareAmounts } from "p2p-protocol";

export class SettlementConflict extends Error {
  readonly statusCode = 409;
}

/** Blob collection for buyer receipt bytes (docs/p2p.md §14). */
const RECEIPTS = "receipts";

function returnsOrderQuantity(event: P2pSwapEvent): boolean {
  return (event.status === "ESCROW_REFUNDED" && !!event.refundTxHash) ||
    ((event.status === "CANCELLED" || event.status === "EXPIRED") && !event.escrowTxHash);
}

export interface SettlementStore {
  createOrder(o: P2pOrder): Promise<void>;
  getOrder(orderId: string): Promise<P2pOrder | null>;
  /** Attach the verified legacy-EC funding key on an idempotent re-post (the
   *  chain projector may have indexed the order first, without the proof). */
  setOrderFundsHash(orderId: string, fundsHash: string): Promise<void>;
  /** Buyer's release destination. Store-only: the on-chain `social.p2p-swap`
   *  record omits it, so a projection rebuild would otherwise lose the address
   *  needed to pre-sign/release the escrow. */
  setSwapReceiveAddress(swapId: string, address: string): Promise<void>;
  listOrders(status?: string): Promise<P2pOrder[]>;
  /** ACTIVE → MATCHED when the whole order is taken; a partial fill passes
   *  `remainingGive` and the order stays ACTIVE with that reduced amount.
   *  Returns false when the order was not ACTIVE (lost race). */
  markOrderMatched(orderId: string, swapId: string, remainingGive?: string, expectedRemaining?: string): Promise<boolean>;
  /** ACTIVE → CANCELLED. Returns false when the order was not ACTIVE (lost race). */
  markOrderCancelled(orderId: string): Promise<boolean>;
  /** Restore a swap's reservation once, without reopening a cancelled order. */
  reopenOrder(orderId: string, swapId: string): Promise<void>;
  hasOrderReservation(orderId: string, swapId: string): Promise<boolean>;
  appendEvent(e: P2pSwapEvent, prepare?: () => Promise<P2pSwapEvent>): Promise<void>;
  events(swapId: string): Promise<P2pSwapEvent[]>;
  /** The whole append-only log — input for derived projections (reputation). */
  allEvents(): Promise<P2pSwapEvent[]>;
  getSwap(swapId: string): Promise<P2pSwapEvent | null>;
  /** Latest event per swap, newest first (the swap's current state). */
  listSwaps(limit?: number): Promise<P2pSwapEvent[]>;
  /**
   * Latest event per swap whose status is one of [statuses], newest first.
   * Background workers scan this instead of `listSwaps`: filtering in the
   * store keeps a long tail of completed swaps from starving older eligible
   * ones out of the result window. [before] is the keyset cursor (exclusive).
   */
  listSwapsByStatus(
    statuses: readonly string[],
    limit?: number,
    before?: SwapCursor,
  ): Promise<P2pSwapEvent[]>;
  /** Latest event per swap where `did` is the seller or buyer (party-scoped reads). */
  listSwapsForDid(did: string, limit?: number): Promise<P2pSwapEvent[]>;
  /** The frozen payment destination issued for a swap (store-only, PII).
   *  Distinguishes "absent" (null) from "store unavailable" (throws) so a
   *  read outage can never be mistaken for a legacy swap. */
  getSwapInstructions(swapId: string): Promise<PaymentInstructions | null>;
  /** Freeze the payment destination. **First write wins**: a concurrent or
   *  replayed caller gets the stored value back and must use it for both the
   *  swap event and the response, so the two can never disagree. */
  putSwapInstructions(
    swapId: string,
    instructions: PaymentInstructions,
  ): Promise<PaymentInstructions>;
  /** The seller's collection profile for one rail (docs/p2p.md §11). */
  getProfile(sellerDid: string, method: string): Promise<PaymentProfile | null>;
  /** All CNY profiles the seller has saved. */
  listProfiles(sellerDid: string): Promise<PaymentProfile[]>;
  upsertProfile(p: PaymentProfile): Promise<void>;
  /** Append a buyer payment proof (multiple kept: overwrites before confirm). */
  addProof(p: PaymentProof): Promise<void>;
  proofs(swapId: string): Promise<PaymentProof[]>;
  /** Append a device-side payment verdict (store-only evidence, docs/p2p.md §12). */
  addVerification(v: PaymentVerification): Promise<void>;
  verifications(swapId: string): Promise<PaymentVerification[]>;
  /** Store a device pairing grant (consent record, store-only — docs/p2p.md §12). */
  putPairing(p: StoredPairing): Promise<void>;
  getPairing(did: string, pairingId: string): Promise<StoredPairing | null>;
  pairingsForDid(did: string): Promise<StoredPairing[]>;
  /** Upsert the escrow spend signatures / submitted tx for one swap. */
  putEscrowSigning(s: EscrowSigning): Promise<void>;
  getEscrowSigning(swapId: string): Promise<EscrowSigning | null>;
}

export class MemSettlementStore implements SettlementStore {
  private readonly eventLocks = new Map<string, Promise<void>>();
  private readonly reservations = new Map<string, Map<string, string>>();
  readonly orders = new Map<string, P2pOrder>();
  readonly swapEvents = new Map<string, P2pSwapEvent[]>();
  readonly paymentProfiles = new Map<string, PaymentProfile>();
  readonly paymentProofs = new Map<string, PaymentProof[]>();
  readonly paymentVerifications = new Map<string, PaymentVerification[]>();
  readonly pairings = new Map<string, StoredPairing>();
  readonly escrowSignings = new Map<string, EscrowSigning>();
  /** swapId → buyer receive address (store-only, survives a projection wipe). */
  readonly swapReceive = new Map<string, string>();
  /** swapId → the payment destination frozen at first issue (store-only). */
  readonly swapInstructions = new Map<string, PaymentInstructions>();

  async createOrder(o: P2pOrder): Promise<void> {
    if (!this.orders.has(o.orderId)) this.orders.set(o.orderId, o);
  }

  async getOrder(orderId: string): Promise<P2pOrder | null> {
    return this.orders.get(orderId) ?? null;
  }

  async setOrderFundsHash(orderId: string, fundsHash: string): Promise<void> {
    const o = this.orders.get(orderId);
    if (o) o.fundsHash = fundsHash;
  }

  async listOrders(status?: string): Promise<P2pOrder[]> {
    return [...this.orders.values()]
      .filter((o) => !status || o.status === status)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 100);
  }

  async markOrderMatched(orderId: string, swapId: string, remainingGive?: string, expectedRemaining?: string): Promise<boolean> {
    const o = this.orders.get(orderId);
    if (!o || o.status !== "ACTIVE") return false;
    if (expectedRemaining !== undefined && (o.remainingGive ?? o.giveAmount) !== expectedRemaining) return false;
    const reservations = this.reservations.get(orderId) ?? new Map<string, string>();
    if (reservations.has(swapId)) return false;
    const remaining = remainingGive ?? "0";
    const quantity = subtractAmounts(o.remainingGive ?? o.giveAmount, remaining);
    if (compareAmounts(quantity, "0") <= 0) return false;
    reservations.set(swapId, quantity);
    this.reservations.set(orderId, reservations);
    this.orders.set(orderId, {
      ...o, remainingGive: remaining,
      ...(compareAmounts(remaining, "0") === 0 ? { status: "MATCHED", swapId } : {}),
    });
    return true;
  }

  async markOrderCancelled(orderId: string): Promise<boolean> {
    const o = this.orders.get(orderId);
    if (!o || o.status !== "ACTIVE") return false;
    this.orders.set(orderId, { ...o, status: "CANCELLED" });
    return true;
  }

  async hasOrderReservation(orderId: string, swapId: string): Promise<boolean> {
    return this.reservations.get(orderId)?.has(swapId) ?? false;
  }

  async reopenOrder(orderId: string, swapId: string): Promise<void> {
    const o = this.orders.get(orderId);
    const reservations = this.reservations.get(orderId);
    const quantity = reservations?.get(swapId);
    if (!o || !quantity || quantity === "0") return;
    this.orders.set(orderId, {
      ...o, remainingGive: addAmounts(o.remainingGive ?? "0", quantity),
      status: o.status === "MATCHED" ? "ACTIVE" : o.status, swapId: undefined,
    });
    reservations!.set(swapId, "0");
  }

  async appendEvent(e: P2pSwapEvent, prepare?: () => Promise<P2pSwapEvent>): Promise<void> {
    const previous = this.eventLocks.get(e.swapId) ?? Promise.resolve();
    let unlock!: () => void;
    const lock = new Promise<void>((resolve) => { unlock = resolve; });
    this.eventLocks.set(e.swapId, lock);
    await previous;
    try {
      const list = this.swapEvents.get(e.swapId) ?? [];
      if (prepare && e.seq !== (list.at(-1)?.seq ?? -1) + 1) {
        throw new SettlementConflict("swap changed; reload and retry");
      }
      const stored = prepare ? await prepare() : e;
      const existing = list.find((item) => item.seq === stored.seq);
      if (existing && !isDeepStrictEqual(existing, stored)) {
        throw new SettlementConflict("conflicting swap event");
      }
      if (!existing) list.push(stored);
      if (stored.receiveAddress) this.swapReceive.set(stored.swapId, stored.receiveAddress);
      list.sort((first, second) => first.seq - second.seq);
      this.swapEvents.set(e.swapId, list);
      if (stored.orderId && returnsOrderQuantity(stored)) {
        await this.reopenOrder(stored.orderId, stored.swapId);
      }
    } finally {
      unlock();
      if (this.eventLocks.get(e.swapId) === lock) this.eventLocks.delete(e.swapId);
    }
  }

  async events(swapId: string): Promise<P2pSwapEvent[]> {
    return [...(this.swapEvents.get(swapId) ?? [])];
  }

  async allEvents(): Promise<P2pSwapEvent[]> {
    return [...this.swapEvents.values()].flat();
  }

  async getSwap(swapId: string): Promise<P2pSwapEvent | null> {
    const list = this.swapEvents.get(swapId) ?? [];
    return list.length ? this.withReceive(list[list.length - 1]) : null;
  }

  private withReceive(swap: P2pSwapEvent): P2pSwapEvent {
    if (swap.receiveAddress) return swap;
    const address = this.swapReceive.get(swap.swapId);
    return address ? { ...swap, receiveAddress: address } : swap;
  }

  async setSwapReceiveAddress(swapId: string, address: string): Promise<void> {
    this.swapReceive.set(swapId, address);
    const list = this.swapEvents.get(swapId);
    const latest = list?.[list.length - 1];
    if (latest) latest.receiveAddress = address;
  }

  async listSwaps(limit = 100): Promise<P2pSwapEvent[]> {
    return [...this.swapEvents.values()]
      .map((list) => this.withReceive(list[list.length - 1]))
      .sort((a, b) => b.at - a.at)
      .slice(0, limit);
  }

  async listSwapsByStatus(
    statuses: readonly string[],
    limit = 100,
    before?: SwapCursor,
  ): Promise<P2pSwapEvent[]> {
    const allow = new Set(statuses);
    return [...this.swapEvents.values()]
      .map((list) => this.withReceive(list[list.length - 1]))
      .filter((s) => allow.has(s.status))
      .filter(
        (s) =>
          !before ||
          s.at < before.at ||
          (s.at === before.at && s.swapId < before.swapId),
      )
      .sort((a, b) => b.at - a.at || (a.swapId < b.swapId ? 1 : -1))
      .slice(0, limit);
  }

  async getSwapInstructions(swapId: string): Promise<PaymentInstructions | null> {
    const ins = this.swapInstructions.get(swapId);
    if (!ins) return null;
    if (!isPaymentInstructions(ins))
      throw new Error(`invalid payment instructions for ${swapId}`);
    return { ...ins };
  }

  async putSwapInstructions(swapId: string, instructions: PaymentInstructions): Promise<PaymentInstructions> {
    if (!isPaymentInstructions(instructions))
      throw new Error("refusing to store invalid payment instructions");
    // No await between the check and the set: synchronous, hence atomic.
    const existing = this.swapInstructions.get(swapId);
    if (existing) return { ...existing };
    this.swapInstructions.set(swapId, { ...instructions });
    return { ...instructions };
  }

  async listSwapsForDid(did: string, limit = 100): Promise<P2pSwapEvent[]> {
    return [...this.swapEvents.values()]
      .map((list) => this.withReceive(list[list.length - 1]))
      .filter((s) => s.sellerDid === did || s.buyerDid === did)
      .sort((a, b) => b.at - a.at)
      .slice(0, limit);
  }

  async getProfile(sellerDid: string, method: string): Promise<PaymentProfile | null> {
    return this.paymentProfiles.get(`${sellerDid}|${method}`) ?? null;
  }

  async listProfiles(sellerDid: string): Promise<PaymentProfile[]> {
    return [...this.paymentProfiles.values()].filter((p) => p.sellerDid === sellerDid).sort((a, b) => a.method.localeCompare(b.method));
  }

  async upsertProfile(p: PaymentProfile): Promise<void> {
    this.paymentProfiles.set(`${p.sellerDid}|${p.method}`, p);
  }

  async addProof(p: PaymentProof): Promise<void> {
    const list = this.paymentProofs.get(p.swapId) ?? [];
    list.push(p);
    this.paymentProofs.set(p.swapId, list);
  }

  async proofs(swapId: string): Promise<PaymentProof[]> {
    return [...(this.paymentProofs.get(swapId) ?? [])];
  }

  async addVerification(v: PaymentVerification): Promise<void> {
    const list = this.paymentVerifications.get(v.swapId) ?? [];
    list.push(v);
    this.paymentVerifications.set(v.swapId, list);
  }

  async verifications(swapId: string): Promise<PaymentVerification[]> {
    return [...(this.paymentVerifications.get(swapId) ?? [])];
  }

  async putPairing(p: StoredPairing): Promise<void> {
    this.pairings.set(`${p.did}|${p.pairingId}`, { ...p });
  }

  async getPairing(did: string, pairingId: string): Promise<StoredPairing | null> {
    return this.pairings.get(`${did}|${pairingId}`) ?? null;
  }

  async pairingsForDid(did: string): Promise<StoredPairing[]> {
    return [...this.pairings.values()]
      .filter((p) => p.did === did)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  async putEscrowSigning(s: EscrowSigning): Promise<void> {
    this.escrowSignings.set(s.swapId, { ...s });
  }

  async getEscrowSigning(swapId: string): Promise<EscrowSigning | null> {
    return this.escrowSignings.get(swapId) ?? null;
  }
}

export interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

interface QueryPool extends Queryable {
  connect(): Promise<Queryable & { release(): void }>;
}

function pairingFromRow(row: any): StoredPairing {
  return {
    did: row.did,
    pairingId: row.pairing_id,
    endpoint: row.endpoint,
    deviceId: row.device_id,
    ...(row.token ? { token: row.token } : {}),
    ...(row.swap_id ? { swapId: row.swap_id } : {}),
    issuedAt: Number(row.issued_at),
    expiresAt: Number(row.expires_at),
    createdAt: new Date(row.created_at).getTime(),
    ...(row.revoked ? { revoked: true } : {}),
  };
}

function orderFromRow(row: any): P2pOrder {
  return {
    orderId: row.order_id,
    type: row.type,
    sellerDid: row.seller_did,
    giveToken: row.give_token,
    giveAmount: row.give_amount,
    giveChain: row.give_chain,
    wantCurrency: row.want_currency,
    wantAmount: row.want_amount,
    wantRail: row.want_rail,
    validUntil: Number(row.valid_until),
    status: row.status,
    signature: row.signature,
    swapId: row.swap_id ?? undefined,
    txid: row.txid ?? undefined,
    enginePubkey: row.engine_pubkey ?? undefined,
    buyerReceiveAddress: row.buyer_receive_address ?? undefined,
    minOrder: row.min_order ?? undefined,
    maxOrder: row.max_order ?? undefined,
    timeLimit: row.time_limit ?? undefined,
    remarks: row.remarks ?? undefined,
    remainingGive: row.remaining_give ?? undefined,
    ...(row.funds_hash ? { fundsHash: row.funds_hash } : {}),
    ...(row.want_rails ? { wantRails: safeParseRails(row.want_rails) } : {}),
    createdAt: new Date(row.created_at).getTime(),
  };
}

/** Parse the persisted `want_rails` JSON, or undefined when malformed. */
function safeParseRails(raw: unknown): string[] | undefined {
  try {
    const v = typeof raw === "string" ? JSON.parse(raw) : raw;
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined;
  } catch {
    return undefined;
  }
}

export class PgSettlementStore implements SettlementStore {
  /**
   * `blobs` (optional) moves the buyer's receipt **bytes** out of Postgres into
   * the durable blob store (MinIO/Drive); the row keeps only `receipt_sha256`
   * and a ref. The image is evidence, not a row anyone queries — a DB should
   * not carry the bytes.
   */
  constructor(private readonly db: Queryable | QueryPool, private readonly blobs: BlobStore | null = null) {}

  async createOrder(o: P2pOrder): Promise<void> {
    await this.db.query(
      `INSERT INTO p2p_orders (order_id, seller_did, type, give_token, give_amount, give_chain,
         want_currency, want_amount, want_rail, valid_until, status, signature, swap_id, txid, engine_pubkey,
         buyer_receive_address, min_order, max_order, time_limit, remarks, remaining_give, want_rails,
         funds_hash, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
       ON CONFLICT (order_id) DO NOTHING`,
      [
        o.orderId,
        o.sellerDid,
        o.type,
        o.giveToken,
        o.giveAmount,
        o.giveChain,
        o.wantCurrency,
        o.wantAmount,
        o.wantRail,
        o.validUntil,
        o.status,
        o.signature,
        o.swapId ?? null,
        o.txid ?? null,
        o.enginePubkey ?? null,
        o.buyerReceiveAddress ?? null,
        o.minOrder ?? null,
        o.maxOrder ?? null,
        o.timeLimit ?? null,
        o.remarks ?? null,
        o.remainingGive ?? null,
        o.wantRails ? JSON.stringify(o.wantRails) : null,
        o.fundsHash ?? null,
        new Date(o.createdAt),
      ],
    );
  }

  async getOrder(orderId: string): Promise<P2pOrder | null> {
    const res = await this.db.query(`SELECT * FROM p2p_orders WHERE order_id = $1`, [orderId]);
    return res.rows[0] ? orderFromRow(res.rows[0]) : null;
  }

  async setOrderFundsHash(orderId: string, fundsHash: string): Promise<void> {
    await this.db.query(`UPDATE p2p_orders SET funds_hash = $2 WHERE order_id = $1`, [
      orderId,
      fundsHash,
    ]);
  }

  async listOrders(status?: string): Promise<P2pOrder[]> {
    const res = status
      ? await this.db.query(`SELECT * FROM p2p_orders WHERE status = $1 ORDER BY created_at DESC LIMIT 100`, [status])
      : await this.db.query(`SELECT * FROM p2p_orders ORDER BY created_at DESC LIMIT 100`);
    return res.rows.map(orderFromRow);
  }

  async markOrderMatched(orderId: string, swapId: string, remainingGive?: string, expectedRemaining?: string): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE p2p_orders SET
        reservations = reservations || jsonb_build_object($2::text,
          (COALESCE(remaining_give, give_amount)::numeric - $3::numeric)::text),
        remaining_give = $3,
        status = CASE WHEN $3::numeric = 0 THEN 'MATCHED' ELSE 'ACTIVE' END,
        swap_id = CASE WHEN $3::numeric = 0 THEN $2 ELSE swap_id END
      WHERE order_id = $1 AND status = 'ACTIVE'
      AND NOT (reservations ? $2)
      AND $3::numeric >= 0 AND $3::numeric < COALESCE(remaining_give, give_amount)::numeric
      AND ($4::text IS NULL OR COALESCE(remaining_give, give_amount) = $4)`,
      [orderId, swapId, remainingGive ?? "0", expectedRemaining ?? null],
    );
    return (res.rowCount ?? 0) === 1;
  }

  async markOrderCancelled(orderId: string): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE p2p_orders SET status = 'CANCELLED' WHERE order_id = $1 AND status = 'ACTIVE'`,
      [orderId],
    );
    return (res.rowCount ?? 0) === 1;
  }

  async reopenOrder(orderId: string, swapId: string): Promise<void> {
    await this.restoreReservation(orderId, swapId, this.db);
  }

  async hasOrderReservation(orderId: string, swapId: string): Promise<boolean> {
    const result = await this.db.query("SELECT reservations ? $2 AS reserved FROM p2p_orders WHERE order_id = $1", [orderId, swapId]);
    return result.rows[0]?.reserved === true;
  }

  private async restoreReservation(orderId: string, swapId: string, db: Queryable): Promise<void> {
    const quantity = `COALESCE(reservations ->> $2, (
      SELECT payload ->> 'giveAmount' FROM p2p_swap_events
      WHERE swap_id = $2 AND status = 'MATCHED' AND payload ->> 'orderId' = $1
      ORDER BY event_seq LIMIT 1
    ))::numeric`;
    await db.query(
      `UPDATE p2p_orders SET
         remaining_give = (COALESCE(remaining_give, '0')::numeric + ${quantity})::text,
         status = CASE WHEN status = 'MATCHED' THEN 'ACTIVE' ELSE status END,
         swap_id = NULL,
         reservations = reservations || jsonb_build_object($2::text, '0'::text)
       WHERE order_id = $1 AND ${quantity} > 0`,
      [orderId, swapId],
    );
  }

  async appendEvent(e: P2pSwapEvent, prepare?: () => Promise<P2pSwapEvent>): Promise<void> {
    if ("connect" in this.db) {
      const client = await this.db.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`p2p-swap:${e.swapId}`]);
        if (prepare) {
          const latest = await client.query("SELECT MAX(event_seq) AS seq FROM p2p_swap_events WHERE swap_id = $1", [e.swapId]);
          if (e.seq !== Number(latest.rows[0]?.seq ?? -1) + 1) {
            throw new SettlementConflict("swap changed; reload and retry");
          }
        }
        await this.insertEvent(prepare ? await prepare() : e, client);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      return;
    }
    if (prepare) throw new Error("event persistence requires a connection pool");
    await this.insertEvent(e, this.db);
  }

  private async insertEvent(e: P2pSwapEvent, db: Queryable): Promise<void> {
    const result = await db.query(
      `INSERT INTO p2p_swap_events (swap_id, event_seq, status, event_type, actor_did, payload, txid, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (swap_id, event_seq) DO NOTHING`,
      [e.swapId, e.seq, e.status, e.eventType, e.actorDid ?? null, JSON.stringify(e), e.txid ?? null, new Date(e.at)],
    );
    if (result.rowCount === 0) {
      const existing = await db.query("SELECT payload FROM p2p_swap_events WHERE swap_id = $1 AND event_seq = $2", [e.swapId, e.seq]);
      if (!isDeepStrictEqual(existing.rows[0]?.payload, JSON.parse(JSON.stringify(e)))) {
        throw new SettlementConflict("conflicting swap event");
      }
    }
    if (e.receiveAddress) {
      await db.query(
        `INSERT INTO p2p_swap_receive (swap_id, receive_address) VALUES ($1,$2)
         ON CONFLICT (swap_id) DO UPDATE SET receive_address = EXCLUDED.receive_address`,
        [e.swapId, e.receiveAddress],
      );
    }
    if (e.orderId && returnsOrderQuantity(e)) {
      await this.restoreReservation(e.orderId, e.swapId, db);
    }
  }

  async events(swapId: string): Promise<P2pSwapEvent[]> {
    const res = await this.db.query(
      `SELECT payload FROM p2p_swap_events WHERE swap_id = $1 ORDER BY event_seq`,
      [swapId],
    );
    return res.rows.map((r) => r.payload as P2pSwapEvent);
  }

  async allEvents(): Promise<P2pSwapEvent[]> {
    const res = await this.db.query(`SELECT payload FROM p2p_swap_events ORDER BY swap_id, event_seq`);
    return res.rows.map(rowEvent);
  }

  async getSwap(swapId: string): Promise<P2pSwapEvent | null> {
    const res = await this.db.query(
      `SELECT e.payload, m.receive_address AS meta_receive
         FROM p2p_swap_events e
         LEFT JOIN p2p_swap_receive m ON m.swap_id = e.swap_id
        WHERE e.swap_id = $1 ORDER BY e.event_seq DESC LIMIT 1`,
      [swapId],
    );
    return res.rows[0] ? rowEventWithReceive(res.rows[0]) : null;
  }

  async setSwapReceiveAddress(swapId: string, address: string): Promise<void> {
    await this.db.query(
      `INSERT INTO p2p_swap_receive (swap_id, receive_address) VALUES ($1,$2)
       ON CONFLICT (swap_id) DO UPDATE SET receive_address = EXCLUDED.receive_address`,
      [swapId, address],
    );
  }

  async listSwaps(limit = 100): Promise<P2pSwapEvent[]> {
    const res = await this.db.query(
      `SELECT e.payload, m.receive_address AS meta_receive
         FROM p2p_swap_events e
         JOIN (SELECT swap_id, MAX(event_seq) AS seq FROM p2p_swap_events GROUP BY swap_id) t
           ON t.swap_id = e.swap_id AND t.seq = e.event_seq
         LEFT JOIN p2p_swap_receive m ON m.swap_id = e.swap_id
        ORDER BY e.created_at DESC LIMIT $1`,
      [limit],
    );
    return res.rows.map(rowEventWithReceive);
  }

  async listSwapsForDid(did: string, limit = 100): Promise<P2pSwapEvent[]> {
    const res = await this.db.query(
      `SELECT e.payload, m.receive_address AS meta_receive
         FROM p2p_swap_events e
         JOIN (SELECT swap_id, MAX(event_seq) AS seq FROM p2p_swap_events GROUP BY swap_id) t
           ON t.swap_id = e.swap_id AND t.seq = e.event_seq
         LEFT JOIN p2p_swap_receive m ON m.swap_id = e.swap_id
        WHERE e.payload->>'sellerDid' = $1 OR e.payload->>'buyerDid' = $1
        ORDER BY e.created_at DESC LIMIT $2`,
      [did, limit],
    );
    return res.rows.map(rowEventWithReceive);
  }

  async listSwapsByStatus(
    statuses: readonly string[],
    limit = 100,
    before?: SwapCursor,
  ): Promise<P2pSwapEvent[]> {
    const params: unknown[] = [statuses, limit];
    let keyset = "";
    if (before) {
      keyset = `AND ((e.payload->>'at')::bigint, e.swap_id) < ($3, $4)`;
      params.push(before.at, before.swapId);
    }
    const res = await this.db.query(
      `SELECT e.payload, m.receive_address AS meta_receive
         FROM p2p_swap_events e
         JOIN (SELECT swap_id, MAX(event_seq) AS seq FROM p2p_swap_events GROUP BY swap_id) t
           ON t.swap_id = e.swap_id AND t.seq = e.event_seq
         LEFT JOIN p2p_swap_receive m ON m.swap_id = e.swap_id
        WHERE e.status = ANY($1::text[]) ${keyset}
        ORDER BY (e.payload->>'at')::bigint DESC, e.swap_id DESC
        LIMIT $2`,
      params,
    );
    return res.rows.map(rowEventWithReceive);
  }

  async getSwapInstructions(swapId: string): Promise<PaymentInstructions | null> {
    const res = await this.db.query(
      `SELECT payload FROM p2p_swap_instructions WHERE swap_id = $1`,
      [swapId],
    );
    if (!res.rows[0]) return null;
    const payload = res.rows[0].payload as unknown;
    if (!isPaymentInstructions(payload))
      throw new Error(`invalid payment instructions for ${swapId}`);
    return payload;
  }

  async putSwapInstructions(swapId: string, instructions: PaymentInstructions): Promise<PaymentInstructions> {
    if (!isPaymentInstructions(instructions))
      throw new Error("refusing to store invalid payment instructions");
    // One statement decides the winner; a conflicting concurrent insert blocks
    // until it commits, then returns no row, and the follow-up read (READ
    // COMMITTED, fresh snapshot) sees the stored value.
    const inserted = await this.db.query(
      `INSERT INTO p2p_swap_instructions (swap_id, payload) VALUES ($1,$2)
       ON CONFLICT (swap_id) DO NOTHING
       RETURNING payload`,
      [swapId, JSON.stringify(instructions)],
    );
    if (inserted.rows[0]) {
      const stored = inserted.rows[0].payload as unknown;
      if (!isPaymentInstructions(stored))
        throw new Error(`invalid payment instructions for ${swapId}`);
      return stored;
    }
    // The conflict winner must be readable and valid: return only what this
    // store can prove was persisted (never the caller's unstored candidate).
    const stored = await this.getSwapInstructions(swapId);
    if (!stored)
      throw new Error(
        `instruction freeze for ${swapId} conflicted but no stored record was found`,
      );
    return stored;
  }

  async getProfile(sellerDid: string, method: string): Promise<PaymentProfile | null> {
    const res = await this.db.query(`SELECT * FROM p2p_payment_profiles WHERE seller_did = $1 AND method = $2`, [
      sellerDid,
      method,
    ]);
    return res.rows[0] ? profileFromRow(res.rows[0]) : null;
  }

  async listProfiles(sellerDid: string): Promise<PaymentProfile[]> {
    const res = await this.db.query(`SELECT * FROM p2p_payment_profiles WHERE seller_did = $1 ORDER BY method`, [
      sellerDid,
    ]);
    return res.rows.map(profileFromRow);
  }

  async upsertProfile(p: PaymentProfile): Promise<void> {
    await this.db.query(
      `INSERT INTO p2p_payment_profiles (seller_did, method, account_name, account, bank_name, qr, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (seller_did, method) DO UPDATE
         SET account_name = EXCLUDED.account_name, account = EXCLUDED.account,
             bank_name = EXCLUDED.bank_name, qr = EXCLUDED.qr, updated_at = EXCLUDED.updated_at`,
      [p.sellerDid, p.method, p.accountName, p.account, p.bankName ?? null, p.qr ?? null, new Date(p.updatedAt)],
    );
  }

  async addProof(p: PaymentProof): Promise<void> {
    let receipt = p.receipt ?? null;
    let receiptRef: string | null = null;
    if (receipt && this.blobs) {
      receiptRef = `${p.swapId}:${p.txId}:${p.createdAt}`;
      await this.blobs.put(RECEIPTS, receiptRef, { receipt });
      receipt = null; // the bytes live in the blob store, not the DB row
    }
    await this.db.query(
      `INSERT INTO p2p_payment_proofs (swap_id, tx_id, remark, receipt_sha256, receipt, receipt_ref, paid_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [p.swapId, p.txId, p.remark ?? null, p.receiptSha256 ?? null, receipt, receiptRef, p.paidAt ?? null, new Date(p.createdAt)],
    );
  }

  async proofs(swapId: string): Promise<PaymentProof[]> {
    const res = await this.db.query(
      `SELECT swap_id, tx_id, remark, receipt_sha256, receipt, receipt_ref, paid_at, created_at
       FROM p2p_payment_proofs WHERE swap_id = $1 ORDER BY seq`,
      [swapId],
    );
    const out: PaymentProof[] = [];
    for (const r of res.rows as any[]) {
      let receipt: string | undefined = r.receipt ?? undefined;
      if (!receipt && r.receipt_ref && this.blobs) {
        const blob = await this.blobs.get(RECEIPTS, r.receipt_ref);
        if (typeof blob?.receipt === "string") receipt = blob.receipt;
      }
      out.push({
        swapId: r.swap_id,
        txId: r.tx_id,
        ...(r.remark ? { remark: r.remark } : {}),
        ...(r.receipt_sha256 ? { receiptSha256: r.receipt_sha256 } : {}),
        ...(receipt ? { receipt } : {}),
        ...(r.paid_at != null ? { paidAt: Number(r.paid_at) } : {}),
        createdAt: new Date(r.created_at).getTime(),
      });
    }
    return out;
  }

  async addVerification(v: PaymentVerification): Promise<void> {
    await this.db.query(
      `INSERT INTO p2p_payment_verifications
         (swap_id, did, side, tx_id, observed, amount, counterparty_name, remark, paid_at,
          evidence_kind, receipt_verified, captures, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        v.swapId,
        v.did,
        v.side,
        v.txId ?? null,
        v.observed,
        v.amount ?? null,
        v.counterpartyName ?? null,
        v.remark ?? null,
        v.paidAt ?? null,
        v.evidenceKind,
        v.receiptVerified ?? null,
        v.captures ? JSON.stringify(v.captures) : null,
        new Date(v.createdAt),
      ],
    );
  }

  async verifications(swapId: string): Promise<PaymentVerification[]> {
    const res = await this.db.query(
      `SELECT swap_id, did, side, tx_id, observed, amount, counterparty_name, remark, paid_at,
              evidence_kind, receipt_verified, captures, created_at
       FROM p2p_payment_verifications WHERE swap_id = $1 ORDER BY seq`,
      [swapId],
    );
    return (res.rows as any[]).map((r) => ({
      swapId: r.swap_id,
      did: r.did,
      side: r.side,
      ...(r.tx_id ? { txId: r.tx_id } : {}),
      observed: r.observed,
      ...(r.amount != null ? { amount: r.amount } : {}),
      ...(r.counterparty_name ? { counterpartyName: r.counterparty_name } : {}),
      ...(r.remark ? { remark: r.remark } : {}),
      ...(r.paid_at != null ? { paidAt: Number(r.paid_at) } : {}),
      evidenceKind: r.evidence_kind,
      ...(r.receipt_verified != null ? { receiptVerified: !!r.receipt_verified } : {}),
      ...(r.captures ? { captures: JSON.parse(r.captures) } : {}),
      createdAt: new Date(r.created_at).getTime(),
    }));
  }

  async putPairing(p: StoredPairing): Promise<void> {
    await this.db.query(
      `INSERT INTO p2p_pairings (did, pairing_id, endpoint, device_id, token, swap_id, issued_at, expires_at, revoked, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (did, pairing_id) DO UPDATE SET
         endpoint   = EXCLUDED.endpoint,
         device_id  = EXCLUDED.device_id,
         token      = EXCLUDED.token,
         swap_id    = EXCLUDED.swap_id,
         issued_at  = EXCLUDED.issued_at,
         expires_at = EXCLUDED.expires_at,
         revoked    = EXCLUDED.revoked`,
      [
        p.did,
        p.pairingId,
        p.endpoint,
        p.deviceId,
        p.token ?? null,
        p.swapId ?? null,
        p.issuedAt,
        p.expiresAt,
        p.revoked ?? false,
        new Date(p.createdAt),
      ],
    );
  }

  async getPairing(did: string, pairingId: string): Promise<StoredPairing | null> {
    const res = await this.db.query(`SELECT * FROM p2p_pairings WHERE did = $1 AND pairing_id = $2`, [did, pairingId]);
    return res.rows[0] ? pairingFromRow(res.rows[0]) : null;
  }

  async pairingsForDid(did: string): Promise<StoredPairing[]> {
    const res = await this.db.query(`SELECT * FROM p2p_pairings WHERE did = $1 ORDER BY created_at DESC`, [did]);
    return res.rows.map(pairingFromRow);
  }

  async putEscrowSigning(s: EscrowSigning): Promise<void> {
    await this.db.query(
      `INSERT INTO p2p_escrow_signings
         (swap_id, refund_address, release_sig, refund_sig, release_signer_did, refund_signer_did,
          seller_did, release_txhash, refund_txhash, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (swap_id) DO UPDATE SET
         refund_address     = EXCLUDED.refund_address,
         release_sig        = EXCLUDED.release_sig,
         refund_sig         = EXCLUDED.refund_sig,
         release_signer_did = EXCLUDED.release_signer_did,
         refund_signer_did  = EXCLUDED.refund_signer_did,
         seller_did         = EXCLUDED.seller_did,
         release_txhash     = EXCLUDED.release_txhash,
         refund_txhash      = EXCLUDED.refund_txhash,
         updated_at         = EXCLUDED.updated_at`,
      [
        s.swapId,
        s.refundAddress,
        s.releaseSig,
        s.refundSig,
        s.releaseSignerDid,
        s.refundSignerDid,
        s.sellerDid,
        s.releaseTxHash ?? null,
        s.refundTxHash ?? null,
        new Date(s.createdAt),
        new Date(s.updatedAt),
      ],
    );
  }

  async getEscrowSigning(swapId: string): Promise<EscrowSigning | null> {
    const res = await this.db.query(`SELECT * FROM p2p_escrow_signings WHERE swap_id = $1`, [swapId]);
    return res.rows[0] ? escrowSigningFromRow(res.rows[0]) : null;
  }
}

function escrowSigningFromRow(row: any): EscrowSigning {
  return {
    swapId: row.swap_id,
    refundAddress: row.refund_address ?? "",
    releaseSig: row.release_sig ?? "",
    refundSig: row.refund_sig ?? "",
    releaseSignerDid: row.release_signer_did ?? "",
    refundSignerDid: row.refund_signer_did ?? "",
    sellerDid: row.seller_did ?? "",
    releaseTxHash: row.release_txhash ?? null,
    refundTxHash: row.refund_txhash ?? null,
    createdAt: new Date(row.created_at).getTime(),
    updatedAt: new Date(row.updated_at).getTime(),
  };
}

function profileFromRow(row: any): PaymentProfile {
  return {
    sellerDid: row.seller_did,
    method: row.method,
    accountName: row.account_name,
    account: row.account,
    ...(row.bank_name ? { bankName: row.bank_name } : {}),
    ...(row.qr ? { qr: row.qr } : {}),
    updatedAt: new Date(row.updated_at).getTime(),
  };
}

function rowEvent(row: { payload: unknown }): P2pSwapEvent {
  const payload = row.payload;
  return typeof payload === "string" ? (JSON.parse(payload) as P2pSwapEvent) : (payload as P2pSwapEvent);
}

/** The event plus the store-only release address, when the payload lacks it. */
function rowEventWithReceive(row: { payload: unknown; meta_receive?: unknown }): P2pSwapEvent {
  const event = rowEvent(row);
  const address = typeof row.meta_receive === "string" ? row.meta_receive : "";
  return !event.receiveAddress && address ? { ...event, receiveAddress: address } : event;
}
