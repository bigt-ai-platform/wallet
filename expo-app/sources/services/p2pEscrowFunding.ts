/**
 * Persisted escrow-funding attempts for P2P swaps.
 *
 * A seller funds the escrow with an on-chain transfer and only then asks the
 * engine to lock it. The transfer can succeed while the confirmation poll, the
 * lock request or the app itself fails — and a retry must resume from the
 * broadcast hash instead of sending the tokens a second time. The record is
 * therefore keyed by wallet DID **and** swap id (a different wallet, or a
 * different swap, must never inherit it).
 */

import { device } from '@/storage';

const KEY = ['p2p', 'escrowFunding'];
const MAX_RECORDS = 50;

export interface EscrowFundingRecord {
  walletDid: string;
  swapId: string;
  /** Broadcast hash. Empty only on a legacy pre-broadcast record. */
  txHash: string;
  escrowAddress: string;
  tokenId: string;
  amountRaw: string;
  /** Signed principal transaction, persisted before it is broadcast. */
  rawTx?: string;
  /** Separate BIG fee transaction for a non-BIG transfer. */
  feeTxHash?: string;
  feeRawTx?: string;
  at: number;
}

export type EscrowHistoryLookup =
  | { state: 'found'; txHash: string }
  | { state: 'none' }
  | { state: 'unavailable'; error: string };

export type EscrowFundingAction =
  | { action: 'resume'; txHash: string }
  | { action: 'send' }
  | { action: 'refuse'; error: string };

function isRecord(value: unknown): value is EscrowFundingRecord {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<EscrowFundingRecord>;
  return typeof v.walletDid === 'string' && !!v.walletDid
    && typeof v.swapId === 'string' && !!v.swapId
    && typeof v.txHash === 'string'
    && typeof v.escrowAddress === 'string'
    && typeof v.tokenId === 'string'
    && typeof v.amountRaw === 'string' && /^\d+$/.test(v.amountRaw)
    && (v.rawTx === undefined || typeof v.rawTx === 'string')
    && (v.feeTxHash === undefined || typeof v.feeTxHash === 'string')
    && (v.feeRawTx === undefined || typeof v.feeRawTx === 'string');
}

function readAll(): EscrowFundingRecord[] {
  const raw = device.get(KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter(isRecord).map((row) => ({ ...row, at: typeof row.at === 'number' ? row.at : 0 }))
      : [];
  } catch {
    return [];
  }
}

function writeAll(records: EscrowFundingRecord[]): void {
  device.set(KEY, JSON.stringify(records.slice(-MAX_RECORDS)));
}

/** The saved attempt for this wallet + swap, if any. */
export function loadEscrowFunding(walletDid: string, swapId: string): EscrowFundingRecord | null {
  return readAll().find((row) => row.walletDid === walletDid && row.swapId === swapId) ?? null;
}

/** Insert or replace this wallet+swap's attempt. */
export function saveEscrowFunding(
  value: Omit<EscrowFundingRecord, 'at'>,
): EscrowFundingRecord {
  const record: EscrowFundingRecord = { ...value, at: Date.now() };
  const others = readAll().filter(
    (row) => !(row.walletDid === record.walletDid && row.swapId === record.swapId),
  );
  writeAll([...others, record]);
  return record;
}

/** Clear this wallet+swap's attempt (after the escrow is locked). */
export function clearEscrowFunding(walletDid: string, swapId: string): void {
  const remaining = readAll().filter(
    (row) => !(row.walletDid === walletDid && row.swapId === swapId),
  );
  if (remaining.length === 0) device.remove(KEY);
  else writeAll(remaining);
}

/**
 * Interpret an `getOutputsHistory` response. A failed/unreadable response is
 * explicitly **unavailable**, never an empty ("no prior funding") result: the
 * difference is what stops a retry from broadcasting a second payment.
 */
export function escrowHistoryLookup(
  response: { success?: boolean; data?: unknown; error?: string } | null,
  tokenId: string,
  minRaw: bigint,
): EscrowHistoryLookup {
  if (!response || response.success !== true || !Array.isArray(response.data)) {
    return { state: 'unavailable', error: response?.error || 'escrow history unavailable' };
  }
  for (const row of response.data as Array<Record<string, unknown>>) {
    if (!row || typeof row !== 'object') continue;
    // A PENDING output is evidence that a transfer was broadcast. Returning its
    // hash makes the caller resume/wait instead of broadcasting a second
    // payment; only a spent output is no longer funding evidence.
    if (row.spent === true) continue;
    const coin = row.value;
    const value = coin && typeof coin === 'object'
      ? (coin as Record<string, unknown>).value
      : coin;
    const token = row.tokenId
      ?? row.tokenid
      ?? (coin && typeof coin === 'object' ? (coin as Record<string, unknown>).tokenHex : undefined);
    if (String(token ?? '').toLowerCase() !== tokenId.toLowerCase()) continue;
    try {
      if (BigInt(String(value ?? '0')) >= minRaw) {
        const txHash = String(row.hashHex ?? row.txhash ?? '');
        if (txHash) return { state: 'found', txHash };
      }
    } catch {
      /* malformed row: keep looking */
    }
  }
  return { state: 'none' };
}

/**
 * Decide what a funding attempt may do. A saved hash always wins (resume it).
 * A saved record **without** a hash is ambiguous (it predates signing-before-
 * broadcast): only a matching history row may resume it; an empty or
 * unavailable history must never become a second broadcast. Only when no
 * attempt was ever recorded may a new send follow a successful history read.
 */
export function resolveEscrowFunding(
  saved: EscrowFundingRecord | null,
  lookup: EscrowHistoryLookup | null,
): EscrowFundingAction {
  if (saved?.txHash) return { action: 'resume', txHash: saved.txHash };
  if (saved) {
    if (lookup?.state === 'found') return { action: 'resume', txHash: lookup.txHash };
    if (lookup?.state === 'unavailable') return { action: 'refuse', error: lookup.error };
    return {
      action: 'refuse',
      error: 'an earlier funding attempt has no transaction hash; reconcile it before retrying',
    };
  }
  if (!lookup) return { action: 'send' };
  if (lookup.state === 'found') return { action: 'resume', txHash: lookup.txHash };
  if (lookup.state === 'unavailable') return { action: 'refuse', error: lookup.error };
  return { action: 'send' };
}
