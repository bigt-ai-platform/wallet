import { afterEach, describe, expect, it, vi } from 'vitest';
import { FetchTimeoutError, fetchWithTimeout } from '../http';

afterEach(() => {
  vi.useRealTimers();
});

const responseLike = (overrides: Partial<Response> = {}): Response => ({
  ok: true,
  status: 200,
  url: 'https://index.example',
  json: () => Promise.resolve({}),
  text: () => Promise.resolve(''),
  ...overrides,
} as Response);

describe('fetchWithTimeout', () => {
  it('rejects at the deadline even when fetch ignores the abort signal', async () => {
    vi.useFakeTimers();
    const never = new Promise<Response>(() => {});
    const pending = fetchWithTimeout('https://index.example', undefined, 15000, (() => never) as unknown as typeof fetch);
    const settled = pending.then(
      () => 'resolved',
      (error) => error
    );
    await vi.advanceTimersByTimeAsync(14999);
    let done = false;
    void settled.then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await settled;
    expect(error).toBeInstanceOf(FetchTimeoutError);
    expect((error as FetchTimeoutError).timeoutMs).toBe(15000);
  });

  it('keeps the deadline armed while the response body is read', async () => {
    // A server that sends headers and then never finishes the body used to hang
    // `res.json()` forever: the timer was cleared as soon as headers arrived.
    vi.useFakeTimers();
    const never = new Promise<never>(() => {});
    const fetchImpl = (() => Promise.resolve(
      responseLike({ json: () => never, text: () => never })
    )) as unknown as typeof fetch;
    const settled = fetchWithTimeout('https://index.example', undefined, 800, fetchImpl)
      .then((res) => res.json())
      .then(() => 'resolved', (error) => error);
    await vi.advanceTimersByTimeAsync(799);
    let done = false;
    void settled.then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await settled;
    expect(error).toBeInstanceOf(FetchTimeoutError);
    expect((error as FetchTimeoutError).timeoutMs).toBe(800);
  });

  it('returns the metadata and reads the body', async () => {
    const response = responseLike({
      status: 201,
      json: () => Promise.resolve({ items: [] }),
    });
    const fetchImpl = (() => Promise.resolve(response)) as unknown as typeof fetch;
    const res = await fetchWithTimeout('https://index.example', undefined, 100, fetchImpl);
    expect(res.ok).toBe(true);
    expect(res.status).toBe(201);
    expect(res.url).toBe('https://index.example');
    await expect(res.json()).resolves.toEqual({ items: [] });
  });

  it('propagates a transport error before the deadline', async () => {
    const failure = new Error('connect ECONNREFUSED');
    const fetchImpl = (() => Promise.reject(failure)) as unknown as typeof fetch;
    await expect(
      fetchWithTimeout('https://index.example', undefined, 100, fetchImpl)
    ).rejects.toBe(failure);
  });
});
