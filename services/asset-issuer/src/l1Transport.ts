import { AsyncLocalStorage } from 'node:async_hooks';
import { l1Post } from './l1Http.js';
import { OkHttp3Util } from 'bigt-ai-ts/dist/net/bigt-ai/utils/OkHttp3Util.js';

const deadline = new AsyncLocalStorage<AbortSignal>();
const defaultTimeoutMs = 30_000;

/** One deadline across the entire issue/pay sequence, including later SDK requests. */
export function withSignerDeadline<T>(work: () => Promise<T>, timeoutMs = defaultTimeoutMs): Promise<T> {
  return deadline.run(AbortSignal.timeout(timeoutMs), work);
}

export function l1Signal(): AbortSignal {
  return deadline.getStore() ?? AbortSignal.timeout(defaultTimeoutMs);
}

/** The issuer owns its SDK transport. Abort the actual I/O, including response-body reads. */
export function installL1Transport(): void {
  OkHttp3Util.setTransport(async ({ url, data, headers }) => {
    const signal = l1Signal();
    signal.throwIfAborted();
    const response = await l1Post(url, { headers, body: data, signal });
    return { status: response.status, data: new Uint8Array(await response.arrayBuffer()) };
  });
}
