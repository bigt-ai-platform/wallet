import { describe, expect, it } from 'vitest';
import { l1SignerCanSign, liveL1PayoutReady, resolveL1Signer } from '../src/signerMode.js';

describe('L1 signer resolution', () => {
  it('infers the same default the worker has always used', () => {
    expect(resolveL1Signer({})).toEqual({ mode: 'refusing' });
    expect(resolveL1Signer({ L1_ISSUER_KEY: 'aa' })).toEqual({ mode: 'local' });
    expect(resolveL1Signer({ L1_MINT_COMMAND: '/bin/mint', L1_ISSUER_KEY: 'aa' }))
      .toEqual({ mode: 'command', mintCommand: '/bin/mint' });
  });

  it('lets an explicit refusing win over a leftover local key', () => {
    // The HTTP process used to advertise unwrap readiness just because
    // L1_ISSUER_KEY existed, even though the worker's explicit `L1_SIGNER=
    // refusing` never signs. That stranded the user's BIG.eth in custody.
    const config = resolveL1Signer({ L1_SIGNER: 'refusing', L1_ISSUER_KEY: 'aa', L1_URL: 'https://l1' });
    expect(config.mode).toBe('refusing');
    expect(l1SignerCanSign(config, { L1_ISSUER_KEY: 'aa', L1_URL: 'https://l1' })).toBe(false);
  });

  it('publishes unwrap readiness with the worker expression, failing closed', () => {
    // No live switch: never advertise, even with a valid command.
    expect(liveL1PayoutReady({ L1_SIGNER: 'command', L1_MINT_COMMAND: '/bin/mint' })).toBe(false);
    // Live + command: ready.
    expect(liveL1PayoutReady({
      ALLOW_LIVE_L1: '1', L1_SIGNER: 'command', L1_MINT_COMMAND: '/bin/mint',
    })).toBe(true);
    // Live + local needs the wallet; a leftover key alone is not enough.
    expect(liveL1PayoutReady({ ALLOW_LIVE_L1: '1', L1_SIGNER: 'local', L1_ISSUER_KEY: 'aa' })).toBe(false);
    expect(liveL1PayoutReady({
      ALLOW_LIVE_L1: '1', L1_SIGNER: 'local', L1_ISSUER_KEY: 'aa', L1_URL: 'https://l1',
    })).toBe(true);
    // Live + an explicit refusing wins over the leftover key.
    expect(liveL1PayoutReady({
      ALLOW_LIVE_L1: '1', L1_SIGNER: 'refusing', L1_ISSUER_KEY: 'aa', L1_URL: 'https://l1',
    })).toBe(false);
    // A malformed signer mode fails closed instead of throwing in the HTTP boot.
    expect(liveL1PayoutReady({ ALLOW_LIVE_L1: '1', L1_SIGNER: 'nope' })).toBe(false);
  });

  it('requires a real wallet for local mode and the command for command mode', () => {
    const local = resolveL1Signer({ L1_SIGNER: 'local' });
    expect(l1SignerCanSign(local, { L1_ISSUER_KEY: 'aa' })).toBe(false);
    expect(l1SignerCanSign(local, { L1_URL: 'https://l1' })).toBe(false);
    expect(l1SignerCanSign(local, { L1_URL: 'https://l1', L1_ISSUER_KEY: 'aa' })).toBe(true);

    // `resolveL1Signer` refuses command without a command, so a partial config
    // cannot be constructed through the normal path.
    expect(() => resolveL1Signer({ L1_SIGNER: 'command' })).toThrow(/L1_MINT_COMMAND/);
    expect(l1SignerCanSign({ mode: 'command', mintCommand: '/bin/mint' }, {})).toBe(true);
  });
});
