/**
 * Minimal Ethereum JSON-RPC mock for the wallet's Ethereum spec.
 *
 * Serves deterministic balances/fees/receipts on a loopback port so the
 * deposit/withdraw UI can be exercised end to end without a chain, a provider
 * or funds. The signed raw transaction is captured (`sent()`) so the spec can
 * assert a well-formed EIP-1559 payload was broadcast.
 *
 *   node e2e/eth-rpc-mock-cli.mjs 18546   # standalone
 */

import http from 'node:http';

const USDT_BALANCE = 2_500_000n; // 2.5 USDT (6 decimals)
const NATIVE_BALANCE = 10n ** 18n; // 1 ETH
const USDT_CONTRACT = '0xdac17f958d2ee523a2206206994597c13d831ec7';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const DEPOSIT_FROM = '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf';
/** Custom token used by the "add token" spec (not in the built-in list). */
const CUSTOM_TOKEN = '0x1111111111111111111111111111111111111111';
const CUSTOM_SYMBOL = 'TESTX';
/** Unknown contract that calls itself USDT (deposit-history spam). */
const SPAM_TOKEN = '0x3333333333333333333333333333333333333333';
/** Per-user deposit address returned by the bridge API. */
const DEPOSIT_TARGET = '0x2222222222222222222222222222222222222222';
/** Latest block, used to prove the address index serves the same chain. */
const BLOCK_HASH = `0x${'bb'.repeat(32)}`;
/** Sepolia serves a different chain, so the same hash must not prove it. */
const SEPOLIA_BLOCK_HASH = `0x${'dd'.repeat(32)}`;

function word(value) {
  return `0x${value.toString(16).padStart(64, '0')}`;
}

function abiString(text) {
  const hex = Buffer.from(text, 'utf8').toString('hex');
  return word(32n) + word(BigInt(hex.length / 2)).slice(2) + hex.padEnd(64, '0');
}

/** Minimal type-2 decoder so the spec can assert nonce/fees/target/value. */
function decodeType2(raw) {
  const bytes = Buffer.from(raw.replace(/^0x/, ''), 'hex');
  if (bytes[0] !== 0x02) throw new Error('not type-2');
  let offset = 1;
  const listPrefix = bytes[offset++];
  if (listPrefix < 0xc0) throw new Error('expected list');
  let length = listPrefix - 0xc0;
  if (length >= 56) {
    const lenOfLen = length - 55;
    length = 0;
    for (let i = 0; i < lenOfLen; i++) length = length * 256 + bytes[offset++];
  }
  const end = offset + length;
  const items = [];
  while (offset < end) {
    const prefix = bytes[offset];
    if (prefix < 0x80) {
      items.push(bytes.subarray(offset, offset + 1));
      offset += 1;
    } else if (prefix < 0xb8) {
      const len = prefix - 0x80;
      items.push(bytes.subarray(offset + 1, offset + 1 + len));
      offset += 1 + len;
    } else if (prefix < 0xc0) {
      const lenOfLen = prefix - 0xb7;
      let len = 0;
      for (let i = 0; i < lenOfLen; i++) len = len * 256 + bytes[offset + 1 + i];
      const start = offset + 1 + lenOfLen;
      items.push(bytes.subarray(start, start + len));
      offset = start + len;
    } else {
      const start = offset;
      let cursor = offset + 1;
      let len;
      if (prefix < 0xf8) len = prefix - 0xc0;
      else {
        const lenOfLen = prefix - 0xf7;
        len = 0;
        for (let i = 0; i < lenOfLen; i++) len = len * 256 + bytes[cursor++];
      }
      const stop = cursor + len;
      items.push(bytes.subarray(start, stop));
      offset = stop;
    }
  }
  const asBig = (field) => (field.length === 0 ? 0n : BigInt(`0x${Buffer.from(field).toString('hex')}`));
  return {
    chainId: asBig(items[0]),
    nonce: asBig(items[1]),
    maxPriorityFeePerGas: asBig(items[2]),
    maxFeePerGas: asBig(items[3]),
    gasLimit: asBig(items[4]),
    to: `0x${Buffer.from(items[5]).toString('hex')}`,
    value: asBig(items[6]),
    data: items[7].length ? `0x${Buffer.from(items[7]).toString('hex')}` : '0x',
  };
}

export function startEthRpcMock(port = 0) {
  /** @type {Array<{raw: string, decoded: ReturnType<typeof decodeType2>}>} */
  const sent = [];
  /** Last `/deposit-address` query, so the spec can assert which id was sent. */
  const depositQueries = { account: '', assetId: '' };
  /** Signed redemption intents posted by the wallet. */
  const redeemRequests = [];
  const receipts = new Map();
  /**
   * Test controls: simulate failures without another mock process.
   *  - estimateRevert: eth_estimateGas answers "execution reverted"
   *  - balanceError: eth_getBalance answers an RPC error
   *  - holdReceipts: broadcast txs stay pending (Speed up / Cancel tests)
   *  - receiptStatus: 'success' | 'failed'
   */
  const control = {
    estimateRevert: false,
    balanceError: false,
    holdReceipts: false,
    receiptStatus: 'success',
    /** Native balance served by eth_getBalance (gas preflight tests). */
    nativeBalance: NATIVE_BALANCE,
    /** Chain id served by eth_chainId (Sepolia network-switch test). */
    chainId: 1,
    /** Latest block served by eth_blockNumber / eth_getBlockByNumber. */
    headBlock: 0x1000,
    /** Fail the next N /deposit-address calls with 503 (transient retry). */
    depositAddressFailures: 0,
    /** HTTP status used for those failures (404 → a Settings-class error). */
    depositAddressStatus: 503,
    /** Fail the next N address-index calls with 500 (deposit-source isolation). */
    indexFailures: 0,
    /** Issuer-reported deposits returned by /deposits (mutable per test). */
    bridgeDeposits: [],
  };
  /** The index and the RPC must agree on the chain, so both serve its hash. */
  const blockHash = () => (control.chainId === 11155111 ? SEPOLIA_BLOCK_HASH : BLOCK_HASH);

  const server = http.createServer((req, res) => {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'content-type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    if (req.url === '/sent') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      // `decoded` holds BigInts; keep the HTTP view to the raw payloads.
      res.end(JSON.stringify(sent.map(({ raw }) => ({ raw }))));
      return;
    }
    // USDT deposit bridge API (services/ethBridge.ts contract).
    if (req.method === 'GET' && req.url.startsWith('/deposit-address')) {
      const query = new URL(req.url, 'http://127.0.0.1').searchParams;
      depositQueries.account = query.get('account') ?? '';
      depositQueries.assetId = query.get('assetId') ?? '';
      if (control.depositAddressFailures > 0) {
        control.depositAddressFailures -= 1;
        res.writeHead(control.depositAddressStatus, { ...cors, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'issuer temporarily unavailable' }));
        return;
      }
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ address: DEPOSIT_TARGET }));
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/deposits')) {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: control.bridgeDeposits }));
      return;
    }
    if (req.method === 'POST' && req.url === '/redeem-intents') {
      let payload = '';
      req.on('data', (chunk) => { payload += chunk; });
      req.on('end', () => {
        try {
          redeemRequests.push(JSON.parse(payload));
        } catch {
          /* recorded below as a malformed body */
        }
        res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'op-redeem', status: 'pending' }));
      });
      return;
    }
    // Address index chain check: the index base already ends in /api/v2. The
    // wallet lists the index's own tip and probes a confirmed block both sides
    // have; serving the same hash proves the index is on mainnet too.
    if (req.method === 'GET' && req.url === '/api/v2/blocks') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: [{ height: 4096, hash: blockHash() }] }));
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/api/v2/blocks/')) {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ height: 4096, hash: blockHash() }));
      return;
    }
    // Address index (Blockscout v2 shape): one incoming 0.5 ETH transfer.
    if (
      req.method === 'GET' &&
      (req.url.startsWith('/api/v2/addresses/') || req.url.startsWith('/addresses/'))
    ) {
      if (control.indexFailures > 0) {
        control.indexFailures -= 1;
        res.writeHead(500, { ...cors, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'index unavailable' }));
        return;
      }
      const items = [
        {
          hash: `0x${'aa'.repeat(32)}`,
          value: '500000000000000000',
          block_number: 4090,
          status: 'ok',
          from: { hash: DEPOSIT_FROM },
          to: { hash: '0x2c7536e3605d9c16a7a3d7b1898e529396a65c23' },
        },
      ];
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items, next_page_params: null }));
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let reply;
      try {
        const rpc = JSON.parse(body || '{}');
        const { method, params = [] } = rpc;
        let result;
        switch (method) {
          case 'eth_chainId':
            result = `0x${control.chainId.toString(16)}`;
            break;
          case 'eth_blockNumber':
            result = `0x${control.headBlock.toString(16)}`;
            break;
          case 'eth_getBlockByNumber':
            result = {
              number: `0x${control.headBlock.toString(16)}`,
              hash: blockHash(),
              parentHash: `0x${'cc'.repeat(32)}`,
              timestamp: '0x1',
            };
            break;
          case 'eth_getLogs': {
            const topics = params[0]?.topics || [];
            const from = Number(BigInt(params[0]?.fromBlock || '0x0'));
            const to = Number(BigInt(params[0]?.toBlock || '0x0'));
            const inRange = from <= 0xff0 && 0xff0 <= to;
            // One incoming 1 USDT transfer, only for a Transfer-to filter and
            // only for the chunk that contains its block (real nodes never
            // repeat the same log across ranges).
            result =
              inRange && topics[0] === TRANSFER_TOPIC && topics[2]
                ? [
                    {
                      address: USDT_CONTRACT,
                      topics: [
                        TRANSFER_TOPIC,
                        `0x${'0'.repeat(24)}${DEPOSIT_FROM.slice(2)}`,
                        topics[2],
                      ],
                      data: word(1_000_000n),
                      blockNumber: '0xff0',
                      transactionHash: `0x${'ef'.repeat(32)}`,
                      logIndex: '0x1',
                    },
                    // A scam contract that calls itself USDT. A naive scanner
                    // would render "+1000 USDT"; the wallet must drop it.
                    {
                      address: SPAM_TOKEN,
                      topics: [
                        TRANSFER_TOPIC,
                        `0x${'0'.repeat(24)}${DEPOSIT_FROM.slice(2)}`,
                        topics[2],
                      ],
                      data: word(1_000_000_000n),
                      blockNumber: '0xff0',
                      transactionHash: `0x${'ea'.repeat(32)}`,
                      logIndex: '0x2',
                    },
                  ]
                : [];
            break;
          }
          case 'eth_getBalance':
            if (control.balanceError) {
              reply = { jsonrpc: '2.0', id: rpc.id, error: { code: -32000, message: 'upstream unavailable' } };
              break;
            }
            result = `0x${control.nativeBalance.toString(16)}`;
            break;
          case 'eth_call': {
            const data = params[0]?.data || '0x';
            const to = String(params[0]?.to || '').toLowerCase();
            const custom = to === CUSTOM_TOKEN;
            const spam = to === SPAM_TOKEN;
            if (data.startsWith('0x70a08231')) {
              result = word(custom || spam ? 0n : USDT_BALANCE);
            } else if (data.startsWith('0x313ce567')) {
              result = word(custom ? 8n : 6n);
            } else if (data.startsWith('0x95d89b41')) {
              result = abiString(custom ? CUSTOM_SYMBOL : 'USDT');
            } else {
              result = word(0n);
            }
            break;
          }
          case 'eth_feeHistory':
            result = {
              oldestBlock: '0x1',
              baseFeePerGas: ['0x3b9aca00', '0x3b9aca00'],
              gasUsedRatio: [0.5],
              reward: [['0x3b9aca0']],
            };
            break;
          case 'eth_estimateGas':
            if (control.estimateRevert) {
              reply = {
                jsonrpc: '2.0',
                id: rpc.id,
                error: {
                  code: -32000,
                  message: 'execution reverted: ERC20: transfer amount exceeds balance',
                },
              };
              break;
            }
            result = params[0]?.data && params[0].data !== '0x' ? '0xfde8' : '0x5208';
            break;
          case 'eth_gasPrice':
            result = '0x6fc23ac00';
            break;
          case 'eth_getTransactionCount':
            result = '0x0';
            break;
          case 'eth_sendRawTransaction': {
            const raw = params[0];
            if (typeof raw !== 'string' || !raw.startsWith('0x02') || raw.length < 200) {
              reply = { jsonrpc: '2.0', id: rpc.id, error: { code: -32602, message: 'bad raw tx' } };
              break;
            }
            // Unique per broadcast: a real replacement tx has a new hash, and
            // the history must keep the replaced row next to the new one.
            const hash = `0x${(sent.length + 1).toString(16).padStart(64, '0')}`;
            sent.push({ raw, hash, decoded: decodeType2(raw) });
            if (!control.holdReceipts) receipts.set(hash, true);
            result = hash;
            break;
          }
          case 'eth_getTransactionReceipt': {
            const hash = params[0];
            result = receipts.has(hash)
              ? {
                  transactionHash: hash,
                  status: control.receiptStatus === 'failed' ? '0x0' : '0x1',
                  blockNumber: '0x10',
                  blockHash: `0x${'cd'.repeat(32)}`,
                }
              : null;
            break;
          }
          default:
            reply = {
              jsonrpc: '2.0',
              id: rpc.id,
              error: { code: -32601, message: `method not mocked: ${method}` },
            };
        }
        reply ??= { jsonrpc: '2.0', id: rpc.id, result };
      } catch (e) {
        reply = { jsonrpc: '2.0', id: 0, error: { code: -32700, message: String(e) } };
      }
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const actual = server.address().port;
      resolve({
        url: `http://127.0.0.1:${actual}`,
        sent,
        depositQueries,
        redeemRequests,
        control,
        /** Confirm every broadcast tx after the fact (holdReceipts tests). */
        confirmAll: () => {
          for (const tx of sent) receipts.set(tx.hash, true);
        },
        // The page's keep-alive sockets would otherwise hold server.close()
        // open for ~90 s at the end of the test.
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(r);
          }),
      });
    });
  });
}
