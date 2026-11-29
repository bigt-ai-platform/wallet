/**
 * Local (device-stored) withdrawal data: the saved-address book and the
 * withdrawal history. Pure list operations so they are unit-testable; the
 * storage wrapper lives in `services/withdrawLocal.ts`.
 */

export interface SavedAddress {
  /** Checksummed 0x address. */
  address: string;
  /** Optional user label ("Binance", "Alice"). */
  label?: string;
  addedAt: number;
}

export type WithdrawalStatus = 'pending' | 'success' | 'failed' | 'replaced' | 'dropped';

/** A transaction the history points at, enough to re-sign it at a higher fee. */
export interface WithdrawalRecord {
  hash: string;
  symbol: string;
  /** Display amount. */
  amount: string;
  /** Recipient shown to the user (checksummed). */
  to: string;
  network: string;
  at: number;
  status: WithdrawalStatus;
  /**
   * EVM chain id the transaction was sent on. Older records predate this
   * field and are treated as Ethereum mainnet, so a network switch can never
   * re-check them against the wrong chain.
   */
  chainId?: number;
  /**
   * Signing account (checksummed). Pending state belongs to this account only:
   * another wallet's transaction must not block this one, and Speed up / Cancel
   * may only re-sign a nonce this key actually sent. Legacy rows have no
   * `from`; they still load but are not replaceable.
   */
  from?: string;
  /** Pending-transaction fields for Speed up / Cancel (decimal strings). */
  nonce?: string;
  gasLimit?: string;
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
  /** Actual transaction target (token contract for ERC-20, else recipient). */
  txTo?: string;
  /** Native value sent (smallest units), decimal string. */
  value?: string;
  /** Calldata (ERC-20 transfer), hex. */
  data?: string;
  /** Original transaction this one replaces (speed up / cancel). */
  replaces?: string;
  /** Replacement broadcast for this same nonce (original and replacement both pending). */
  replacedBy?: string;
  /**
   * 'cancel' rows move no tokens; 'deposit' rows pay an issuer deposit address
   * (still an outgoing EVM transfer, so they share the pending/speed-up rules).
   */
  kind?: 'transfer' | 'cancel' | 'deposit';
  /**
   * The user dismissed a legacy pending row (no nonce/fee was recorded, so it
   * cannot be replaced). Dismissing stops it from blocking new sends but the row
   * stays pending: a receipt can still resolve it and announce the outcome.
   */
  dismissed?: boolean;
}

export const MAX_SAVED_ADDRESSES = 50;
export const MAX_WITHDRAWALS = 50;

/** Records written before `chainId` existed were Ethereum mainnet. */
export const DEFAULT_WITHDRAWAL_CHAIN_ID = 1;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Adds (or relabels) an address, newest first, deduplicated and capped. */
export function addSavedAddress(
  list: SavedAddress[],
  address: string,
  label?: string,
  now = Date.now()
): SavedAddress[] {
  const clean = label?.trim();
  const next: SavedAddress = {
    address,
    label: clean ? clean : undefined,
    addedAt: now,
  };
  return [next, ...list.filter((entry) => !same(entry.address, address))].slice(
    0,
    MAX_SAVED_ADDRESSES
  );
}

export function removeSavedAddress(list: SavedAddress[], address: string): SavedAddress[] {
  return list.filter((entry) => !same(entry.address, address));
}

export function hasSavedAddress(list: SavedAddress[], address: string): boolean {
  return list.some((entry) => same(entry.address, address));
}

/** Adds or replaces a withdrawal (by hash), newest first, capped. */
export function upsertWithdrawal(
  list: WithdrawalRecord[],
  record: WithdrawalRecord
): WithdrawalRecord[] {
  return [record, ...list.filter((entry) => entry.hash !== record.hash)].slice(
    0,
    MAX_WITHDRAWALS
  );
}

export function setWithdrawalStatus(
  list: WithdrawalRecord[],
  hash: string,
  status: WithdrawalStatus
): WithdrawalRecord[] {
  return list.map((entry) => (entry.hash === hash ? { ...entry, status } : entry));
}

/** Applies a partial update to one row (status, replacement reference, ...). */
export function updateWithdrawal(
  list: WithdrawalRecord[],
  hash: string,
  patch: Partial<WithdrawalRecord>
): WithdrawalRecord[] {
  return list.map((entry) => (entry.hash === hash ? { ...entry, ...patch, hash: entry.hash } : entry));
}

export function pendingWithdrawals(list: WithdrawalRecord[]): WithdrawalRecord[] {
  return list.filter((entry) => entry.status === 'pending');
}



/** The chain a record belongs to (legacy rows = mainnet). */
export function withdrawalChainId(record: WithdrawalRecord): number {
  return typeof record.chainId === 'number' && Number.isFinite(record.chainId)
    ? record.chainId
    : DEFAULT_WITHDRAWAL_CHAIN_ID;
}

/**
 * Pending rows for the selected chain and signing account — never another
 * network or wallet. Legacy rows without `from` still count (they predate the
 * field and were sent by this device) until they resolve or are dismissed.
 *
 * A dismissed legacy row is excluded: it cannot be replaced, so blocking every
 * later send on it stranded the wallet. It is still watched by
 * {@link unresolvedOnChain}.
 */
export function pendingOnChain(
  list: WithdrawalRecord[],
  chainId: number,
  account?: string
): WithdrawalRecord[] {
  return list.filter(
    (entry) =>
      entry.status === 'pending' &&
      !entry.dismissed &&
      withdrawalChainId(entry) === chainId &&
      (!account || !entry.from || same(entry.from, account))
  );
}

/**
 * Every unresolved row of this chain/account, including dismissed ones. The
 * activity watcher uses this so a dismissed transaction that later mines is
 * reconciled and announced instead of silently staying "pending".
 */
export function unresolvedOnChain(
  list: WithdrawalRecord[],
  chainId: number,
  account?: string
): WithdrawalRecord[] {
  return list.filter(
    (entry) =>
      entry.status === 'pending' &&
      withdrawalChainId(entry) === chainId &&
      (!account || !entry.from || same(entry.from, account))
  );
}

/**
 * i18n state suffix for a history row. A row replaced by a **cancel** moves no
 * tokens, so it reads "cancelled" rather than the generic "replaced"; anything
 * else keeps its stored status.
 */
export function withdrawalStateKey(
  record: Pick<WithdrawalRecord, 'status' | 'replacedBy' | 'dismissed'>,
  replacement?: Pick<WithdrawalRecord, 'kind'>
): string {
  if (record.status === 'pending' && record.dismissed) return 'dismissed';
  if (record.status === 'replaced' && replacement?.kind === 'cancel') return 'cancelled';
  return record.status;
}

/**
 * Clears settled rows for one account + chain. Pending rows are never removed
 * (the only record that blocks a second send), and rows of another account or
 * network are untouched.
 */
export function clearSettledWithdrawals(
  list: WithdrawalRecord[],
  chainId: number,
  account?: string
): WithdrawalRecord[] {
  return list.filter(
    (entry) =>
      entry.status === 'pending' ||
      withdrawalChainId(entry) !== chainId ||
      (account && entry.from && !same(entry.from, account))
  );
}

/**
 * True when this account/chain has at least one settled row the Clear action
 * would actually remove. The Clear button used to render for pending-only
 * history and then claim "History cleared" while keeping every row.
 */
export function hasSettledWithdrawals(
  list: readonly WithdrawalRecord[],
  chainId: number,
  account?: string
): boolean {
  return list.some(
    (entry) =>
      entry.status !== 'pending' &&
      withdrawalChainId(entry) === chainId &&
      (!account || !entry.from || same(entry.from, account))
  );
}

export type DepositPaymentOutcome = 'pending' | 'sent' | 'not-sent';

export interface DepositPaymentResolution {
  /** The row whose hash identifies the transaction that actually went out. */
  record: WithdrawalRecord;
  outcome: DepositPaymentOutcome;
}

const MAX_REPLACEMENT_DEPTH = 8;

/** Replacement of a row: the explicit link, else the same-nonce sibling that mined. */
function replacementFor(
  record: WithdrawalRecord,
  all: readonly WithdrawalRecord[]
): WithdrawalRecord | undefined {
  if (record.replacedBy) {
    const explicit = all.find((entry) => entry.hash === record.replacedBy);
    if (explicit) return explicit;
  }
  if (typeof record.nonce === 'string') {
    return all.find(
      (entry) =>
        entry.hash !== record.hash &&
        entry.nonce === record.nonce &&
        withdrawalChainId(entry) === withdrawalChainId(record) &&
        (!record.from || !entry.from || same(entry.from, record.from)) &&
        (entry.status === 'success' || entry.status === 'failed')
    );
  }
  return undefined;
}

/**
 * Whether a locally-sent deposit payment actually left the wallet.
 *
 * A Speed up replaces the original transaction at the same nonce and links the
 * new row through `replacedBy`. The original then resolves as `replaced`, so
 * reading only its own status said "failed" even though the replacement mined
 * and the tokens were sent — a user could pay the deposit twice. Follow the
 * replacement chain instead — including while both rows are still pending — so
 * one payment is one row: a successful transfer is `sent`, a cancel (or a
 * reverted/dropped transfer) moved nothing, and anything unresolved stays
 * pending so it is never reported as a loss.
 */
export function resolveDepositPayment(
  record: WithdrawalRecord,
  all: readonly WithdrawalRecord[]
): DepositPaymentResolution {
  let current = record;
  const visited = new Set<string>([record.hash]);
  for (let depth = 0; depth <= MAX_REPLACEMENT_DEPTH; depth++) {
    // Follow the replacement link even while the replacement is still pending.
    // A Speed up selects the new transaction immediately; waiting for the
    // original to be marked `replaced` listed the payment twice (same nonce,
    // two "Pending" rows).
    if (current.status === 'replaced' || current.status === 'pending') {
      const next = replacementFor(current, all);
      if (next && !visited.has(next.hash)) {
        visited.add(next.hash);
        current = next;
        continue;
      }
      // Missing evidence is not proof of failure: keep it pending.
      if (current.status === 'replaced') return { record: current, outcome: 'pending' };
    }
    if (current.kind === 'cancel') {
      return {
        record: current,
        outcome: current.status === 'pending' ? 'pending' : 'not-sent',
      };
    }
    if (current.status === 'success') return { record: current, outcome: 'sent' };
    if (current.status === 'failed' || current.status === 'dropped') {
      return { record: current, outcome: 'not-sent' };
    }
    return { record: current, outcome: 'pending' };
  }
  return { record: current, outcome: 'pending' };
}

/** True when this address has never been saved or used before. */
export function isFirstTimeRecipient(
  history: readonly WithdrawalRecord[],
  saved: readonly SavedAddress[],
  address: string
): boolean {
  if (hasSavedAddress([...saved], address)) return false;
  // A previously failed attempt still proves the user has seen the address.
  return !history.some((entry) => same(entry.to, address));
}

/**
 * A pending row can be replaced only when its nonce/fees were recorded **and**
 * it was signed by this account. Re-signing another key's nonce would broadcast
 * an unrelated transaction and mark the real one replaced.
 */
export function canReplace(record: WithdrawalRecord, account?: string): boolean {
  return (
    record.status === 'pending' &&
    !record.dismissed &&
    typeof record.from === 'string' &&
    (!account || same(record.from, account)) &&
    typeof record.nonce === 'string' &&
    typeof record.maxFeePerGas === 'string' &&
    typeof record.maxPriorityFeePerGas === 'string' &&
    typeof record.txTo === 'string'
  );
}

export interface PendingResolution {
  hash: string;
  status: WithdrawalStatus;
}

/**
 * Resolve pending rows by nonce, not just by receipt.
 *
 * A transaction can disappear without ever producing a receipt (the network
 * dropped it, or a sibling replacement at the same nonce was mined first). Once
 * the account's **mined** nonce is above a row's nonce, that row can never mine:
 *
 *  - if a sibling at the same nonce has a receipt, this row was replaced;
 *  - if every sibling was queried and none has a receipt, the nonce was
 *    consumed by something else (dropped / cancelled elsewhere) and the rows are
 *    dropped.
 *
 * `receipts` maps hash → status, or `null` for "queried, still pending".
 * A hash that is absent means the query failed, so that row (and its group) is
 * left pending for the next tick instead of being resolved from incomplete
 * evidence.
 */
export function planPendingResolutions(
  rows: readonly WithdrawalRecord[],
  minedNonce: bigint | null,
  receipts: ReadonlyMap<string, 'success' | 'failed' | null>
): PendingResolution[] {
  const out: PendingResolution[] = [];
  const groups = new Map<string, WithdrawalRecord[]>();
  // Nonces already consumed by a row whose receipt was read (it may not be in
  // the group below, because it was resolved instead of queued).
  const minedNonces = new Set<string>();

  for (const row of rows) {
    if (row.status !== 'pending') continue;
    const receipt = receipts.get(row.hash);
    if (receipt === 'success' || receipt === 'failed') {
      out.push({ hash: row.hash, status: receipt });
      if (typeof row.nonce === 'string') minedNonces.add(row.nonce);
      continue;
    }
    if (typeof row.nonce === 'string' && /^[0-9]+$/.test(row.nonce)) {
      const group = groups.get(row.nonce) ?? [];
      group.push(row);
      groups.set(row.nonce, group);
    }
  }

  for (const [nonceText, group] of groups) {
    const nonce = BigInt(nonceText);
    // A mined sibling consumes the nonce even if its own receipt read failed.
    const minedSibling = minedNonces.has(nonceText);

    if (minedSibling) {
      for (const row of group) {
        if (receipts.get(row.hash) === null) {
          out.push({ hash: row.hash, status: 'replaced' });
        }
      }
      continue;
    }

    if (minedNonce === null || minedNonce <= nonce) continue;
    // Do not call it dropped until every sibling was actually queried.
    if (group.some((row) => receipts.get(row.hash) === undefined)) continue;
    for (const row of group) {
      out.push({ hash: row.hash, status: 'dropped' });
    }
  }

  return out;
}

/** Defensive parse of persisted JSON; drops malformed rows. */
export function parseList<T>(
  raw: string | undefined,
  valid: (value: unknown) => value is T
): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(valid) : [];
  } catch {
    return [];
  }
}

export function isSavedAddress(value: unknown): value is SavedAddress {
  const v = value as SavedAddress;
  return !!v && typeof v.address === 'string' && typeof v.addedAt === 'number';
}

const optionalString = (value: unknown): boolean =>
  value === undefined || typeof value === 'string';

export function isWithdrawalRecord(value: unknown): value is WithdrawalRecord {
  const v = value as WithdrawalRecord;
  return (
    !!v &&
    typeof v.hash === 'string' &&
    typeof v.symbol === 'string' &&
    typeof v.amount === 'string' &&
    typeof v.at === 'number' &&
    (v.status === 'pending' || v.status === 'success' || v.status === 'failed' ||
      v.status === 'replaced' || v.status === 'dropped') &&
    (v.chainId === undefined ||
      (typeof v.chainId === 'number' && Number.isFinite(v.chainId))) &&
    optionalString(v.from) &&
    optionalString(v.nonce) &&
    optionalString(v.gasLimit) &&
    optionalString(v.maxFeePerGas) &&
    optionalString(v.maxPriorityFeePerGas) &&
    optionalString(v.txTo) &&
    optionalString(v.value) &&
    optionalString(v.data) &&
    optionalString(v.replaces) &&
    optionalString(v.replacedBy) &&
    (v.dismissed === undefined || typeof v.dismissed === 'boolean') &&
    (v.kind === undefined || v.kind === 'transfer' || v.kind === 'cancel' || v.kind === 'deposit')
  );
}
