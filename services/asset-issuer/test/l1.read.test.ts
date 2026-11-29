import { describe, expect, it, vi } from 'vitest';
import bs58 from 'bs58';
import { sha256 } from '@noble/hashes/sha2.js';
import { BigtAiRedemptionVerifier, redemptionMemo } from '../src/l1.js';
import { NodeOutputsSource, pubKeyHashHexFromAddress } from '../src/l1.read.js';
import type { AssetConfig } from '../src/config.js';
import type { Operation } from '../src/domain.js';

/** Build a valid base58check L1 address (version + hash160 + checksum). */
function addressFromHashHex(hashHex: string, version = 0x00): string {
  const payload = new Uint8Array(21);
  payload[0] = version;
  for (let i = 0; i < 20; i += 1) {
    payload[i + 1] = Number.parseInt(hashHex.slice(i * 2, i * 2 + 2), 16);
  }
  const checksum = sha256(sha256(payload)).subarray(0, 4);
  const combined = new Uint8Array(payload.length + 4);
  combined.set(payload, 0);
  combined.set(checksum, payload.length);
  return bs58.encode(combined);
}

const HASH = 'aabbccddeeff00112233445566778899aabbccdd';
/** A real 32-byte tx hash: the SDK decodes `hashHex` as base16. */
const TX = 'ab'.repeat(32);
const ADDRESS = addressFromHashHex(HASH);

const ASSET: AssetConfig = {
  assetId: 'usdt',
  symbol: 'USDT',
  depositKind: 'evm',
  l1TokenId: 'aa11',
  redemptionAddress: ADDRESS,
  externalDecimals: 6,
  l1Decimals: 6,
  maxSupplyRaw: 10n ** 18n,
  maxMintRaw: 10n ** 12n,
  enabled: true,
};

/** The node's output JSON, as the SDK's UTXO.fromJSONObject reads it. */
function outputRow(over: Record<string, unknown> = {}) {
  return {
    hashHex: TX,
    blockHashHex: 'cd'.repeat(32),
    index: 0,
    address: ADDRESS,
    tokenId: 'aa11',
    memo: redemptionMemo('usdt', '500', 'w1'),
    confirmed: true,
    spent: false,
    spendPending: false,
    value: { value: '500', tokenHex: 'aa11' },
    ...over,
  };
}

type HistoryBody = {
  fromaddress: string;
  toaddress: string;
  starttime: null;
  endtime: null;
};

function source(rows: unknown[], bodies: unknown[] = []) {
  return new NodeOutputsSource({
    url: 'http://l1.test/',
    addresses: [ADDRESS],
    fetchImpl: (async (url: string, init: { body?: string }) => {
      bodies.push({ url, body: JSON.parse(init.body ?? '[]') });
      return { ok: true, json: async () => ({ outputs: rows }) };
    }) as unknown as typeof fetch,
  });
}

describe('read-only redemption address', () => {
  it('recovers the pubkey hash the node indexes outputs under', () => {
    expect(pubKeyHashHexFromAddress(ADDRESS)).toBe(HASH);
  });

  it('refuses a malformed or poisoned address', () => {
    expect(() => pubKeyHashHexFromAddress('not-base58-!')).toThrow(/base58/);
    // Flip the checksum: a mistyped/poisoned address must not silently read
    // someone else's outputs.
    const bytes = bs58.decode(ADDRESS);
    bytes[bytes.length - 1] ^= 0xff;
    expect(() => pubKeyHashHexFromAddress(bs58.encode(bytes))).toThrow(/checksum/);
    expect(() => new NodeOutputsSource({ url: 'http://x', addresses: [] }))
      .toThrow(/no redemption address/);
  });

  it('reads a user address for an unwrap payout verification', async () => {
    const bodies: Array<{ url: string; body: HistoryBody }> = [];
    const userHash = '11223344556677889900aabbccddeeff00112233';
    const user = addressFromHashHex(userHash);
    const rows = await source([outputRow({ address: user })], bodies).outputsFor?.(user, 'aa11');
    expect(rows).toHaveLength(1);
    // Address-indexed history, not the pubkey-hash `/getOutputs` view.
    expect(bodies[0].body).toEqual({
      fromaddress: '', toaddress: user, starttime: null, endtime: null,
    });
  });

  it('reads the address-indexed history for the redemption address without a key', async () => {
    const bodies: Array<{ url: string; body: HistoryBody }> = [];
    const rows = await source([outputRow()], bodies).tokenOutputs('aa11');
    expect(bodies[0].url).toBe('http://l1.test/getOutputsHistory');
    expect(bodies[0].body).toEqual({
      fromaddress: '', toaddress: ADDRESS, starttime: null, endtime: null,
    });
    expect(rows).toEqual([{
      blockHash: '',
      txHash: TX,
      index: 0,
      valueRaw: 500n,
      tokenId: 'aa11',
      address: ADDRESS,
      memo: redemptionMemo('usdt', '500', 'w1'),
      confirmed: true,
      spent: false,
      spendPending: false,
    }]);
  });

  it('normalizes the node history field spellings before parsing', async () => {
    const { tokenId: _tokenId, hashHex: _hashHex, ...rest } = outputRow();
    const rows = await source([{ ...rest, tokenid: 'aa11', txhash: TX }]).tokenOutputs('aa11');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tokenId: 'aa11', txHash: TX, address: ADDRESS });
  });

  it('keeps a spent historical output so a proof survives a custody payout', async () => {
    const rows = await source([outputRow({ spent: true })])
      .tokenOutputs('aa11');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ confirmed: true, spent: true, spendPending: false });
  });

  it('drops other tokens/addresses and keeps an unconfirmed row', async () => {
    const rows = await source([
      outputRow({ tokenId: 'bb22', value: { value: '9', tokenHex: 'bb22' } }),
      outputRow({ address: 'someone-else' }),
      outputRow({ confirmed: false }),
    ]).tokenOutputs('aa11');
    expect(rows).toHaveLength(1);
    expect(rows[0].confirmed).toBe(false);
  });

  it('verifies a redemption end to end with no signing key present', async () => {
    const verifier = new BigtAiRedemptionVerifier(source([outputRow()]), [ASSET]);
    const operation: Operation = {
      id: 'op1',
      kind: 'redeem',
      assetId: 'usdt',
      account: 'w1',
      amountRaw: '500',
      l1AmountRaw: '500',
      status: 'pending',
      ref: { chain: 'l1-order', txHash: TX, logIndex: 0 },
      destination: '0x2222222222222222222222222222222222222222',
      attempts: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(await verifier.check(operation, ASSET)).toEqual({
      status: 'ok', txHash: TX, logIndex: 0,
    });
    expect(await verifier.verify(operation, ASSET)).toBe(true);
    // A tampered stored index still fails closed.
    expect(await verifier.verify(
      { ...operation, ref: { chain: 'l1-order', txHash: TX, logIndex: 7 } }, ASSET,
    )).toBe(false);
  });
});
