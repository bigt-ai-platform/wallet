import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; params: unknown[] }>,
  handlers: {} as Record<string, (params: unknown[]) => unknown>,
  tokens: [
    { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', symbol: 'USDT', decimals: 6 },
  ],
  indexUrl: 'https://index.example/api/v2',
  chain: {
    id: 'mainnet' as const,
    name: 'Ethereum',
    chainId: 1,
    nativeSymbol: 'ETH',
    explorer: 'https://etherscan.io',
    tokens: [],
  },
}));

vi.mock('../ethRpc', () => ({
  ethRpc: async (method: string, params: unknown[] = []) => {
    mocks.calls.push({ method, params });
    const handler = mocks.handlers[method];
    if (!handler) throw new Error(`unmocked ${method}`);
    return handler(params);
  },
  getEthChain: () => mocks.chain,
  getEthTokens: () => mocks.tokens,
  assertEthChain: async () => {},
  ethIndexUrl: () => mocks.indexUrl,
}));

import {
  getIncomingDeposits, getIncomingNativeTransfers, getIncomingTokenTransfers,
  loadBalances, prepareTokenTransfer, resetIncomingTransferCache, TransferWouldFailError,
} from '../eth';
import { FetchTimeoutError } from '@/lib/eth/http';

const TOKEN = mocks.tokens[0];
const ACCOUNT = '0x2c7536E3605D9C16a7a3D7b1898e529396a65c23';
const RECIPIENT = '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf';
const PRIV = '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const word = (value: bigint) => `0x${value.toString(16).padStart(64, '0')}`;

function log(
  address: string,
  amount: bigint,
  index: number,
  opts: { block?: number; from?: string } = {}
) {
  const from = opts.from ?? `0x${'11'.repeat(20)}`;
  return {
    address,
    topics: [TRANSFER_TOPIC, `0x${'0'.repeat(24)}${from.slice(2)}`, `0x${'0'.repeat(24)}${ACCOUNT.slice(2)}`],
    data: word(amount),
    blockNumber: `0x${(opts.block ?? 5).toString(16)}`,
    transactionHash: `0x${index.toString(16).padStart(64, '0')}`,
    logIndex: `0x${index.toString(16)}`,
  };
}

function responseJson(value: unknown) {
  return { ok: true, status: 200, json: async () => value } as unknown as Response;
}

beforeEach(() => {
  mocks.calls = [];
  mocks.handlers = {};
  mocks.indexUrl = 'https://index.example/api/v2';
  resetIncomingTransferCache();
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('transaction safety at estimate time', () => {
  const request = {
    privateKeyHex: PRIV,
    token: TOKEN,
    to: RECIPIENT,
    amount: 1_000_000n,
    chain: mocks.chain,
  };

  it('refuses a transfer the chain says would revert, before signing anything', async () => {
    mocks.handlers.eth_feeHistory = () => ({ baseFeePerGas: ['0x3b9aca00'], reward: [['0x1']] });
    mocks.handlers.eth_estimateGas = () => {
      throw { code: -32000, message: 'execution reverted: ERC20: transfer amount exceeds balance' };
    };
    await expect(prepareTokenTransfer(request)).rejects.toBeInstanceOf(TransferWouldFailError);
    expect(mocks.calls.some((c) => c.method === 'eth_sendRawTransaction')).toBe(false);
  });

  it('keeps the gas floor and marks it unconfirmed on a network error', async () => {
    mocks.handlers.eth_feeHistory = () => ({ baseFeePerGas: ['0x3b9aca00'], reward: [['0x1']] });
    mocks.handlers.eth_estimateGas = () => {
      throw new Error('Failed to fetch');
    };
    const prepared = await prepareTokenTransfer(request);
    expect(prepared.gasEstimated).toBe(false);
    expect(prepared.gasLimit).toBe(65000n);
    expect(prepared.maxFeeWei).toBeGreaterThan(0n);
  });

  it('uses a successful estimate with 1.2x headroom', async () => {
    mocks.handlers.eth_feeHistory = () => ({ baseFeePerGas: ['0x3b9aca00'], reward: [['0x1']] });
    mocks.handlers.eth_estimateGas = () => '0x5208';
    const prepared = await prepareTokenTransfer(request);
    expect(prepared.gasEstimated).toBe(true);
    expect(prepared.gasLimit).toBe(25200n);
  });
});

describe('balances distinguish unknown from zero', () => {
  it('returns null for a failed read and the real value otherwise', async () => {
    mocks.handlers.eth_getBalance = () => '0x0';
    mocks.handlers.eth_call = () => {
      throw new Error('rate limited');
    };
    const rows = await loadBalances(ACCOUNT, mocks.chain);
    const native = rows.find((r) => r.asset.key === 'native');
    const token = rows.find((r) => r.asset.key === TOKEN.address.toLowerCase());
    expect(native?.raw).toBe(0n); // a real zero is still known
    expect(token?.raw).toBeNull(); // a failed read is unknown, not 0
  });
});

describe('trusted deposit history', () => {
  it('shows a known token and drops an unknown contract that calls itself USDT', async () => {
    const spam = '0x1111111111111111111111111111111111111111';
    mocks.handlers.eth_blockNumber = () => '0x10';
    mocks.handlers.eth_getLogs = () => [log(TOKEN.address, 1_000_000n, 1), log(spam, 5_000_000n, 2)];
    const scan = await getIncomingTokenTransfers(ACCOUNT, mocks.chain);
    expect(scan.incomplete).toBe(false);
    expect(scan.rows).toHaveLength(1);
    expect(scan.rows[0].token.symbol).toBe('USDT');
    expect(scan.rows[0].amount).toBe(1_000_000n);
  });

  it('marks the scan incomplete when a chunk fails instead of hiding it', async () => {
    mocks.handlers.eth_blockNumber = () => '0x10';
    mocks.handlers.eth_getLogs = () => {
      throw new Error('range too large');
    };
    const scan = await getIncomingTokenTransfers(ACCOUNT, mocks.chain);
    expect(scan.rows).toEqual([]);
    expect(scan.incomplete).toBe(true);
  });

  it('reports a partial deposit list to the screen', async () => {
    mocks.handlers.eth_blockNumber = () => '0x10';
    mocks.handlers.eth_getLogs = () => {
      throw new Error('rate limited');
    };
    vi.stubGlobal('fetch', vi.fn(async () => responseJson({ items: [] })));
    const scan = await getIncomingDeposits(ACCOUNT, mocks.chain);
    expect(scan.incomplete).toBe(true);
  });

  it('reports the index failure reason while still returning token deposits', async () => {
    mocks.handlers.eth_blockNumber = () => '0x10';
    mocks.handlers.eth_getLogs = () => [log(TOKEN.address, 1_000_000n, 1)];
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 500,
      url: 'https://index.example/api/v2',
      json: async () => ({}),
      text: async () => '',
    })));
    const scan = await getIncomingDeposits(ACCOUNT, mocks.chain);
    // The card needs the actual reason (and can offer a Retry), not just a
    // generic "incomplete"; the token source still succeeds.
    expect(scan.incomplete).toBe(true);
    expect(scan.errors.native).toContain('Ethereum index HTTP 500');
    expect(scan.errors.tokens).toBeUndefined();
    expect(scan.rows).toHaveLength(1);
    expect(scan.rows[0].kind).toBe('token');
  });

  it('orders same-block transfers by log index, newest first', async () => {
    mocks.handlers.eth_blockNumber = () => '0x10';
    mocks.handlers.eth_getLogs = () => [
      log(TOKEN.address, 1n, 1, { block: 5 }),
      log(TOKEN.address, 2n, 3, { block: 5 }),
      log(TOKEN.address, 3n, 2, { block: 5 }),
      log(TOKEN.address, 4n, 9, { block: 4 }),
    ];
    const scan = await getIncomingDeposits(ACCOUNT, mocks.chain);
    expect(scan.rows.map((r) => r.logIndex)).toEqual([3, 2, 1, 9]);
    expect(scan.rows.map((r) => r.blockNumber)).toEqual([5, 5, 5, 4]);
  });

  it('does not list a token transfer from the account to itself as a deposit', async () => {
    mocks.handlers.eth_blockNumber = () => '0x10';
    mocks.handlers.eth_getLogs = () => [
      log(TOKEN.address, 1n, 1, { from: ACCOUNT }),
      log(TOKEN.address, 2n, 2),
    ];
    const scan = await getIncomingTokenTransfers(ACCOUNT, mocks.chain);
    expect(scan.rows.map((r) => r.amount)).toEqual([2n]);
  });

  it('scans only the new range after the first pass', async () => {
    let head = 0x100;
    let depositBlock = 0x80;
    mocks.handlers.eth_blockNumber = () => `0x${head.toString(16)}`;
    mocks.handlers.eth_getLogs = (params) => {
      const range = params[0] as { fromBlock: string; toBlock: string };
      const from = Number(BigInt(range.fromBlock));
      const to = Number(BigInt(range.toBlock));
      return depositBlock >= from && depositBlock <= to
        ? [log(TOKEN.address, 1_000_000n, depositBlock, { block: depositBlock })]
        : [];
    };

    const first = await getIncomingTokenTransfers(ACCOUNT, mocks.chain);
    expect(first.rows).toHaveLength(1);
    const callsAfterFirst = mocks.calls.filter((c) => c.method === 'eth_getLogs').length;
    expect(callsAfterFirst).toBeGreaterThan(0);

    // Same head: the cached list is reused without another log scan.
    const second = await getIncomingTokenTransfers(ACCOUNT, mocks.chain);
    expect(second.rows.map((r) => r.hash)).toEqual(first.rows.map((r) => r.hash));
    expect(mocks.calls.filter((c) => c.method === 'eth_getLogs')).toHaveLength(callsAfterFirst);

    // A new block only scans the tail, and the new deposit is still found.
    head = 0x101;
    depositBlock = 0x100;
    const third = await getIncomingTokenTransfers(ACCOUNT, mocks.chain);
    expect(third.rows).toHaveLength(2);
    expect(third.rows[0].blockNumber).toBe(0x100);
    const ranges = mocks.calls
      .filter((c) => c.method === 'eth_getLogs')
      .slice(callsAfterFirst)
      .map((c) => c.params[0] as { fromBlock: string });
    expect(Number(BigInt(ranges[0].fromBlock))).toBeGreaterThan(0x80);
  });
});

describe('native deposit index', () => {
  const BLOCK_HASH = `0x${'bb'.repeat(32)}`;
  const OTHER_HASH = `0x${'cc'.repeat(32)}`;
  const INDEX_BASE = 'https://index.example/api/v2';

  /** A block number encoded in the RPC quantity form the app sends. */
  const blockAt = (params: unknown[]) => {
    const tag = params[0];
    return typeof tag === 'string' && tag !== 'latest' ? Number(BigInt(tag)) : null;
  };

  /**
   * Blockscout v2 index mock. `/blocks` lists the index tip (newest first) and
   * `/blocks/{n}` serves a hash; the address endpoint returns one transfer.
   */
  function indexFetch(options: {
    indexHead: number;
    indexHash?: (height: number) => string;
    addressItems?: unknown[];
    urls?: string[];
  }) {
    return vi.fn(async (url: string) => {
      options.urls?.push(url);
      if (url === `${INDEX_BASE}/blocks`) {
        return responseJson({ items: [{ height: options.indexHead }, { height: options.indexHead - 1 }] });
      }
      const match = url.match(/\/blocks\/(\d+)$/);
      if (match) {
        const height = Number(match[1]);
        return responseJson({
          height,
          hash: options.indexHash ? options.indexHash(height) : BLOCK_HASH,
        });
      }
      return responseJson({ items: options.addressItems ?? [] });
    });
  }

  const transfer = () => ({
    hash: `0x${'aa'.repeat(32)}`,
    value: '500000000000000000',
    block_number: 10,
    status: 'ok',
    from: { hash: RECIPIENT },
    to: { hash: ACCOUNT },
  });

  it('probes a confirmed block both sides have, through the API-v2 base', async () => {
    // Our head is 16; comparing the index's own head (16) means probing block 4.
    mocks.handlers.eth_getBlockByNumber = (params) =>
      blockAt(params) === null
        ? { number: '0x10', hash: BLOCK_HASH }
        : { number: `0x${blockAt(params)!.toString(16)}`, hash: BLOCK_HASH };
    const urls: string[] = [];
    vi.stubGlobal('fetch', indexFetch({ indexHead: 16, addressItems: [transfer()], urls }));

    const rows = await getIncomingNativeTransfers(ACCOUNT, mocks.chain);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'native', blockNumber: 10 });
    // The configured base already ends in /api/v2; the check must not append
    // another /api/v2 (which 404s on every real Blockscout deployment).
    expect(urls).toContain(`${INDEX_BASE}/blocks`);
    expect(urls).toContain(`${INDEX_BASE}/blocks/4`);
    expect(urls).toContain(`${INDEX_BASE}/addresses/${ACCOUNT}/transactions?filter=to`);
    expect(urls.some((url) => url.includes('/api/v2/api/v2/'))).toBe(false);
  });

  it('does not list a native self-transfer as a deposit', async () => {
    mocks.handlers.eth_getBlockByNumber = () => ({ number: '0x10', hash: BLOCK_HASH });
    vi.stubGlobal('fetch', indexFetch({
      indexHead: 16,
      addressItems: [
        { ...transfer(), from: { hash: ACCOUNT } },
        transfer(),
      ],
    }));
    const rows = await getIncomingNativeTransfers(ACCOUNT, mocks.chain);
    expect(rows).toHaveLength(1);
    expect(rows[0].from).toBe(RECIPIENT);
  });

  it('accepts an index whose tip lags our RPC by a few blocks', async () => {
    // Index head 14, our head 16 → probe block 2, which both sides have.
    mocks.handlers.eth_getBlockByNumber = () => ({ number: '0x10', hash: BLOCK_HASH });
    vi.stubGlobal('fetch', indexFetch({ indexHead: 14, addressItems: [] }));
    await expect(getIncomingNativeTransfers(ACCOUNT, mocks.chain)).resolves.toEqual([]);
  });

  it('accepts an index whose tip is ahead of our RPC', async () => {
    // Our head 16 bounds the probe; an index at 30 still has block 4.
    mocks.handlers.eth_getBlockByNumber = () => ({ number: '0x10', hash: BLOCK_HASH });
    vi.stubGlobal('fetch', indexFetch({ indexHead: 30, addressItems: [] }));
    await expect(getIncomingNativeTransfers(ACCOUNT, mocks.chain)).resolves.toEqual([]);
  });

  it('refuses history from an index that serves another chain', async () => {
    mocks.handlers.eth_getBlockByNumber = () => ({ number: '0x10', hash: BLOCK_HASH });
    vi.stubGlobal('fetch', indexFetch({
      indexHead: 16,
      indexHash: () => OTHER_HASH,
      addressItems: [],
    }));
    await expect(getIncomingNativeTransfers(ACCOUNT, mocks.chain)).rejects.toThrow(
      /serves a different chain/
    );
  });

  it('refuses a much shorter index (mainnet RPC with a Sepolia index)', async () => {
    // The old head-vs-index probe asked a Sepolia index for a mainnet head,
    // always got 404 and accepted the history. Probing block 88 (100 - 12)
    // returns mainnet's hash on the RPC and Sepolia's on the index.
    mocks.handlers.eth_getBlockByNumber = (params) =>
      blockAt(params) === null
        ? { number: '0x1000', hash: BLOCK_HASH }
        : { number: `0x${blockAt(params)!.toString(16)}`, hash: BLOCK_HASH };
    vi.stubGlobal('fetch', indexFetch({
      indexHead: 100,
      indexHash: () => OTHER_HASH,
      addressItems: [transfer()],
    }));
    await expect(getIncomingNativeTransfers(ACCOUNT, mocks.chain)).rejects.toThrow(
      /serves a different chain/
    );
  });

  it('lets history through when the index cannot prove which chain it serves', async () => {
    mocks.handlers.eth_getBlockByNumber = () => ({ number: '0x10', hash: BLOCK_HASH });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      // An index without the listing endpoint cannot prove either way.
      if (url === `${INDEX_BASE}/blocks`) return { ok: false, status: 404 } as unknown as Response;
      return responseJson({ items: [] });
    }));
    await expect(getIncomingNativeTransfers(ACCOUNT, mocks.chain)).resolves.toEqual([]);
  });

  it('gives up on a blackholed index at the deadline', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    const pending = getIncomingNativeTransfers(ACCOUNT, mocks.chain);
    const settled = pending.then(
      () => 'resolved',
      (error) => error
    );
    // The RPC chain probe fails immediately (unknown), leaving the whole 15 s
    // budget for the address read; the read never exceeds 15 s.
    await vi.advanceTimersByTimeAsync(15000);
    const error = await settled;
    expect(error).toBeInstanceOf(FetchTimeoutError);
    expect((error as FetchTimeoutError).timeoutMs).toBeLessThanOrEqual(15000);
  });
});
