/**
 * Classification of `eth_estimateGas` failures.
 *
 * A JSON-RPC provider reports a transaction that would revert with a normal
 * error response, while an unreachable/slow endpoint fails with a transport
 * error. The wallet must never broadcast work the chain has already said will
 * fail, but it must keep working (with a conservative gas floor) when the
 * estimate simply could not be fetched.
 *
 * Providers disagree on codes and wording, so the match is deliberately
 * conservative: only well-known revert/insufficient messages count as "would
 * fail". Anything unrecognized is treated as network trouble.
 */

export interface RpcErrorLike {
  code?: number;
  message?: string;
}

const REVERT_PATTERNS = [
  /execution reverted/i,
  /\brevert(ed)?\b/i,
  /insufficient (funds|balance|allowance)/i,
  /transfer amount exceeds/i,
  /exceeds balance/i,
  /insufficient allowance/i,
  /ERC20: /i,
  /ERC-20: /i,
  /not enough allowance/i,
  /blocked address/i,
  /blacklist/i,
  /paused token/i,
];

/** True when a failed estimate means the transaction itself would fail. */
export function isRevertError(error: unknown): boolean {
  if (!error) return false;
  const candidate = error as RpcErrorLike;
  const message = typeof candidate.message === 'string' ? candidate.message : '';
  const code = typeof candidate.code === 'number' ? candidate.code : undefined;
  if (message && REVERT_PATTERNS.some((re) => re.test(message))) return true;
  // JSON-RPC "execution error" code used by several providers for a revert.
  if (code === 3) return true;
  return false;
}

/** Human-readable reason from an RPC error, for the translated notice. */
export function revertReason(error: unknown): string {
  const message = (error as RpcErrorLike | undefined)?.message;
  if (!message) return '';
  return message
    .replace(/^execution reverted:?\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .slice(0, 160);
}
