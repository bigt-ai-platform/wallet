import { describe, expect, it } from 'vitest';
import { DEPOSIT_ASSETS, findDepositAsset, issuerAssetIdFor } from '../depositAssets';

describe('deposit assets', () => {
  it('maps USDC on Ethereum to the issuer USD asset', () => {
    const usdc = findDepositAsset('USDC');
    expect(usdc?.issuerAssetId).toBe('usd');
    expect(usdc?.networks.map((n) => n.tokenAddress.toLowerCase()))
      .toContain('0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48');
    expect(issuerAssetIdFor('USDC')).toBe('usd');
  });

  it('keeps USDT on its own issuer asset and defaults to the lowercase coin', () => {
    expect(issuerAssetIdFor('USDT')).toBe('usdt');
    expect(issuerAssetIdFor('NEW')).toBe('new');
  });

  it('lists unique coins', () => {
    const coins = DEPOSIT_ASSETS.map((a) => a.coin);
    expect(new Set(coins).size).toBe(coins.length);
  });
});
