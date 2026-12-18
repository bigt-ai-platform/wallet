import { describe, expect, it } from 'vitest';
import type { AssetConfig } from '../src/config.js';
import { EvmChainClient, TRANSFER_TOPIC, padAddress } from '../src/chain.evm.js';
import { ScanBudgetExceededError } from '../src/watcher.js';

const USER = '0x2222222222222222222222222222222222222222';
const CUSTODY = '0x1111111111111111111111111111111111111111';
const EXCHANGE = '0x3333333333333333333333333333333333333333';
const SELF = '0x4444444444444444444444444444444444444444';

const asset: AssetConfig = {
  assetId: 'usdt',
  symbol: 'USDT',
  depositKind: 'evm',
  depositAddressMode: 'per-user',
  contract: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
  custodyAddress: CUSTODY,
  externalDecimals: 6,
  l1Decimals: 6,
  maxSupplyRaw: 10n ** 18n,
  maxMintRaw: 10n ** 12n,
  enabled: true,
};

function log(to: string, from: string, value: bigint, hash: string, logIndex = 0) {
  return {
    address: asset.contract!,
    topics: [TRANSFER_TOPIC, padAddress(from), padAddress(to)],
    data: `0x${value.toString(16).padStart(64, '0')}`,
    blockNumber: '0x10',
    transactionHash: hash,
    logIndex: `0x${logIndex.toString(16)}`,
  };
}

function client(logs: unknown[], bodies: unknown[] = []) {
  return new EvmChainClient({
    rpcUrl: 'http://rpc.test',
    assets: [asset],
    depositAddresses: async () => [{ address: USER, account: 'l1-user' }],
    // shared-custody fallback: the sender is the account (an explicit mapping
    // in production; identity here would credit the exchange hot wallet).
    mapAccount: (from) => (from.toLowerCase() === SELF ? undefined : `sender:${from.toLowerCase()}`),
    fetchImpl: (async (_url: string, init: { body?: string }) => {
      bodies.push(JSON.parse(init.body ?? '{}'));
      return { ok: true, json: async () => ({ result: logs }) };
    }) as unknown as typeof fetch,
  });
}

describe('EVM bridge probes', () => {
  it('reads totalSupply and the immutable cap with the ERC-20 selectors', async () => {
    const bodies: Array<{ method: string; params: Array<{ data: string }> }> = [];
    const scan = new EvmChainClient({
      rpcUrl: 'http://rpc.test',
      assets: [asset],
      fetchImpl: (async (_url: string, init: { body?: string }) => {
        const body = JSON.parse(init.body ?? '{}') as { method: string; params: Array<{ data: string }> };
        bodies.push(body);
        const cap = body.params[0]!.data === '0x355274ea';
        return {
          ok: true,
          json: async () => ({ result: `0x${(cap ? 10n ** 18n : 5n).toString(16)}` }),
        };
      }) as unknown as typeof fetch,
    });
    expect(await scan.totalSupply(asset)).toBe(5n);
    expect(await scan.cap(asset)).toBe(10n ** 18n);
    expect(bodies.map((body) => body.params[0]!.data)).toEqual(['0x18160ddd', '0x355274ea']);
  });
});

describe('EVM deposit scanning with per-user addresses', () => {
  it('scans an explicit USDC rail on a bank asset and credits the same asset', async () => {
    const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const usd: AssetConfig = {
      assetId: 'usd',
      symbol: 'USD',
      depositKind: 'bank',
      depositSources: [
        { kind: 'bank' },
        { kind: 'evm', contract: USDC, depositAddressMode: 'per-user', label: 'USDC (Ethereum)' },
      ],
      externalDecimals: 6,
      l1Decimals: 6,
      maxSupplyRaw: 10n ** 18n,
      maxMintRaw: 10n ** 12n,
      enabled: true,
    };
    const bodies: Array<{ method: string; params: Array<{ address?: string }> }> = [];
    const scan = new EvmChainClient({
      rpcUrl: 'http://rpc.test',
      assets: [usd],
      depositAddresses: async () => [{ address: USER, account: 'l1-user' }],
      fetchImpl: (async (_url: string, init: { body?: string }) => {
        const body = JSON.parse(init.body ?? '{}') as { method: string; params: Array<{ address?: string }> };
        bodies.push(body);
        return {
          ok: true,
          json: async () => ({
            result: [{
              ...log(USER, EXCHANGE, 100_000_000n, '0xAAA'),
              address: USDC,
            }],
          }),
        };
      }) as unknown as typeof fetch,
    });
    const observations = await scan.deposits(16);
    expect(bodies[0]!.params[0]!.address).toBe(USDC);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      assetId: 'usd',
      account: 'l1-user',
      externalRaw: '100000000',
    });
    // A log from any other contract is never credited to the USD rail.
    const wrong = new EvmChainClient({
      rpcUrl: 'http://rpc.test',
      assets: [usd],
      depositAddresses: async () => [{ address: USER, account: 'l1-user' }],
      fetchImpl: (async () => ({
        ok: true,
        json: async () => ({ result: [log(USER, EXCHANGE, 1n, '0xBBB')] }),
      })) as unknown as typeof fetch,
    });
    expect(await wrong.deposits(16)).toEqual([]);
  });

  it('attributes a transfer by the allocated address, not the sender', async () => {
    const observations = await client([log(USER, EXCHANGE, 100_000_000n, '0xAAA')]).deposits(16);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      assetId: 'usdt',
      account: 'l1-user',
      externalRaw: '100000000',
      chain: 'ethereum',
      txHash: '0xAAA',
      logIndex: 0,
      blockNumber: 16,
    });
  });

  it('watches every allocated address plus the shared custody address', async () => {
    const bodies: unknown[] = [];
    const scan = client([], bodies);
    await scan.deposits(16);
    const call = bodies[0] as { method: string; params: Array<{ topics: unknown[] }> };
    expect(call.method).toBe('eth_getLogs');
    // Addresses are sorted so a batch index is a stable checkpoint key.
    expect(call.params[0]!.topics[2]).toEqual([padAddress(CUSTODY), padAddress(USER)]);
  });

  it('persists a replacement plan with the index it will actually resume from', async () => {
    // A previous-version checkpoint has a fingerprint but no serialized plan.
    // Its index belongs to a different watch plan, so the scan restarts at zero;
    // writing the stale index beside the new plan would let a crash right after
    // that write skip the unscanned batches on the next pass.
    const plans: Array<{ plan: string; fingerprint?: string; startBatch?: number }> = [];
    const scan = new EvmChainClient({
      rpcUrl: 'http://rpc.test',
      assets: [asset],
      addressBatch: 1,
      depositAddresses: async () => [{ address: USER, account: 'l1-user' }],
      fetchImpl: (async () => ({ ok: true, json: async () => ({ result: [] }) })) as unknown as typeof fetch,
    });
    await scan.deposits(16, 31, {
      startBatch: 1,
      planFingerprint: 'f'.repeat(64),
      onPlan: (plan, fingerprint, startBatch) => {
        plans.push({ plan, fingerprint, startBatch });
      },
    });
    expect(plans).toHaveLength(1);
    expect(plans[0]!.startBatch).toBe(0);
    expect(plans[0]!.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(plans[0]!.plan).units.length).toBeGreaterThan(0);
  });

  it('falls back to the shared custody address and its sender mapping', async () => {
    const observations = await client([
      log(CUSTODY, EXCHANGE, 5n, '0xBBB', 1),
      // an unknown sender is skipped rather than credited to a stranger
      log(CUSTODY, SELF, 7n, '0xCCC', 2),
    ]).deposits(16);

    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      account: `sender:${EXCHANGE.toLowerCase()}`,
      txHash: '0xBBB',
      logIndex: 1,
    });
  });

  it('credits nobody by default when only a shared address is watched', async () => {
    // No per-user allocation and no explicit Ethereum -> L1 mapping: an ERC-20
    // transfer has no memo, so the owner is unknown (the sender is an exchange
    // hot wallet). The deposit must be skipped, not minted to the 0x sender.
    const shared = new EvmChainClient({
      rpcUrl: 'http://rpc.test',
      assets: [{ ...asset, depositAddressMode: 'static' }],
      depositAddresses: async () => [],
      fetchImpl: (async () => ({
        ok: true,
        json: async () => ({ result: [log(CUSTODY, EXCHANGE, 5n, '0xDDD')] }),
      })) as unknown as typeof fetch,
    });
    expect(await shared.deposits(16)).toEqual([]);
  });

  it('re-verifies a deposit receipt, log index, amount, recipient and finality', async () => {
    const receipt = {
      status: '0x1',
      blockNumber: '0x10',
      logs: [log(USER, EXCHANGE, 100_000_000n, '0xAAA')],
    };
    const verify = new EvmChainClient({
      rpcUrl: 'http://rpc.test',
      assets: [asset],
      depositAddresses: async () => [{ address: USER, account: 'l1-user' }],
      fetchImpl: (async (_url: string, init: { body?: string }) => {
        const body = JSON.parse(init.body ?? '{}') as { method: string };
        if (body.method === 'eth_getTransactionReceipt') {
          return { ok: true, json: async () => ({ result: receipt }) };
        }
        if (body.method === 'eth_getBlockByNumber') {
          return { ok: true, json: async () => ({ result: { number: '0x64' } }) };
        }
        throw new Error(`unexpected RPC ${body.method}`);
      }) as unknown as typeof fetch,
    });

    const operation = {
      id: 'op',
      kind: 'deposit',
      assetId: 'usdt',
      account: 'l1-user',
      amountRaw: '100000000',
      l1AmountRaw: '100000000',
      status: 'pending',
      ref: { chain: 'ethereum', txHash: '0xAAA', logIndex: 0 },
      attempts: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    } as const;

    expect(await verify.verifyDeposit(operation, asset)).toBe(true);
    expect(await verify.verifyDeposit({ ...operation, amountRaw: '1' }, asset)).toBe(false);
    expect(await verify.verifyDeposit({ ...operation, account: 'someone-else' }, asset)).toBe(false);
  });

  it('refuses a null eth_getLogs result so the window is replayed', async () => {
    let calls = 0;
    const scan = new EvmChainClient({
      rpcUrl: 'http://rpc.test',
      assets: [asset],
      depositAddresses: async () => [{ address: USER, account: 'l1-user' }],
      fetchImpl: (async () => {
        calls += 1;
        // First attempt: a provider that wrongly answers result:null. If that
        // were treated as an empty batch, the caller would checkpoint it and
        // advance past the deposit the retry returns.
        return {
          ok: true,
          json: async () => ({ result: calls === 1 ? null : [log(USER, EXCHANGE, 5n, '0xEEE')] }),
        };
      }) as unknown as typeof fetch,
    });

    await expect(scan.deposits(16)).rejects.toThrow(/non-array/);
    const observations = await scan.deposits(16);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({ txHash: '0xEEE' });
  });

  it('verifies an external payout only on a finalized matching receipt', async () => {
    const payout = {
      id: 'op', kind: 'redeem', assetId: 'usdt', account: 'l1-user',
      amountRaw: '1000000', l1AmountRaw: '1000000', status: 'pending',
      destination: USER, payoutRef: `0x${'a1'.repeat(32)}`,
      attempts: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    } as const;
    const receipt = {
      status: '0x1',
      blockNumber: '0x10',
      logs: [log(USER, CUSTODY, 1_000_000n, payout.payoutRef)],
    };
    let current: typeof receipt | null = null;
    let head = '0x64';
    const verify = new EvmChainClient({
      rpcUrl: 'http://rpc.test',
      assets: [asset],
      fetchImpl: (async (_url: string, init: { body?: string }) => {
        const body = JSON.parse(init.body ?? '{}') as { method: string };
        if (body.method === 'eth_getTransactionReceipt') {
          return { ok: true, json: async () => ({ result: current }) };
        }
        if (body.method === 'eth_getBlockByNumber') {
          return { ok: true, json: async () => ({ result: { number: head } }) };
        }
        throw new Error(`unexpected RPC ${body.method}`);
      }) as unknown as typeof fetch,
    });

    expect(await verify.verifyPayout(payout, asset)).toBe('pending');
    current = receipt;
    head = '0x0f'; // receipt at the head (block 0x10) is not finalized yet
    expect(await verify.verifyPayout(payout, asset)).toBe('pending');
    head = '0x64';
    expect(await verify.verifyPayout(payout, asset)).toBe('confirmed');
    // A reverted receipt never retires supply.
    current = { ...receipt, status: '0x0' };
    expect(await verify.verifyPayout(payout, asset)).toBe('reverted');
    // A successful transaction for a different amount or destination is not the
    // payout the ledger believes it made.
    current = receipt;
    expect(await verify.verifyPayout({ ...payout, l1AmountRaw: '1' }, asset)).toBe('mismatch');
    expect(await verify.verifyPayout({ ...payout, destination: SELF }, asset)).toBe('mismatch');
  });

  it('aborts a stalled RPC response instead of holding the pass open', async () => {
    const { createServer } = await import('node:http');
    const { once } = await import('node:events');
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.write('{'); // headers sent, body never finishes
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing port');
      const client = new EvmChainClient({
        rpcUrl: `http://127.0.0.1:${address.port}/`,
        assets: [asset],
        timeoutMs: 50,
      });
      await expect(client.finalizedBlock('ethereum')).rejects.toThrow();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('bounds the finalized-head read by the scan deadline', async () => {
    const { createServer } = await import('node:http');
    const { once } = await import('node:events');
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.write('{'); // never finishes
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing port');
      const client = new EvmChainClient({
        rpcUrl: `http://127.0.0.1:${address.port}/`,
        assets: [asset],
        timeoutMs: 10_000,
      });
      const started = Date.now();
      await expect(client.finalizedBlock('ethereum', Date.now() + 30))
        .rejects.toBeInstanceOf(ScanBudgetExceededError);
      // The 30 ms budget, not the 10 s per-request timeout, ended the read.
      expect(Date.now() - started).toBeLessThan(500);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('skips an asset with no addresses at all', async () => {
    const bare = new EvmChainClient({
      rpcUrl: 'http://rpc.test',
      assets: [{ ...asset, custodyAddress: undefined }],
      depositAddresses: async () => [],
      fetchImpl: (async () => {
        throw new Error('must not call the RPC');
      }) as unknown as typeof fetch,
    });
    expect(await bare.deposits(0)).toEqual([]);
  });

  it('stops a multi-batch window at the scan deadline instead of overrunning it', async () => {
    // One window can issue many sequential eth_getLogs calls (per asset and per
    // address batch). Every call must respect the pass deadline: the remaining
    // budget becomes the request timeout, and no new batch starts after it.
    const addresses = Array.from({ length: 20 }, (_, i) => ({
      address: `0x${(i + 1).toString(16).padStart(40, '0')}`,
      account: `l1-${i}`,
    }));
    let calls = 0;
    const scan = new EvmChainClient({
      rpcUrl: 'http://rpc.test',
      assets: [asset],
      addressBatch: 1,
      timeoutMs: 10_000,
      depositAddresses: async () => addresses,
      fetchImpl: (async (_url: string, init: { signal?: AbortSignal }) => {
        calls += 1;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 20);
          init.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
        return { ok: true, json: async () => ({ result: [] }) };
      }) as unknown as typeof fetch,
    });

    const started = Date.now();
    await expect(scan.deposits(0, 1000, { deadline: Date.now() + 35 }))
      .rejects.toBeInstanceOf(ScanBudgetExceededError);
    const elapsed = Date.now() - started;
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(addresses.length);
    // A request started with 15 ms left aborts at 15 ms, not at its own 20 ms.
    expect(elapsed).toBeLessThan(500);
  });
});
