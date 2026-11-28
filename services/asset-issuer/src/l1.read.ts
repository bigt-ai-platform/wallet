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
 * The node exposes exactly the SDK's own call (`POST /getOutputs` with a JSON
 * array of pubkey hashes), and an address is the base58check encoding of its
 * pubkey hash, so the hash is recoverable from `redemptionAddress` alone. The
 * response is parsed with the SDK's `UTXO.fromJSONObject`, the same parser the
 * key-based path used, so both paths agree field for field.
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
  tokenOutputs(tokenId: string): Promise<L1TokenOutput[]>;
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
  private readonly hashes: string[];
  private readonly post: typeof l1Post;
  private readonly timeoutMs: number;

  constructor(options: NodeOutputsOptions) {
    this.url = options.url.replace(/\/+$/, '');
    const hashes: string[] = [];
    for (const address of options.addresses) {
      if (!address) continue;
      const hash = pubKeyHashHexFromAddress(address);
      if (!hashes.includes(hash)) hashes.push(hash);
    }
    if (hashes.length === 0) throw new Error('no redemption address to watch');
    this.hashes = hashes;
    this.post = options.fetchImpl ? (url, init) => options.fetchImpl!(url, { ...init, method: 'POST', body: String(init.body) }) : l1Post;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async tokenOutputs(tokenId: string): Promise<L1TokenOutput[]> {
    const response = await this.post(`${this.url}/getOutputs`, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(this.hashes),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) throw new Error(`getOutputs HTTP ${response.status}`);
    const body = (await response.json()) as { outputs?: unknown[] };
    const rows = Array.isArray(body.outputs) ? body.outputs : [];
    const out: L1TokenOutput[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const utxo = UTXO.fromJSONObject(row);
      if (utxo.getTokenId() !== tokenId) continue;
      out.push({
        // The output hash is the funding transaction's hash (the outpoint the
        // verifier stores); the block hash is not part of the comparison.
        blockHash: '',
        txHash: utxo.getTxHash().toString(),
        index: utxo.getIndex(),
        valueRaw: utxo.getValue().getValue(),
        tokenId,
        address: utxo.getAddress() ?? '',
        memo: utxo.getMemo() ?? '',
        // Fail closed on an output the node has not confirmed.
        confirmed: utxo.isConfirmed() === true,
      });
    }
    return out;
  }
}
