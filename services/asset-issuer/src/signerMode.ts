/**
 * The L1 mint/payout signer configuration, resolved once from the environment.
 *
 * The HTTP process (`main.ts`) and the worker (`cli.ts`) must agree on whether
 * an L1 signer exists: `/assets` and `/deposit-address` publish an unwrap
 * address that only the worker can settle, so a disagreement lets a user send
 * BIG.eth into custody with no payout path. Keeping the resolution here (and
 * the live switch at the call site) makes that impossible.
 */

export type L1SignerMode = 'local' | 'command' | 'refusing';

export interface L1SignerConfig {
  mode: L1SignerMode;
  /** External HSM/MPC command when `mode === 'command'`. */
  mintCommand?: string;
}

/**
 * Parse `L1_SIGNER`, defaulting the same way the worker always has:
 * an explicit command, else a local key, else refusing. Throws on a typo or on
 * `command` without a command so a misconfiguration never silently disables
 * (or enables) signing.
 */
export function resolveL1Signer(env: NodeJS.ProcessEnv): L1SignerConfig {
  const mintCommand = env.L1_MINT_COMMAND?.trim() || undefined;
  const raw = env.L1_SIGNER?.trim()
    || (mintCommand ? 'command' : env.L1_ISSUER_KEY ? 'local' : 'refusing');
  if (raw !== 'local' && raw !== 'command' && raw !== 'refusing') {
    throw new Error(`L1_SIGNER must be local, command or refusing, got '${raw}'`);
  }
  if (raw === 'command' && !mintCommand) {
    throw new Error('L1_SIGNER=command requires L1_MINT_COMMAND');
  }
  return { mode: raw, ...(mintCommand ? { mintCommand } : {}) };
}

/**
 * Whether a signer can actually run. `local` needs a real wallet: `L1_URL` plus
 * `L1_ISSUER_KEY` (the worker builds the wallet from those). A `command` needs
 * the command path. The caller still applies the live switch (`ALLOW_LIVE_L1`).
 */
export function l1SignerCanSign(
  config: L1SignerConfig,
  env: NodeJS.ProcessEnv,
): boolean {
  if (config.mode === 'command') return !!config.mintCommand;
  if (config.mode === 'local') return !!env.L1_URL?.trim() && !!env.L1_ISSUER_KEY?.trim();
  return false;
}

/**
 * Whether the HTTP process may advertise an unwrap payout path. This is the
 * same expression the worker uses for `mintingEnabled`; a misconfigured signer
 * fails closed (no unwrap address) instead of promising a payout that never runs.
 */
export function liveL1PayoutReady(env: NodeJS.ProcessEnv): boolean {
  if (env.ALLOW_LIVE_L1 !== '1') return false;
  try {
    return l1SignerCanSign(resolveL1Signer(env), env);
  } catch {
    return false;
  }
}
