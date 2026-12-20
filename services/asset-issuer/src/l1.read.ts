/**
 * Read-only L1 view of the redemption address.
 *
 * Redemption verification proves that a **confirmed output** of the exact
 * token/amount sits at the issuer's `redemptionAddress` with the funding memo.
 * That is a public-data question, so it must not require the signing key:
 * production keeps the mint/release key in an HSM/MPC (`L1_SIGNER=command`) and
 * the HTTP process has no `L1_ISSUER_KEY`. Deriving a wallet from a private key
 * therefore made a keyless deployment unable to verify, which used to be
 * discoverable only *after* the user had already sent the L1 return.
 *
 * The node exposes an address-indexed **history** call (`POST
 * /getOutputsHistory` with `{ toaddress, starttime, endtime }`). That is the
 * proof source, not `/getOutputs`: the custody account both receives wrap
 * funding and pays unwrap payouts, so a funding output can be spent by the time
 * the worker re-verifies it (and a user can spend an unwrap payout before the
 * next pass). History keeps the row with its `spent`/`spendPending` flags, so a
 * confirmed historical output still proves the transfer while the liquid
 * custody probe can exclude it. The response is parsed with the SDK's
 * `UTXO.fromJSONObject`, the same parser the key-based path used, so both paths
 * agree field for field.
 */

import bs58 from 'bs58';
import { l1Post } from './l1Http.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { UTXO } from 'bigt-ai-ts';
import type { L1TokenOutput } from './l1.js';

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

export interface OutputsSource {
  /**
   * Confirmed/unconfirmed **historical** outputs for the configured redemption
   * (bridge custody) addresses. Spent rows are included so a funding proof
   * survives a custody payout; callers that need liquid balance filter on
   * `confirmed && !spent && !spendPending`.
   */
  tokenOutputs(tokenId: string): Promise<L1TokenOutput[]>;
  /**
   * Historical outputs for an arbitrary address, used to verify an `unwrap`
   * payout to a user's L1 account. Reading is public data; no key is needed.
   * Implementations that cannot query an arbitrary address omit it.
   */
  outputsFor?(address: string, tokenId: string): Promise<L1TokenOutput[]>;
}

/** Address payload: 1 version byte + 20-byte hash160, then a 4-byte checksum. */
const ADDRESS_PAYLOAD = 21;
const ADDRESS_LENGTH = 25;

/**
 * Pubkey hash (hex) of a base58check L1 address. This is the key the node
 * indexes outputs under (`getOutputs`), so no private key is involved.
 */
export function pubKeyHashHexFromAddress(address: string): string {
  const value = (address ?? '').trim();
  if (!value) throw new Error('address is empty');
  let decoded: Uint8Array;
  try {
    decoded = bs58.decode(value);
  } catch {
    throw new Error('address is not valid base58');
  }
  if (decoded.length !== ADDRESS_LENGTH) {
    throw new Error(`address must decode to ${ADDRESS_LENGTH} bytes, got ${decoded.length}`);
  }
  const payload = decoded.subarray(0, ADDRESS_PAYLOAD);
  const checksum = decoded.subarray(ADDRESS_PAYLOAD);
  const expected = sha256(sha256(payload)).subarray(0, 4);
  if (!equalBytes(expected, checksum)) {
    throw new Error('address checksum does not verify');
  }
  let hex = '';
  for (const byte of decoded.subarray(1, ADDRESS_PAYLOAD)) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

export interface NodeOutputsOptions {
  /** Order-chain API base, e.g. https://ordereu1.bigt-ai.org */
  url: string;
  /** Addresses whose outputs are read (the assets' redemption addresses). */
  addresses: string[];
  /**
   * Allow an empty address list when this source is only used for arbitrary
   * `outputsFor(address, tokenId)` payout verification (direct BIG sales).
   * `tokenOutputs()` then returns no rows; a configured watch list still fails
   * closed on an empty array.
   */
  allowEmptyAddresses?: boolean;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * `WalletLike`-shaped source that only reads: it can verify a redemption but
 * cannot sign anything, so it is safe to run in the HTTP process.
 */
export class NodeOutputsSource implements OutputsSource {
  private readonly url: string;
  private readonly addresses: string[];
  private readonly post: typeof l1Post;
  private readonly timeoutMs: number;

  constructor(options: NodeOutputsOptions) {
    this.url = options.url.replace(/\/+$/, '');
    const addresses: string[] = [];
    for (const address of options.addresses) {
      const value = (address ?? '').trim();
      if (!value) continue;
      // Validate the base58check envelope even though the history query is by
      // address: a mistyped/poisoned value must fail startup, never silently
      // read another account's outputs.
      pubKeyHashHexFromAddress(value);
      if (!addresses.includes(value)) addresses.push(value);
    }
    if (addresses.length === 0 && !options.allowEmptyAddresses) {
      throw new Error('no redemption address to watch');
    }
    this.addresses = addresses;
    this.post = options.fetchImpl ? (url, init) => options.fetchImpl!(url, { ...init, method: 'POST', body: String(init.body) }) : l1Post;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async tokenOutputs(tokenId: string): Promise<L1TokenOutput[]> {
    const out: L1TokenOutput[] = [];
    for (const address of this.addresses) {
      out.push(...await this.readOutputs(address, tokenId));
    }
    return out;
  }

  async outputsFor(address: string, tokenId: string): Promise<L1TokenOutput[]> {
    const value = (address ?? '').trim();
    if (!value) return [];
    return this.readOutputs(value, tokenId);
  }

  /**
   * Read the address's output history. The endpoint takes the receiver in
   * `toaddress` (Java `DatabaseFullBlockStoreBase.getOutputsHistory`); the
   * sender slot stays empty so this includes every output ever paid to the
   * address, including ones already spent.
   */
  private async readOutputs(address: string, tokenId: string): Promise<L1TokenOutput[]> {
    const response = await this.post(`${this.url}/getOutputsHistory`, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        fromaddress: '',
        toaddress: address,
        starttime: null,
        endtime: null,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) throw new Error(`getOutputsHistory HTTP ${response.status}`);
    const body = (await response.json()) as { outputs?: unknown[] };
    const rows = Array.isArray(body.outputs) ? body.outputs : [];
    const out: L1TokenOutput[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const record = row as Record<string, unknown>;
      // The node's history serializer may spell a field the way the raw
      // `getBalances`/escrow paths do (`tokenid`, `txhash`) rather than the
      // SDK's `tokenId`/`hashHex`. Normalize before the SDK parser: otherwise
      // `UTXO.fromJSONObject` leaves the token id empty and every proof fails.
      const coin = record.value && typeof record.value === 'object'
        ? record.value as Record<string, unknown>
        : {};
      const utxo = UTXO.fromJSONObject({
        ...record,
        tokenId: String(record.tokenId ?? record.tokenid ?? coin.tokenHex ?? ''),
        hashHex: String(record.hashHex ?? record.txhash ?? ''),
        address: String(record.address ?? record.toaddress ?? ''),
        spent: record.spent === true,
        spendPending: record.spendPending === true || record.spendpending === true,
        confirmed: record.confirmed === true,
      });
      if (utxo.getTokenId() !== tokenId) continue;
      // Defend against a node that returns an output for another receiver
      // (history is indexed by the sender/receiver pair, not the script).
      if ((utxo.getAddress() ?? '') !== address) continue;
      out.push({
        // The output hash is the funding transaction's hash (the outpoint the
        // verifier stores); the block hash is not part of the comparison.
        blockHash: '',
        txHash: utxo.getTxHash().toString(),
        index: utxo.getIndex(),
        valueRaw: utxo.getValue().getValue(),
        tokenId,
        address,
        memo: utxo.getMemo() ?? '',
        // Fail closed on an output the node has not confirmed.
        confirmed: utxo.isConfirmed() === true,
        spent: utxo.isSpent() === true,
        spendPending: utxo.isSpendPending() === true,
      });
    }
    return out;
  }
}
