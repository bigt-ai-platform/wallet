import { describe, expect, it } from 'vitest';
import { detectAddressFamily } from '../address';
import { isTrustedToken, knownTokenFor } from '../deposits';

const TOKENS = [
  { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', symbol: 'USDT', decimals: 6 },
];

describe('address family detection', () => {
  it('recognizes Ethereum addresses', () => {
    expect(detectAddressFamily('0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf')).toBe('ethereum');
    expect(detectAddressFamily('  0x2c7536E3605D9C16a7a3D7b1898e529396a65c23 ')).toBe('ethereum');
  });

  it('names TRON and Bitcoin instead of a generic invalid address', () => {
    expect(detectAddressFamily('TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7')).toBe('tron');
    expect(detectAddressFamily('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq')).toBe('bitcoin');
    expect(detectAddressFamily('1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2')).toBe('bitcoin');
    expect(detectAddressFamily('3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy')).toBe('bitcoin');
    expect(detectAddressFamily('bcrt1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq')).toBe('bitcoin');
  });

  it('rejects malformed and unrelated input as unknown', () => {
    expect(detectAddressFamily('0x1234')).toBe('unknown');
    expect(detectAddressFamily('hello')).toBe('unknown');
    expect(detectAddressFamily('')).toBe('unknown');
  });
});

describe('trusted deposit tokens', () => {
  it('matches a known contract case-insensitively', () => {
    expect(knownTokenFor('0xdac17f958d2ee523a2206206994597c13d831ec7', TOKENS)?.symbol).toBe('USDT');
    expect(isTrustedToken('0xDAC17F958D2EE523A2206206994597C13D831EC7', TOKENS)).toBe(true);
  });

  it('drops a contract the user has not added, whatever it calls itself', () => {
    expect(knownTokenFor('0x1111111111111111111111111111111111111111', TOKENS)).toBeUndefined();
    expect(isTrustedToken('0x1111111111111111111111111111111111111111', TOKENS)).toBe(false);
  });
});
