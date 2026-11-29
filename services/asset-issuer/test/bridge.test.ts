import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PQKey, TestParams, Utils } from 'bigt-ai-ts';
import { EvmChainClient, TRANSFER_TOPIC, ZERO_ADDRESS, padAddress } from '../src/chain.evm.js';
import type { AssetConfig } from '../src/config.js';
import type { Operation } from '../src/domain.js';
import { runOnce, type ExecutorOptions } from '../src/executor.js';
import { REDEEM_INTENT_DOMAIN, intentHash, type RedeemIntent } from '../src/intent.js';
import { BigtAiL1PayoutVerifier, liquidCustodyRaw } from '../src/l1.js';
import type { L1TokenOutput } from '../src/l1.js';
import { MemoryStore } from '../src/store.js';
import { buildServer } from '../src/server.js';
import { scanDeposits } from '../src/watcher.js';

// A real mainnet base58 address; the wallet validates the checksum before it
// will render a custody address as a payment target.
const CUSTODY = '1FB3WSwtExGLQUmNp4AQF66tAwAQp6igW3';
const EVM_TX = `0x${'ab'.repeat(32)}`;
const EVM_TOKEN = `0x${'11'.repeat(20)}`;
const DESTINATION = '0x2222222222222222222222222222222222222222';

function bridgeAsset(over: Partial<AssetConfig> = {}): AssetConfig {
  return {
    assetId: 'big',
    symbol: 'BIG',
    depositKind: 'evm',
    contract: EVM_TOKEN,
    depositAddressMode: 'per-user',
    l1TokenId: 'bc',
    redemptionAddress: CUSTODY,
    externalDecimals: 6,
    l1Decimals: 6,
    maxSupplyRaw: 10n ** 17n,
    maxMintRaw: 10n ** 12n,
    enabled: true,
    bridge: {
      l1CustodyAddress: CUSTODY,
      chainId: 1,
      minWrapRaw: 1_000_000n,
      maxWrapRaw: 10n ** 12n,
      minUnwrapRaw: 1_000_000n,
      maxUnwrapRaw: 10n ** 12n,
      l1FeeFloatRaw: 100_000_000n,
      paused: false,
    },
    ...over,
  };
}

const operation = (over: Partial<Operation> = {}): Operation => ({
  id: 'op1',
  kind: 'wrap',
  assetId: 'big',
  account: 'w1',
  amountRaw: '1000000',
  l1AmountRaw: '1000000',
  status: 'pending',
  ref: { chain: 'l1-order', txHash: 'ab'.repeat(32), logIndex: 1 },
  destination: DESTINATION,
  attempts: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

function executorOptions(store: MemoryStore, over: Partial<ExecutorOptions> = {}): ExecutorOptions {
  return {
    store,
    assets: [bridgeAsset()],
    l1: {
      issue: vi.fn(async () => ({ txHash: '0xissue' })),
      pay: vi.fn(async () => ({ txHash: 'l1paytx1' })),
    },
    treasury: {
      release: vi.fn(async () => ({ txHash: EVM_TX })),
      mintWrapped: vi.fn(async () => ({ txHash: EVM_TX })),
    },
    verifyDeposit: async () => true,
    verifyRedemption: async () => true,
    verifyPayout: async () => 'confirmed',
    verifyL1Payout: async () => true,
    bridgeEnabled: true,
    externalSupply: async () => 0n,
    now: () => new Date().toISOString(),
    ...over,
  };
}

describe('bridge config', () => {
  it('parses a 1:1 BIG bridge and rejects a mismatched scale', async () => {
    const { assetsFromEnv } = await import('../src/config.js');
    const row = {
      assetId: 'big', symbol: 'BIG', depositKind: 'evm', depositAddressMode: 'per-user',
      contract: EVM_TOKEN, l1TokenId: 'bc', redemptionAddress: CUSTODY,
      externalDecimals: 6, l1Decimals: 6,
      maxSupplyRaw: '100000000000000000', maxMintRaw: '1000000000000',
      bridge: {
        l1CustodyAddress: CUSTODY, chainId: 1,
        minWrapRaw: '1000000', maxWrapRaw: '1000000000000',
        minUnwrapRaw: '1000000', maxUnwrapRaw: '1000000000000',
        l1FeeFloatRaw: '100000000', paused: true,
      },
    };
    const [asset] = assetsFromEnv(JSON.stringify([row]));
    expect(asset?.bridge).toMatchObject({ paused: true, chainId: 1, maxWrapRaw: 10n ** 12n });

    expect(() => assetsFromEnv(JSON.stringify([{ ...row, externalDecimals: 18 }]))).toThrow(/6/);
    // A bridge must derive one address per account (no memo on an ERC-20) and
    // must not configure an omnibus: the per-user addresses hold unwrap custody.
    expect(() => assetsFromEnv(JSON.stringify([{ ...row, depositAddressMode: 'static' }])))
      .toThrow(/per-user/);
    expect(() => assetsFromEnv(JSON.stringify([{
      ...row, custodyAddress: '0x1111111111111111111111111111111111111111',
    }]))).toThrow(/custodyAddress/);
    expect(() => assetsFromEnv(JSON.stringify([{ ...row, redemptionAddress: 'OTHER' }])))
      .toThrow(/l1CustodyAddress/);
    expect(() => assetsFromEnv(JSON.stringify([{ ...row, l1TokenId: 'usdt' }]))).toThrow(/bc/);
    // A pause typo must fail startup, not silently unpause the safety switch.
    expect(() => assetsFromEnv(JSON.stringify([{
      ...row,
      bridge: { ...row.bridge, paused: 'true' },
    }]))).toThrow(/paused must be a boolean/);
    expect(() => assetsFromEnv(JSON.stringify([{ ...row, enabled: 'false' }])))
      .toThrow(/enabled must be a boolean/);
    expect(() => assetsFromEnv(JSON.stringify([{
      ...row,
      bridge: { ...row.bridge, chainId: undefined },
    }]))).toThrow(/chainId/);
    // A plausible-looking but checksum-invalid custody address is not a target.
    expect(() => assetsFromEnv(JSON.stringify([{
      ...row, redemptionAddress: 'CUSTODY', bridge: { ...row.bridge, l1CustodyAddress: 'CUSTODY' },
    }]))).toThrow(/checksum-valid/);
  });
});

describe('wrap execution', () => {
  let store: MemoryStore;

  beforeEach(async () => {
    store = new MemoryStore();
    await store.putReserve({ assetId: 'big', reserveRaw: 5_000_000n, supplyRaw: 0n, dustRaw: 0n });
  });

  it('mints exactly once and credits supply by the L1 amount', async () => {
    await store.saveOperation(operation());
    const options = executorOptions(store);
    const result = await runOnce(options);
    expect(result).toEqual({ completed: 1, failed: 0, skipped: 0 });
    expect(options.treasury.mintWrapped).toHaveBeenCalledWith(
      'big', DESTINATION, '1000000', { operationId: 'op1' },
    );
    // A wrap never reissues or pays the L1 token.
    expect(options.l1.issue).not.toHaveBeenCalled();
    expect(options.l1.pay).not.toHaveBeenCalled();
    const reserve = await store.getReserve('big');
    expect(reserve).toMatchObject({ reserveRaw: 5_000_000n, supplyRaw: 1_000_000n });
    // The user was paid on Ethereum, not with native BIG: no L1 holder credit.
    expect(await store.getHolderBalance('big', 'w1')).toBeUndefined();
  });

  it('records the mint hash before settlement and never mints twice on a retry', async () => {
    const options = executorOptions(store, {
      verifyPayout: async () => 'pending',
    });
    await store.saveOperation(operation());
    expect((await runOnce(options)).skipped).toBe(1);
    const afterSign = await store.getOperation('op1');
    expect(afterSign).toMatchObject({ status: 'pending', payoutRef: EVM_TX });
    expect(options.treasury.mintWrapped).toHaveBeenCalledTimes(1);

    // A later pass sees the recorded hash; it only re-checks the receipt.
    const retry = executorOptions(store);
    expect((await runOnce(retry)).completed).toBe(1);
    expect(retry.treasury.mintWrapped).not.toHaveBeenCalled();
  });

  it('leaves a paused wrap queued and fails an over-cap wrap before signing', async () => {
    const paused = bridgeAsset();
    paused.bridge = { ...paused.bridge!, paused: true };
    await store.saveOperation(operation());
    const pausedOptions = executorOptions(store, { assets: [paused] });
    expect((await runOnce(pausedOptions)).skipped).toBe(1);
    expect((await store.getOperation('op1'))?.status).toBe('pending');
    expect(pausedOptions.treasury.mintWrapped).not.toHaveBeenCalled();
    expect((await store.getReserve('big'))?.supplyRaw).toBe(0n);

    const capped = new MemoryStore();
    await capped.putReserve({ assetId: 'big', reserveRaw: 5_000_000n, supplyRaw: 0n, dustRaw: 0n });
    const smallCap = bridgeAsset({ maxMintRaw: 500_000n });
    await capped.saveOperation(operation({ id: 'op2' }));
    const options = executorOptions(capped, { assets: [smallCap] });
    expect((await runOnce(options)).failed).toBe(1);
    expect(options.treasury.mintWrapped).not.toHaveBeenCalled();

    // The contract cap is cumulative minted supply, not the ledger supply.
    const mintedStore = new MemoryStore();
    await mintedStore.putReserve({ assetId: 'big', reserveRaw: 5_000_000n, supplyRaw: 0n, dustRaw: 0n });
    await mintedStore.saveOperation(operation({ id: 'op3' }));
    const minted = executorOptions(mintedStore, {
      externalSupply: async () => bridgeAsset().maxSupplyRaw,
    });
    expect((await runOnce(minted)).failed).toBe(1);
    expect(minted.treasury.mintWrapped).not.toHaveBeenCalled();
  });

  it('lists a wrap in deposit history so the mint is visible to the user', async () => {
    await store.saveOperation(operation());
    expect(await store.listDeposits('w1', 'big', 50)).toEqual([
      expect.objectContaining({ id: 'op1', kind: 'wrap' }),
    ]);
  });

  it('does not claim wrap work when the bridge is disabled', async () => {
    await store.saveOperation(operation());
    const options = executorOptions(store, { bridgeEnabled: false });
    expect(await runOnce(options)).toEqual({ completed: 0, failed: 0, skipped: 0 });
    expect((await store.getOperation('op1'))?.status).toBe('pending');
  });

  it('refuses a wrap whose L1 funding did not verify', async () => {
    await store.saveOperation(operation());
    const options = executorOptions(store, { verifyRedemption: async () => false });
    expect((await runOnce(options)).failed).toBe(1);
    expect(options.treasury.mintWrapped).not.toHaveBeenCalled();
  });

  it('defers a funded wrap when the L1 node is unreachable', async () => {
    await store.saveOperation(operation());
    const options = executorOptions(store, {
      verifyRedemption: async () => { throw new Error('l1 down'); },
    });
    expect(await runOnce(options)).toEqual({ completed: 0, failed: 0, skipped: 1 });
    expect((await store.getOperation('op1'))?.status).toBe('pending');
    expect(options.treasury.mintWrapped).not.toHaveBeenCalled();
  });

  it('defers a funded wrap when the EVM RPC cannot read supply or the receipt', async () => {
    await store.saveOperation(operation());
    const rpcDown = executorOptions(store, {
      externalSupply: async () => { throw new Error('rpc down'); },
    });
    expect(await runOnce(rpcDown)).toEqual({ completed: 0, failed: 0, skipped: 1 });
    expect(rpcDown.treasury.mintWrapped).not.toHaveBeenCalled();
    expect((await store.getOperation('op1'))?.status).toBe('pending');

    // A mint hash is recorded before verification; an outage must not fail the
    // row (and must never sign a second mint).
    const minted = executorOptions(store, {
      verifyPayout: async () => { throw new Error('receipt rpc down'); },
    });
    expect(await runOnce(minted)).toEqual({ completed: 0, failed: 0, skipped: 1 });
    expect(minted.treasury.mintWrapped).toHaveBeenCalledTimes(1);
    expect((await store.getOperation('op1'))).toMatchObject({
      status: 'pending', payoutRef: EVM_TX,
    });
  });
});

describe('L1 unwrap payout verification', () => {
  const output = (over: Partial<L1TokenOutput> = {}): L1TokenOutput => ({
    blockHash: '',
    txHash: 'ab'.repeat(32),
    index: 0,
    valueRaw: 1_000_000n,
    tokenId: 'bc',
    address: 'w1',
    memo: '',
    confirmed: true,
    spent: false,
    spendPending: false,
    ...over,
  });

  it('requires the exact transaction, account, token and amount at confirmation', async () => {
    let rows: L1TokenOutput[] = [output()];
    const verifier = new BigtAiL1PayoutVerifier({
      tokenOutputs: async () => rows,
      outputsFor: async () => rows,
    }, [bridgeAsset()]);
    const op = operation({ kind: 'unwrap', payoutRef: 'ab'.repeat(32), destination: undefined });
    expect(await verifier.verify(op, bridgeAsset())).toBe(true);

    // The user may spend the payout before the worker re-checks: a confirmed
    // historical output still settles the unwrap.
    rows = [output({ spent: true })];
    expect(await verifier.verify(op, bridgeAsset())).toBe(true);

    // A different account, amount, token or an unconfirmed output never settles.
    for (const bad of [
      output({ address: 'w2' }),
      output({ valueRaw: 2_000_000n }),
      output({ tokenId: 'usdt' }),
      output({ confirmed: false }),
      output({ txHash: 'cd'.repeat(32) }),
    ]) {
      rows = [bad];
      expect(await verifier.verify(op, bridgeAsset())).toBe(false);
    }
  });

  it('counts only liquid custody: confirmed, unspent and not spend-pending', () => {
    // A spent/spend-pending output proves a past funding payment but is
    // already committed to an unwrap payout and cannot cover another one.
    expect(liquidCustodyRaw([
      output({ index: 0 }),
      output({ index: 1, spent: true }),
      output({ index: 2, spendPending: true }),
      output({ index: 3, confirmed: false }),
      output({ index: 4, address: 'w2' }),
    ], 'w1')).toBe(1_000_000n);
  });
});

describe('unwrap execution', () => {
  let store: MemoryStore;

  beforeEach(async () => {
    store = new MemoryStore();
    await store.putReserve({ assetId: 'big', reserveRaw: 5_000_000n, supplyRaw: 2_000_000n, dustRaw: 0n });
  });

  it('pays native BIG on L1 and retires reserve and supply only after confirmation', async () => {
    const options = executorOptions(store);
    await store.saveOperation(operation({
      kind: 'unwrap',
      ref: { chain: 'ethereum', txHash: '0xdead', logIndex: 0 },
      destination: undefined,
    }));
    expect(await runOnce(options)).toEqual({ completed: 1, failed: 0, skipped: 0 });
    expect(options.l1.pay).toHaveBeenCalledWith('big', 'w1', '1000000', { operationId: 'op1' });
    expect(options.treasury.mintWrapped).not.toHaveBeenCalled();
    const reserve = await store.getReserve('big');
    expect(reserve).toMatchObject({ reserveRaw: 4_000_000n, supplyRaw: 1_000_000n });
  });

  it('keeps the row queued when the L1 payout is not confirmed and does not pay twice', async () => {
    const options = executorOptions(store, { verifyL1Payout: async () => false });
    await store.saveOperation(operation({ kind: 'unwrap', destination: undefined }));
    expect((await runOnce(options)).skipped).toBe(1);
    const op = await store.getOperation('op1');
    expect(op).toMatchObject({ status: 'pending', payoutRef: 'l1paytx1' });
    expect(options.l1.pay).toHaveBeenCalledTimes(1);

    const retry = executorOptions(store);
    expect((await runOnce(retry)).completed).toBe(1);
    expect(retry.l1.pay).not.toHaveBeenCalled();
  });

  it('defers an unwrap whose L1 payout read fails, without paying twice', async () => {
    const verifyL1Payout = vi.fn(async () => { throw new Error('l1 read timeout'); });
    const options = executorOptions(store, { verifyL1Payout });
    await store.saveOperation(operation({ kind: 'unwrap', destination: undefined }));
    expect(await runOnce(options)).toEqual({ completed: 0, failed: 0, skipped: 1 });
    expect((await store.getOperation('op1'))).toMatchObject({
      status: 'pending', payoutRef: 'l1paytx1',
    });
    expect(options.l1.pay).toHaveBeenCalledTimes(1);

    // The retry re-reads the recorded hash instead of paying again.
    const retry = executorOptions(store);
    expect(await runOnce(retry)).toEqual({ completed: 1, failed: 0, skipped: 0 });
    expect(retry.l1.pay).not.toHaveBeenCalled();
  });

  it('defers an unwrap when the EVM deposit check is unreachable', async () => {
    const options = executorOptions(store, {
      verifyDeposit: async () => { throw new Error('rpc down'); },
    });
    await store.saveOperation(operation({
      kind: 'unwrap',
      ref: { chain: 'ethereum', txHash: '0xdead', logIndex: 0 },
      destination: undefined,
    }));
    expect(await runOnce(options)).toEqual({ completed: 0, failed: 0, skipped: 1 });
    expect((await store.getOperation('op1'))?.status).toBe('pending');
    expect(options.l1.pay).not.toHaveBeenCalled();
  });

  it('refuses a payout that would exceed the reserve before signing', async () => {
    const options = executorOptions(store);
    await store.saveOperation(operation({
      kind: 'unwrap',
      l1AmountRaw: '9000000',
      amountRaw: '9000000',
      destination: undefined,
    }));
    expect((await runOnce(options)).failed).toBe(1);
    expect(options.l1.pay).not.toHaveBeenCalled();
  });

  it('defers an unpaid unwrap while the scanner RPC is down', async () => {
    const verifyDeposit = vi.fn(async () => { throw new Error('rpc down'); });
    const options = executorOptions(store, { deferDeposits: true, verifyDeposit });
    await store.saveOperation(operation({
      kind: 'unwrap',
      ref: { chain: 'ethereum', txHash: '0xdead', logIndex: 0 },
      destination: undefined,
    }));
    // The claim filter excludes it entirely, so it is never handed to the
    // verifier that would fail for the outage.
    expect(await runOnce(options)).toEqual({ completed: 0, failed: 0, skipped: 0 });
    expect(verifyDeposit).not.toHaveBeenCalled();
    expect((await store.getOperation('op1'))?.status).toBe('pending');
  });

  it('leaves an out-of-range unwrap queued instead of failing custody', async () => {
    // A direct/manual ERC-20 transfer below the operator minimum: the tokens
    // are already in the per-user address and there is no automatic return, so
    // failing the row would hide work that still needs reconciliation.
    const options = executorOptions(store);
    await store.saveOperation(operation({
      kind: 'unwrap',
      amountRaw: '10',
      l1AmountRaw: '10',
      ref: { chain: 'ethereum', txHash: '0xdead', logIndex: 0 },
      destination: undefined,
    }));
    expect(await runOnce(options)).toEqual({ completed: 0, failed: 0, skipped: 1 });
    expect(options.l1.pay).not.toHaveBeenCalled();
    expect((await store.getOperation('op1'))?.status).toBe('pending');
  });

  it('leaves an unwrap queued while the bridge is paused', async () => {
    const paused = bridgeAsset();
    paused.bridge = { ...paused.bridge!, paused: true };
    const options = executorOptions(store, { assets: [paused] });
    await store.saveOperation(operation({
      kind: 'unwrap',
      ref: { chain: 'ethereum', txHash: '0xdead', logIndex: 0 },
      destination: undefined,
    }));
    expect((await runOnce(options)).skipped).toBe(1);
    expect(options.l1.pay).not.toHaveBeenCalled();
    expect((await store.getOperation('op1'))?.status).toBe('pending');
  });
});

describe('bridge watcher', () => {
  it('records an ERC-20 deposit as unwrap without crediting the reserve', async () => {
    const store = new MemoryStore();
    const result = await scanDeposits({
      store,
      client: {
        finalizedBlock: async () => 100,
        deposits: async () => [{
          assetId: 'big', account: 'w1', externalRaw: '1000000',
          chain: 'ethereum', txHash: '0xaa', logIndex: 0, blockNumber: 100,
        }],
        redemptions: async () => [],
      },
      assets: [bridgeAsset()],
      now: () => '2026-01-01T00:00:00.000Z',
      newId: () => 'op1',
      finalizedBlock: 100,
    });
    expect(result).toEqual({ recorded: 1, skipped: 0, deferred: 0 });
    const op = await store.findOperationByKey('ethereum:0xaa:0');
    expect(op?.kind).toBe('unwrap');
    expect(await store.getReserve('big')).toMatchObject({ reserveRaw: 0n, supplyRaw: 0n });
  });
});

describe('EVM bridge log handling', () => {
  function transferLog(from: string, to: string, value: bigint, txHash = EVM_TX) {
    return {
      address: EVM_TOKEN,
      topics: [TRANSFER_TOPIC, padAddress(from), padAddress(to)],
      data: `0x${value.toString(16)}`,
      blockNumber: '0x64',
      transactionHash: txHash,
      logIndex: '0x0',
    };
  }

  function client(receiptLogs: unknown[]) {
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { method: string };
      let result: unknown;
      if (body.method === 'eth_getLogs') result = receiptLogs;
      else if (body.method === 'eth_getTransactionReceipt') {
        result = { status: '0x1', blockNumber: '0x64', logs: receiptLogs };
      } else result = { number: '0x64' };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
    }) as unknown as typeof fetch;
    return new EvmChainClient({
      rpcUrl: 'http://rpc.test',
      assets: [bridgeAsset()],
      depositAddresses: async () => [{ address: DESTINATION, account: 'w1' }],
      fetchImpl,
      chain: 'ethereum',
    });
  }

  it('does not count an ERC-20 mint to a per-user address as an unwrap deposit', async () => {
    const logs = [transferLog(ZERO_ADDRESS, DESTINATION, 1_000_000n)];
    const evm = client(logs);
    const observations = await evm.deposits(100, 100, {});
    expect(observations).toEqual([]);
  });

  it('requires the wrap receipt to be a mint from the zero address', async () => {
    const wrapOp = operation({ payoutRef: EVM_TX });
    const nonMint = client([transferLog(DESTINATION, DESTINATION, 1_000_000n)]);
    expect(await nonMint.verifyPayout(wrapOp, bridgeAsset())).toBe('mismatch');
    const mint = client([transferLog(ZERO_ADDRESS, DESTINATION, 1_000_000n)]);
    expect(await mint.verifyPayout(wrapOp, bridgeAsset())).toBe('confirmed');
  });
});

describe('bridge HTTP surface', () => {
  let app: FastifyInstance | undefined;
  let store: MemoryStore;
  const pq = PQKey.fromMLDSA(new Uint8Array(32).fill(7));
  const account = pq.toAddressString(new TestParams());

  beforeEach(() => {
    store = new MemoryStore();
  });

  afterEach(async () => {
    if (app) await app.close();
    app = undefined;
  });

  function body(over: Partial<RedeemIntent> = {}) {
    const intent: RedeemIntent = {
      domain: REDEEM_INTENT_DOMAIN,
      network: 'Test',
      assetId: 'big',
      account,
      amountRaw: '1000000',
      destination: DESTINATION,
      l1TxHash: `0x${'ab'.repeat(32)}`,
      nonce: 'nonce-0001',
      expiry: Date.now() + 60_000,
      ...over,
    };
    return {
      account: intent.account,
      assetId: intent.assetId,
      amount: intent.amountRaw,
      destination: intent.destination,
      l1TxHash: intent.l1TxHash,
      nonce: intent.nonce,
      expiry: intent.expiry,
      keyType: 'PQ',
      publicKey: pq.getPublicKeyAsHex(),
      signature: Utils.HEX.encode(pq.sign(intentHash(intent)).serialize()),
    };
  }

  function serve(over: Partial<Parameters<typeof buildServer>[0]> = {}) {
    app = buildServer({
      store,
      assets: [bridgeAsset()],
      verifyRedemption: async () => ({ status: 'ok', txHash: 'ab'.repeat(32), logIndex: 1 }),
      bridgeReady: true,
      bridgeProbe: {
        totalSupply: async () => 0n,
        custodyBalance: async () => 0n,
        erc20Custody: async () => 0n,
      },
      network: 'Test',
      now: () => '2026-01-01T00:00:00.000Z',
      newId: () => 'op1',
      ...over,
    });
    return app;
  }

  it('publishes the bridge block and custody address only when ready', async () => {
    const ready = serve();
    const res = await ready.inject({ method: 'GET', url: '/assets' });
    const item = (res.json() as { items: Array<Record<string, unknown>> }).items[0]!;
    expect(item.redemptionAddress).toBe(CUSTODY);
    expect(item.bridge).toMatchObject({
      evmToken: EVM_TOKEN, l1CustodyAddress: CUSTODY, ready: true, paused: false,
    });

    await ready.close();
    app = undefined;
    const off = serve({ bridgeReady: false });
    const offRes = await off.inject({ method: 'GET', url: '/assets' });
    const offItem = (offRes.json() as { items: Array<Record<string, unknown>> }).items[0]!;
    expect(offItem.redemptionAddress).toBeUndefined();
    expect((offItem.bridge as { ready: boolean }).ready).toBe(false);
    // A withheld payment target: no custody address while a wrap cannot run.
    expect((offItem.bridge as { l1CustodyAddress?: string }).l1CustodyAddress).toBeUndefined();

    // Paused has the same rule even though the minter is wired: publishing the
    // address would invite an L1 transfer the intent endpoint refuses.
    await off.close();
    app = undefined;
    const pausedAsset = bridgeAsset();
    pausedAsset.bridge = { ...pausedAsset.bridge!, paused: true };
    const paused = serve({ assets: [pausedAsset] });
    const pausedRes = await paused.inject({ method: 'GET', url: '/assets' });
    const pausedItem = (pausedRes.json() as { items: Array<Record<string, unknown>> }).items[0]!;
    expect(pausedItem.redemptionAddress).toBeUndefined();
    expect((pausedItem.bridge as { l1CustodyAddress?: string }).l1CustodyAddress).toBeUndefined();
    expect((pausedItem.bridge as { paused: boolean }).paused).toBe(true);
  });

  it('accepts a signed wrap intent, credits the reserve and creates no holder debit', async () => {
    const server = serve();
    const res = await server.inject({ method: 'POST', url: '/redeem-intents', payload: body() });
    expect(res.statusCode).toBe(200);
    const op = await store.getOperation('op1');
    expect(op).toMatchObject({
      kind: 'wrap',
      destination: DESTINATION,
      ref: { chain: 'l1-order', txHash: 'ab'.repeat(32), logIndex: 1 },
    });
    expect(await store.getReserve('big')).toMatchObject({ reserveRaw: 1_000_000n, supplyRaw: 0n });
    expect(await store.getHolderBalance('big', account)).toBeUndefined();
  });

  it('refuses a paused bridge, an out-of-range amount and a disabled minter', async () => {
    const paused = bridgeAsset();
    paused.bridge = { ...paused.bridge!, paused: true };
    let server = serve({ assets: [paused] });
    expect((await server.inject({ method: 'POST', url: '/redeem-intents', payload: body() })).statusCode)
      .toBe(409);
    await server.close();
    app = undefined;

    server = serve();
    expect((await server.inject({
      method: 'POST', url: '/redeem-intents', payload: body({ amountRaw: '10' }),
    })).statusCode).toBe(400);
    await server.close();
    app = undefined;

    server = serve({ bridgeReady: false });
    expect((await server.inject({ method: 'POST', url: '/redeem-intents', payload: body() })).statusCode)
      .toBe(503);
  });

  it('refuses a PQ account for unwrap because the L1 payout is verified by pubkey hash', async () => {
    const server = serve();
    const res = await server.inject({
      method: 'GET',
      url: `/deposit-address?assetId=big&account=${encodeURIComponent(account)}`,
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: string }).error).toMatch(/legacy EC/);
  });

  it('rejects a second intent over the same L1 funding and reports bridge status', async () => {
    const server = serve({
      bridgeProbe: {
        // The L1 BIG is in custody; the ERC-20 mint has not run yet.
        totalSupply: async () => 0n,
        custodyBalance: async () => 200_000_000n,
        erc20Custody: async () => 0n,
      },
    });
    expect((await server.inject({ method: 'POST', url: '/redeem-intents', payload: body() })).statusCode)
      .toBe(200);
    expect((await server.inject({
      method: 'POST', url: '/redeem-intents',
      payload: body({ nonce: 'nonce-0002' }),
    })).statusCode).toBe(409);

    // Before settlement supply is still 0 and on-chain supply is 0: the
    // identity holds; reserve credit and custody are separate checks.
    const status = await server.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    expect(status.statusCode).toBe(200);
    const payload = status.json() as {
      reserveRaw: string; supplyRaw: string; onChainTotalSupply: string;
      invariant: { supplyMatches: boolean; supplyWithinFlight: boolean; custodyCovers: boolean; ok: boolean };
    };
    expect(payload.reserveRaw).toBe('1000000');
    expect(payload.onChainTotalSupply).toBe('0');
    expect(payload.invariant.supplyMatches).toBe(true);
    expect(payload.invariant.custodyCovers).toBe(true);
    expect(payload.invariant.ok).toBe(true);

    // After settlement supply matches the mint; an unwrap moves tokens into
    // custody without burning, so the identity is supply + ERC-20 custody.
    await store.putReserve({ assetId: 'big', reserveRaw: 1_000_000n, supplyRaw: 1_000_000n, dustRaw: 0n });
    const settled = serve({
      bridgeProbe: {
        totalSupply: async () => 1_000_000n,
        custodyBalance: async () => 200_000_000n,
        erc20Custody: async () => 0n,
      },
    });
    const settledStatus = await settled.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    expect((settledStatus.json() as { invariant: { ok: boolean } }).invariant.ok).toBe(true);
    await settled.close();
    app = undefined;

    // 400k inside the issuer's deposit addresses after an unwrap keeps
    // totalSupply at 1M while the ledger supply falls to 600k.
    await store.putReserve({ assetId: 'big', reserveRaw: 600_000n, supplyRaw: 600_000n, dustRaw: 0n });
    const custody = serve({
      bridgeProbe: {
        totalSupply: async () => 1_000_000n,
        custodyBalance: async () => 200_000_000n,
        erc20Custody: async () => 400_000n,
      },
    });
    const custodyStatus = await custody.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    expect((custodyStatus.json() as { invariant: { supplyMatches: boolean; ok: boolean } }).invariant)
      .toMatchObject({ supplyMatches: true, ok: true });
  });

  it('tolerates a mined wrap during its finality window', async () => {
    await store.putReserve({ assetId: 'big', reserveRaw: 2_000_000n, supplyRaw: 1_000_000n, dustRaw: 0n });
    await store.saveOperation(operation({
      id: 'inflight',
      payoutRef: EVM_TX,
      status: 'pending',
    }));
    const server = serve({
      bridgeProbe: {
        totalSupply: async () => 2_000_000n,
        custodyBalance: async () => 200_000_000n,
        erc20Custody: async () => 0n,
      },
    });
    const res = await server.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    const payload = res.json() as {
      pendingWrapRaw: string;
      invariant: { supplyMatches: boolean; supplyWithinFlight: boolean; ok: boolean };
    };
    expect(payload.pendingWrapRaw).toBe('1000000');
    expect(payload.invariant).toMatchObject({
      supplyMatches: false, supplyWithinFlight: true, ok: true,
    });
    const health = await server.inject({ method: 'GET', url: '/health' });
    expect((health.json() as { ok: boolean }).ok).toBe(true);
  });

  it('does not let a failed wrap mask an unexpected on-chain mint', async () => {
    // The mint landed (totalSupply 2M) but its receipt/verification failed, so
    // the ledger supply stayed at 1M. The failed row must not count as healthy
    // in-flight work, or the invariant would stay green over an over-mint.
    await store.putReserve({ assetId: 'big', reserveRaw: 2_000_000n, supplyRaw: 1_000_000n, dustRaw: 0n });
    await store.saveOperation(operation({
      id: 'failed-wrap',
      payoutRef: EVM_TX,
      status: 'failed',
      error: 'receipt did not match',
    }));
    expect(await store.sumPendingBridgeMints('big')).toBe(0n);
    const server = serve({
      bridgeProbe: {
        totalSupply: async () => 2_000_000n,
        custodyBalance: async () => 200_000_000n,
        erc20Custody: async () => 0n,
      },
    });
    const status = await server.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    const payload = status.json() as {
      pendingWrapRaw: string;
      invariant: { supplyMatches: boolean; supplyWithinFlight: boolean; ok: boolean };
    };
    expect(payload.pendingWrapRaw).toBe('0');
    expect(payload.invariant).toMatchObject({
      supplyMatches: false, supplyWithinFlight: false, ok: false,
    });
    const health = await server.inject({ method: 'GET', url: '/health' });
    expect((health.json() as { ok: boolean }).ok).toBe(false);
  });

  it('does not count a failed unwrap as in-flight custody work', async () => {
    // The ERC-20 is still in a per-user address (custody), but the failed row
    // is not pending settlement: it must not be summed as pending work.
    await store.putReserve({ assetId: 'big', reserveRaw: 1_000_000n, supplyRaw: 1_000_000n, dustRaw: 0n });
    await store.saveOperation(operation({
      id: 'failed-unwrap',
      kind: 'unwrap',
      amountRaw: '400000',
      l1AmountRaw: '400000',
      ref: { chain: 'ethereum', txHash: `0x${'cd'.repeat(32)}`, logIndex: 0 },
      status: 'failed',
      error: 'out of range',
    }));
    expect(await store.sumPendingBridgeUnwraps('big')).toBe(0n);
    expect(await store.sumBridgeUnwraps('big')).toBe(400_000n);
    const server = serve({
      bridgeProbe: {
        totalSupply: async () => 1_000_000n,
        custodyBalance: async () => 200_000_000n,
        erc20Custody: async () => 400_000n,
      },
    });
    const status = await server.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    const payload = status.json() as { pendingUnwrapRaw: string };
    expect(payload.pendingUnwrapRaw).toBe('0');
  });

  it('reports a bridge deficiency on /health', async () => {
    const server = serve({
      bridgeProbe: {
        totalSupply: async () => 1_000_000n,
        custodyBalance: async () => 0n,
      },
    });
    await store.putReserve({ assetId: 'big', reserveRaw: 1_000_000n, supplyRaw: 1_000_000n, dustRaw: 0n });
    const health = await server.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    const body = health.json() as { ok: boolean; bridgeBreaches?: unknown[] };
    expect(body.ok).toBe(false);
    expect(body.bridgeBreaches).toHaveLength(1);
  });

  it('treats an unreadable on-chain probe as unknown, never as agreement', async () => {
    const server = serve({
      bridgeProbe: {
        totalSupply: async () => { throw new Error('rpc down'); },
        custodyBalance: async () => { throw new Error('rpc down'); },
      },
    });
    const status = await server.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    const payload = status.json() as {
      probeError?: string;
      invariant: { ok: boolean; supplyMatches: boolean | null };
    };
    expect(payload.probeError).toMatch(/rpc down/);
    expect(payload.invariant).toMatchObject({ ok: false, supplyMatches: null });

    const health = await server.inject({ method: 'GET', url: '/health' });
    const body = health.json() as { ok: boolean; bridgeBreaches?: Array<{ reason: string }> };
    expect(body.ok).toBe(false);
    expect(body.bridgeBreaches?.[0]?.reason).toMatch(/probe failed/);
  });

  it('caches one on-chain probe per window and re-reads a suspected breach', async () => {
    let chainSupply = 0n;
    let probes = 0;
    const bridgeProbe = {
      totalSupply: async () => { probes += 1; return chainSupply; },
      custodyBalance: async () => 200_000_000n,
      erc20Custody: async () => 0n,
    };
    const server = serve({ bridgeProbe, bridgeProbeTtlMs: 60_000 });

    // `/bridge/status` and `/health` share the cache: an unbounded per-request
    // `erc20Custody` scan exhausted the RPC, which is why this is memoized.
    expect((await server.inject({ method: 'GET', url: '/bridge/status?assetId=big' })).statusCode).toBe(200);
    expect((await server.inject({ method: 'GET', url: '/bridge/status?assetId=big' })).statusCode).toBe(200);
    expect((await server.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect(probes).toBe(1);

    // A wrap settled after the cached read: the ledger supply rose but the
    // cached `totalSupply` is older. The suspected breach must trigger one
    // fresh read instead of flapping `/health` red for the rest of the window.
    await store.putReserve({ assetId: 'big', reserveRaw: 1_000_000n, supplyRaw: 1_000_000n, dustRaw: 0n });
    chainSupply = 1_000_000n;
    const refreshed = await server.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    expect((refreshed.json() as { invariant: { ok: boolean } }).invariant.ok).toBe(true);
    expect(probes).toBe(2);

    // The refreshed value is cached again; the same poll does not re-probe.
    const again = await server.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    expect((again.json() as { invariant: { ok: boolean } }).invariant.ok).toBe(true);
    expect(probes).toBe(2);
  });

  it('does not report an in-flight unwrap as an invariant breach', async () => {
    // The ERC-20 arrived in custody (custody +400k) but the L1 payout has not
    // settled yet, so totalSupply (1M) is 400k below supply + custody.
    await store.putReserve({ assetId: 'big', reserveRaw: 1_000_000n, supplyRaw: 1_000_000n, dustRaw: 0n });
    await store.saveOperation(operation({
      id: 'unwrap-inflight',
      kind: 'unwrap',
      amountRaw: '400000',
      l1AmountRaw: '400000',
      ref: { chain: 'ethereum', txHash: `0x${'cd'.repeat(32)}`, logIndex: 0 },
      status: 'pending',
    }));
    const server = serve({
      bridgeProbe: {
        totalSupply: async () => 1_000_000n,
        custodyBalance: async () => 200_000_000n,
        erc20Custody: async () => 400_000n,
      },
    });
    const status = await server.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    const payload = status.json() as {
      pendingUnwrapRaw: string;
      invariant: { supplyMatches: boolean; supplyWithinFlight: boolean; ok: boolean };
    };
    expect(payload.pendingUnwrapRaw).toBe('400000');
    expect(payload.invariant).toMatchObject({
      supplyMatches: false, supplyWithinFlight: true, ok: true,
    });
    const health = await server.inject({ method: 'GET', url: '/health' });
    expect((health.json() as { ok: boolean }).ok).toBe(true);
  });

  it('does not report a mined-but-unrecorded custody transfer as a breach', async () => {
    // The user's ERC-20 is already in a deposit address at `latest`, but the
    // scanner records an unwrap only once the transfer is finalized. For that
    // ~13-minute window there is no operation, so `pendingUnwrapRaw` is 0 and
    // `supply + custody` exceeds `totalSupply`; that is extra backing, not a
    // shortfall.
    await store.putReserve({ assetId: 'big', reserveRaw: 1_000_000n, supplyRaw: 1_000_000n, dustRaw: 0n });
    const server = serve({
      bridgeProbe: {
        totalSupply: async () => 1_000_000n,
        custodyBalance: async () => 200_000_000n,
        erc20Custody: async () => 400_000n,
      },
    });
    const status = await server.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    const payload = status.json() as {
      pendingUnwrapRaw: string;
      invariant: { supplyMatches: boolean; supplyWithinFlight: boolean; ok: boolean };
    };
    expect(payload.pendingUnwrapRaw).toBe('0');
    expect(payload.invariant).toMatchObject({
      supplyMatches: false, supplyWithinFlight: true, ok: true,
    });
    const health = await server.inject({ method: 'GET', url: '/health' });
    expect((health.json() as { ok: boolean }).ok).toBe(true);
  });

  it('does not report a broadcast-but-unsettled payout as undercollateralized', async () => {
    // The payout spends the custody UTXO immediately, while the ledger reserve
    // only falls at settlement. Exclude the paid amount from the cover
    // requirement or every normal unwrap flips /health red.
    await store.putReserve({ assetId: 'big', reserveRaw: 1_000_000n, supplyRaw: 1_000_000n, dustRaw: 0n });
    await store.saveOperation(operation({
      id: 'unwrap-paid',
      kind: 'unwrap',
      amountRaw: '400000',
      l1AmountRaw: '400000',
      payoutRef: 'l1paytx-paid',
      ref: { chain: 'ethereum', txHash: `0x${'ef'.repeat(32)}`, logIndex: 0 },
      status: 'pending',
    }));
    const server = serve({
      bridgeProbe: {
        totalSupply: async () => 1_000_000n,
        // reserve 1M - paid 400k + fee float 100M = 100.6M covered exactly.
        custodyBalance: async () => 100_600_000n,
        erc20Custody: async () => 400_000n,
      },
    });
    const status = await server.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    const payload = status.json() as {
      paidUnwrapRaw: string;
      requiredCustodyRaw: string;
      invariant: { custodyCovers: boolean; ok: boolean };
    };
    expect(payload.paidUnwrapRaw).toBe('400000');
    expect(payload.requiredCustodyRaw).toBe('600000');
    expect(payload.invariant).toMatchObject({ custodyCovers: true, ok: true });
    const health = await server.inject({ method: 'GET', url: '/health' });
    expect((health.json() as { ok: boolean }).ok).toBe(true);
  });

  it('reports bridge series on /metrics and marks an unreadable probe unknown', async () => {
    await store.putReserve({ assetId: 'big', reserveRaw: 1_000_000n, supplyRaw: 1_000_000n, dustRaw: 0n });
    await store.saveOperation(operation({
      id: 'failed-wrap',
      status: 'failed',
      error: 'reconcile',
    }));
    const server = serve({
      bridgeProbe: {
        totalSupply: async () => 1_000_000n,
        custodyBalance: async () => 200_000_000n,
        erc20Custody: async () => 0n,
      },
    });
    const body = (await server.inject({ method: 'GET', url: '/metrics' })).body;
    expect(body).toContain('asset_issuer_bridge_paused{asset="big"} 0');
    expect(body).toContain('asset_issuer_bridge_invariant_ok{asset="big"} 1');
    expect(body).toContain('asset_issuer_bridge_onchain_supply_raw{asset="big"} 1000000');
    expect(body).toContain('asset_issuer_bridge_failed_operations{asset="big",kind="wrap"} 1');

    await server.close();
    app = undefined;
    const down = serve({
      bridgeProbe: {
        totalSupply: async () => { throw new Error('rpc down'); },
        custodyBalance: async () => { throw new Error('rpc down'); },
      },
    });
    const downBody = (await down.inject({ method: 'GET', url: '/metrics' })).body;
    expect(downBody).toContain('asset_issuer_bridge_invariant_ok{asset="big"} -1');
    expect(downBody).toContain('asset_issuer_bridge_onchain_supply_raw{asset="big"} NaN');
  });

  it('bounds admission by the deployed contract cap, not only the configured cap', async () => {
    // `ASSETS_JSON.maxSupplyRaw` is higher than the immutable `cap()`. A wrap
    // admitted against the config would take the L1 BIG and then revert on
    // chain, so admission uses the smaller value and the status reports the
    // disagreement.
    const server = serve({
      assets: [bridgeAsset()],
      bridgeProbe: {
        totalSupply: async () => 0n,
        supplyCap: async () => 1_000_000n,
        custodyBalance: async () => 200_000_000n,
        erc20Custody: async () => 0n,
      },
      verifyRedemption: (() => {
        let n = 0;
        return async () => {
          n += 1;
          return { status: 'ok' as const, txHash: `${n.toString(16).padStart(2, '0')}${'ab'.repeat(31)}`, logIndex: n };
        };
      })(),
    });
    expect((await server.inject({ method: 'POST', url: '/redeem-intents', payload: body() })).statusCode)
      .toBe(200);
    const second = await server.inject({
      method: 'POST', url: '/redeem-intents',
      payload: body({ nonce: 'nonce-0002' }),
    });
    expect(second.statusCode).toBe(409);

    const status = await server.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    const payload = status.json() as {
      configuredSupplyCapRaw: string;
      contractCapRaw: string;
      effectiveSupplyCapRaw: string;
      admittedWrapRaw: string;
      wrapHeadroomRaw: string;
      invariant: { capConsistent: boolean; ok: boolean };
    };
    expect(payload.configuredSupplyCapRaw).toBe(bridgeAsset().maxSupplyRaw.toString());
    expect(payload.contractCapRaw).toBe('1000000');
    expect(payload.effectiveSupplyCapRaw).toBe('1000000');
    expect(payload.admittedWrapRaw).toBe('1000000');
    // The one admitted wrap consumes the whole contract cap; the wallet must
    // not offer another L1 payment.
    expect(payload.wrapHeadroomRaw).toBe('0');
    expect(payload.invariant.capConsistent).toBe(false);
    expect(payload.invariant.ok).toBe(false);
    const health = await server.inject({ method: 'GET', url: '/health' });
    const healthBody = health.json() as { ok: boolean; bridgeBreaches?: Array<{ reason: string }> };
    expect(healthBody.ok).toBe(false);
    expect(healthBody.bridgeBreaches?.some((entry) => /deployed ERC-20 cap/.test(entry.reason))).toBe(true);
  });

  it('does not count a mint to a per-user address as custody', async () => {
    // A wrap mint pays ledger supply (its destination may be the user's own
    // per-user address). Custody is the recorded unwrap total, so totalSupply
    // must equal supply at settlement; an extra mint is a breach, not custody.
    await store.putReserve({ assetId: 'big', reserveRaw: 1_000_000n, supplyRaw: 1_000_000n, dustRaw: 0n });
    const honest = serve({
      bridgeProbe: {
        totalSupply: async () => 1_000_000n,
        custodyBalance: async () => 200_000_000n,
        // A mint to a per-user address is not an unwrap, so recorded custody is 0.
        erc20Custody: async () => 0n,
      },
    });
    const honestStatus = await honest.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    expect((honestStatus.json() as { invariant: { supplyMatches: boolean; ok: boolean } }).invariant)
      .toMatchObject({ supplyMatches: true, ok: true });
    await honest.close();
    app = undefined;

    // The same balances after a compromised minter mints one extra unit to a
    // per-user address: `balanceOf` would call it custody and hide this.
    const overMint = serve({
      bridgeProbe: {
        totalSupply: async () => 2_000_000n,
        custodyBalance: async () => 200_000_000n,
        erc20Custody: async () => 0n,
      },
    });
    const mintedStatus = await overMint.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    expect((mintedStatus.json() as {
      invariant: { supplyMatches: boolean; supplyWithinFlight: boolean; ok: boolean };
    }).invariant).toMatchObject({ supplyMatches: false, supplyWithinFlight: false, ok: false });
    const health = await overMint.inject({ method: 'GET', url: '/health' });
    expect((health.json() as { ok: boolean }).ok).toBe(false);
  });

  it('admits only as many wraps as the cumulative contract cap allows', async () => {
    // The contract cap fits one 1M wrap. The first intent is admitted and its
    // L1 BIG is now in custody; the second must be refused at admission, never
    // accepted and then unable to mint.
    const server = serve({
      assets: [bridgeAsset({ maxSupplyRaw: 1_500_000n })],
      verifyRedemption: (() => {
        let n = 0;
        return async () => {
          n += 1;
          return { status: 'ok' as const, txHash: `${n.toString(16).padStart(2, '0')}${'ab'.repeat(31)}`, logIndex: n };
        };
      })(),
    });
    expect((await server.inject({ method: 'POST', url: '/redeem-intents', payload: body() })).statusCode)
      .toBe(200);
    const second = await server.inject({
      method: 'POST',
      url: '/redeem-intents',
      payload: body({ nonce: 'nonce-0002' }),
    });
    expect(second.statusCode).toBe(409);
    expect((second.json() as { error: string }).error).toMatch(/cumulative mint cap/);

    // The first wrap is still the only operation (the refused request wrote
    // nothing) and the reserve holds exactly its amount.
    expect((await store.listOperations(account, 10)).filter((op) => op.kind === 'wrap')).toHaveLength(1);
    expect((await store.getReserve('big'))?.reserveRaw).toBe(1_000_000n);
    expect(await store.sumAdmittedBridgeMints('big')).toBe(1_000_000n);
  });

  it('publishes the same wrap headroom that admission enforces after a failed mint', async () => {
    // A wrap whose mint landed but whose receipt verification failed is
    // `failed` with a recorded payout. The supply invariant must not treat it as
    // healthy in-flight work, but the retry still needs its capacity, so the
    // published headroom and the admission check must both count it.
    await store.saveOperation(operation({
      id: 'failed-wrap',
      status: 'failed',
      error: 'receipt did not match',
      payoutRef: EVM_TX,
    }));
    expect(await store.sumPendingBridgeMints('big')).toBe(0n);
    expect(await store.sumAdmittedBridgeMints('big')).toBe(0n);
    expect(await store.sumCapReservingBridgeMints('big')).toBe(1_000_000n);

    // on-chain 1M + reserved 1M already fills a 2M cap: the wallet is told there
    // is no headroom, and the route must refuse the same amount instead of
    // taking an irreversible L1 payment for an intent that returns 409.
    const full = serve({
      assets: [bridgeAsset({ maxSupplyRaw: 2_000_000n })],
      bridgeProbe: {
        totalSupply: async () => 1_000_000n,
        supplyCap: async () => 2_000_000n,
        custodyBalance: async () => 200_000_000n,
        erc20Custody: async () => 0n,
      },
      verifyRedemption: async () => ({
        status: 'ok' as const, txHash: `0x${'ef'.repeat(32)}`, logIndex: 2,
      }),
    });
    const fullStatus = await full.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    expect((fullStatus.json() as { wrapHeadroomRaw: string }).wrapHeadroomRaw).toBe('0');
    const refused = await full.inject({
      method: 'POST', url: '/redeem-intents', payload: body({ nonce: 'nonce-cap-01' }),
    });
    expect(refused.statusCode).toBe(409);
    expect((refused.json() as { error: string }).error).toMatch(/cumulative mint cap/);
    await full.close();
    app = undefined;

    // With 1M of headroom the same request is admitted: the published number is
    // exactly what admission accepts, not a larger promise that reverts later.
    const roomy = serve({
      assets: [bridgeAsset({ maxSupplyRaw: 3_000_000n })],
      bridgeProbe: {
        totalSupply: async () => 1_000_000n,
        supplyCap: async () => 3_000_000n,
        custodyBalance: async () => 200_000_000n,
        erc20Custody: async () => 0n,
      },
      verifyRedemption: async () => ({
        status: 'ok' as const, txHash: `0x${'cd'.repeat(32)}`, logIndex: 3,
      }),
    });
    const roomyStatus = await roomy.inject({ method: 'GET', url: '/bridge/status?assetId=big' });
    expect((roomyStatus.json() as { wrapHeadroomRaw: string }).wrapHeadroomRaw).toBe('1000000');
    expect((await roomy.inject({
      method: 'POST', url: '/redeem-intents', payload: body({ nonce: 'nonce-cap-02' }),
    })).statusCode).toBe(200);
    // The admitted wrap consumes that headroom, so a second one is refused.
    expect((await roomy.inject({
      method: 'POST', url: '/redeem-intents', payload: body({ nonce: 'nonce-cap-03' }),
    })).statusCode).toBe(409);
  });
});
