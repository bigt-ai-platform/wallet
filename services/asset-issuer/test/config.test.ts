import { describe, expect, it } from 'vitest';
import { assetsFromEnv, evmDepositSources } from '../src/config.js';

const base = {
  assetId: 'usdt',
  symbol: 'USDT',
  depositKind: 'evm',
  externalDecimals: 6,
  l1Decimals: 6,
  maxSupplyRaw: '1000',
  maxMintRaw: '100',
};

describe('ASSETS_JSON', () => {
  it('carries the deposit address model and xpub path', () => {
    const [asset] = assetsFromEnv(JSON.stringify([{
      ...base,
      depositAddressMode: 'per-user',
      depositXpubPath: '0',
      custodyAddress: '0x1111111111111111111111111111111111111111',
    }]));
    expect(asset).toMatchObject({
      assetId: 'usdt',
      depositAddressMode: 'per-user',
      depositXpubPath: '0',
    });
  });

  it('refuses an unknown address mode instead of treating it as static', () => {
    expect(() => assetsFromEnv(JSON.stringify([{ ...base, depositAddressMode: 'perUser' }])))
      .toThrow(/depositAddressMode/);
  });

  it('parses an explicit EVM rail beside a bank rail (USD-X via USDC)', () => {
    const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const [asset] = assetsFromEnv(JSON.stringify([{
      assetId: 'usd',
      symbol: 'USD',
      depositKind: 'bank',
      externalDecimals: 6,
      l1Decimals: 6,
      maxSupplyRaw: '1000',
      maxMintRaw: '100',
      depositSources: [
        { kind: 'bank' },
        {
          kind: 'evm',
          contract: USDC,
          depositAddressMode: 'per-user',
          label: 'USDC (Ethereum)',
          custodyAddress: '0x1111111111111111111111111111111111111111',
        },
      ],
    }]));
    expect(asset.depositKind).toBe('bank');
    expect(asset.depositSources).toHaveLength(2);
    expect(evmDepositSources(asset)).toEqual([{
      contract: USDC,
      depositAddressMode: 'per-user',
      label: 'USDC (Ethereum)',
      custodyAddress: '0x1111111111111111111111111111111111111111',
    }]);
  });

  it('refuses uncreditable or malformed explicit EVM sources', () => {
    const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const row = (source: Record<string, unknown>) => JSON.stringify([{
      ...base, assetId: 'usd', symbol: 'USD', depositKind: 'bank', depositSources: [source],
    }]);
    // A shared address cannot attribute an exchange withdrawal (no memo).
    expect(() => assetsFromEnv(row({ kind: 'evm', contract: USDC, depositAddressMode: 'static' })))
      .toThrow(/per-user/);
    expect(() => assetsFromEnv(row({ kind: 'evm', contract: '0x123', depositAddressMode: 'per-user' })))
      .toThrow(/20-byte contract/);
    expect(() => assetsFromEnv(row({ kind: 'evm', contract: USDC, depositAddressMode: 'per-user', custodyAddress: 'nope' })))
      .toThrow(/custodyAddress/);
    expect(() => assetsFromEnv(JSON.stringify([{
      ...base, assetId: 'usd', symbol: 'USD', depositKind: 'bank',
      depositSources: [
        { kind: 'evm', contract: USDC, depositAddressMode: 'per-user' },
        { kind: 'evm', contract: USDC.toLowerCase(), depositAddressMode: 'per-user' },
      ],
    }]))).toThrow(/duplicate evm deposit contract/);
  });

  it('requires depositSources to include the primary rail and rejects repeats', () => {
    const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const row = (depositKind: string, depositSources: unknown[]) => JSON.stringify([{
      ...base, assetId: 'usd', symbol: 'USD', depositKind, depositSources,
    }]);
    expect(() => assetsFromEnv(row('bank', [
      { kind: 'evm', contract: USDC, depositAddressMode: 'per-user' },
    ]))).toThrow(/must include the primary rail "bank"/);
    expect(() => assetsFromEnv(row('bank', [{ kind: 'bank' }, { kind: 'bank' }])))
      .toThrow(/duplicate deposit source kind bank/);
  });
});
