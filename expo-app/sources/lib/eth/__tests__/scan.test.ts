import { describe, expect, it } from 'vitest';
import { planWithdrawScan } from '../scan';

const ADDR = '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf';
const TOKEN = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
const OTHER_TOKEN = '0x1111111111111111111111111111111111111111';

const native = { decimals: 18 };
const erc20 = { token: { address: TOKEN }, decimals: 6 };

describe('withdraw QR planning', () => {
  it('prefills a bare address as the recipient', () => {
    expect(planWithdrawScan(ADDR, native, 1)).toEqual({ kind: 'native', to: ADDR, valueWei: undefined });
    expect(planWithdrawScan(ADDR, erc20, 1)).toEqual({ kind: 'token', to: ADDR });
  });

  it('prefills a native value for the native asset', () => {
    expect(planWithdrawScan(`ethereum:${ADDR}@1?value=42`, native, 1)).toEqual({
      kind: 'native', to: ADDR, valueWei: 42n,
    });
  });

  it('prefills an ERC-20 transfer only for the selected token', () => {
    expect(planWithdrawScan(`ethereum:${TOKEN}@1/transfer?address=${ADDR}&uint256=7`, erc20, 1))
      .toEqual({ kind: 'token', to: ADDR, amount: 7n });
    expect(planWithdrawScan(`ethereum:${OTHER_TOKEN}@1/transfer?address=${ADDR}&uint256=7`, erc20, 1))
      .toEqual({ kind: 'error', reason: 'wrong-token' });
    expect(planWithdrawScan(`ethereum:${TOKEN}@1/transfer?address=${ADDR}&uint256=7`, native, 1))
      .toEqual({ kind: 'error', reason: 'wrong-token' });
  });

  it('rejects another chain and malformed content', () => {
    expect(planWithdrawScan(`ethereum:${ADDR}@11155111`, native, 1))
      .toEqual({ kind: 'error', reason: 'wrong-chain' });
    expect(planWithdrawScan('hello', native, 1)).toEqual({ kind: 'error', reason: 'invalid' });
    expect(planWithdrawScan(`ethereum:${ADDR}@1?value=1`, erc20, 1))
      .toEqual({ kind: 'error', reason: 'wrong-token' });
  });
});
