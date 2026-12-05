import { describe, it, expect } from 'vitest';
import { PQConstants } from '../../../src/index';

// These strings are the signature/key-derivation wire format shared with the
// Java chain, the router and the httpsms verifier. Rebranding must not change
// them, or every new client signature is rejected (dai#httpsms 2026-12).
describe('PQConstants wire format', () => {
  it('keeps the BIGTANGLE domain strings', () => {
    expect(PQConstants.TX_DOMAIN).toBe('BIGTANGLE-PQ-TX-v1');
    expect(PQConstants.MERKLE_DOMAIN).toBe('BIGTANGLE-MERKLE-v1');
    expect(PQConstants.HKDF_SALT).toBe('BIGTANGLE-PQ-v1');
    expect(PQConstants.DUAL_ACTIVATION_PROPERTY).toBe(
      'net.bigtangle.pq.dualActivationHeight',
    );
  });
});
