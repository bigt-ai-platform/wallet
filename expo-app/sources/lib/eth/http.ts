/**
 * Fetch with a hard deadline.
 *
 * `AbortController` stops the request on the network side; the `Promise.race`
 * guarantees the caller settles even when the platform fetch ignores the
 * signal (older React Native/Capacitor builds). Deposit history must never
 * leave the Deposits card spinning forever because an index host blackholed.
 *
 * The deadline covers the **response body** as well, not just the headers: a
 * server that answers `200` and then never ends the body (or stalls mid-chunk)
 * would otherwise hang `res.json()` for the process lifetime. Callers can only
 * read the body through {@link DeadlineResponse}, which races each read against
 * the same timer.
 */

export class FetchTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Request timed out after ${timeoutMs} ms`);
    this.name = 'FetchTimeoutError';
  }
}

/** The subset of `Response` the deposit-history readers use, body included. */
export interface DeadlineResponse {
  ok: boolean;
  status: number;
  url: string;
  json<T = unknown>(): Promise<T>;
  text(): Promise<string>;
}

export async function fetchWithTimeout(
  input: string,
  init: RequestInit | undefined,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch
): Promise<DeadlineResponse> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  // Resolves (never rejects) so a caller that abandons an unread body cannot
  // leave an unhandled rejection behind.
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        controller?.abort();
      } catch {
        /* abort is best-effort */
      }
      resolve('timeout');
    }, timeoutMs);
    // In Node a pending timer keeps the process alive; a caller that abandons an
    // unread (e.g. non-ok) body must not pin it for the whole deadline.
    (timer as unknown as { unref?: () => void } | null)?.unref?.();
  });

  const headers = await Promise.race([
    fetchImpl(input, { ...(init ?? {}), ...(controller ? { signal: controller.signal } : {}) })
      .then((value) => ({ value } as const))
      .catch((error: unknown) => ({ error } as const)),
    timeout.then(() => 'timeout' as const),
  ]);
  if (headers === 'timeout') {
    clear();
    throw new FetchTimeoutError(timeoutMs);
  }
  if ('error' in headers) {
    clear();
    throw headers.error;
  }
  const response = headers.value;

  // Headers are in, but the body may still be streaming: keep the timer armed
  // until the caller has read it. An unread body simply aborts at the deadline.
  const body = async <T>(read: () => Promise<T>): Promise<T> => {
    if (timedOut) throw new FetchTimeoutError(timeoutMs);
    const outcome = await Promise.race([
      read()
        .then((value) => ({ value } as const))
        .catch((error: unknown) => ({ error } as const)),
      timeout.then(() => 'timeout' as const),
    ]);
    clear();
    if (outcome === 'timeout') throw new FetchTimeoutError(timeoutMs);
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  };

  return {
    ok: response.ok,
    status: response.status,
    url: response.url,
    json: <T = unknown>() => body(() => response.json() as Promise<T>),
    text: () => body(() => response.text()),
  };
}
