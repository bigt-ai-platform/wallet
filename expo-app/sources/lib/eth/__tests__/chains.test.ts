import { describe, expect, it, vi } from 'vitest';

// `chains.ts` reads the platform only for proxy defaults; importing the real
// app constants pulls React Native's Flow sources into the Node test runner.
vi.mock('@/constants/app', () => ({ IS_WEB_BROWSER: true }));

import {
  defaultEthIndexUrl, ETH_MAINNET, ETH_SEPOLIA, ETH_SEPOLIA_INDEX_URL,
  ethExplorerTx, findEthChainById,
} from '../chains';

describe('history explorer links', () => {
  it('resolves the chain a withdrawal was sent on, not the selected one', () => {
    expect(findEthChainById(1)).toBe(ETH_MAINNET);
    expect(findEthChainById(11155111)).toBe(ETH_SEPOLIA);
    // An unknown id falls back to mainnet, like legacy records do.
    expect(findEthChainById(999)).toBe(ETH_MAINNET);
    expect(
      ethExplorerTx(findEthChainById(ETH_SEPOLIA.chainId), `0x${'ab'.repeat(32)}`)
    ).toBe(`https://sepolia.etherscan.io/tx/0x${'ab'.repeat(32)}`);
  });
});

describe('native deposit index defaults', () => {
  it('serves mainnet through the proxy and Sepolia through its own index', () => {
    // The mainnet proxy cannot answer for Sepolia (the chain check refuses it),
    // so a Sepolia direct-ETH deposit would otherwise have no history at all.
    expect(defaultEthIndexUrl(ETH_MAINNET)).toBe('/ethindex');
    expect(defaultEthIndexUrl()).toBe('/ethindex');
    expect(defaultEthIndexUrl(ETH_SEPOLIA)).toBe(ETH_SEPOLIA_INDEX_URL);
  });
});
