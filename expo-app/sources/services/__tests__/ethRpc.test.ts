import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const store = new Map<string, string>();
  return { store };
});

vi.mock('@/storage', () => ({
  device: {
    get: (key: string[]) => mocks.store.get(key.join('.')),
    set: (key: string[], value: string) => { mocks.store.set(key.join('.'), value); },
    remove: (key: string[]) => { mocks.store.delete(key.join('.')); },
  },
}));

vi.mock('@/lib/eth/chains', () => {
  const chain = {
    id: 'mainnet',
    name: 'Ethereum',
    chainId: 1,
    nativeSymbol: 'ETH',
    explorer: 'https://etherscan.io',
    tokens: [],
  };
  return {
    defaultEthIndexUrl: () => 'https://default.example/api/v2',
    defaultEthRpcUrl: () => '/eth',
    findEthChain: () => chain,
    ETH_CHAINS: [chain],
    get ETH_PROXY_URL() { return 'https://wallet.bigt.ai/eth'; },
    get ETH_PROXY_PATH() { return '/eth'; },
    get ETH_INDEX_PROXY_PATH() { return '/ethindex'; },
    get ETH_INDEX_PROXY_URL() { return 'https://wallet.bigt.ai/ethindex'; },
  };
});

import {
  ethIndexUrl, getEthSettings, setEthIndexUrl, setEthNetwork, setEthRpcUrl,
} from '../ethRpc';

beforeEach(() => {
  mocks.store.clear();
});

describe('Ethereum settings', () => {
  it('stores an index override and restores the platform default when cleared', () => {
    expect(ethIndexUrl()).toBe('https://default.example/api/v2');
    setEthIndexUrl('  https://index.example/api/v2  ');
    expect(ethIndexUrl()).toBe('https://index.example/api/v2');
    expect(getEthSettings().indexUrl).toBe('https://index.example/api/v2');
    setEthIndexUrl('');
    expect(ethIndexUrl()).toBe('https://default.example/api/v2');
  });

  it('keeps network, RPC and index overrides independent', () => {
    setEthNetwork('sepolia');
    setEthRpcUrl('https://rpc.example');
    setEthIndexUrl('https://index.example/api/v2');
    expect(getEthSettings()).toEqual({
      network: 'sepolia',
      rpcUrl: 'https://rpc.example',
      indexUrl: 'https://index.example/api/v2',
    });
    // A later write of one field preserves the others.
    setEthNetwork('mainnet');
    expect(getEthSettings()).toMatchObject({
      network: 'mainnet',
      rpcUrl: 'https://rpc.example',
      indexUrl: 'https://index.example/api/v2',
    });
  });
});
