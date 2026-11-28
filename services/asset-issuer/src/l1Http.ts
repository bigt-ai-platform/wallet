import { readFileSync } from 'node:fs';
import { request } from 'node:https';

/** Trust the operator's private CA only for this origin. All other hosts use normal Web PKI. */
export function createL1Post(relayOrigin: string, caFile?: string) {
  return async (url: string, init: { body: string | Uint8Array; headers: Record<string, string>; signal: AbortSignal }) => {
    const target = new URL(url);
    if (target.origin !== relayOrigin || target.protocol !== 'https:' || !caFile) {
      const body = typeof init.body === 'string' ? init.body : Buffer.from(init.body);
      return fetch(url, { ...init, method: 'POST', redirect: 'error', body });
    }
    const ca = readFileSync(caFile);
    return new Promise<Response>((resolve, reject) => {
      const req = request(target, { method: 'POST', headers: init.headers, ca, signal: init.signal,
        rejectUnauthorized: true }, async res => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of res) chunks.push(Buffer.from(chunk));
          resolve(new Response(Buffer.concat(chunks), { status: res.statusCode }));
        } catch (error) { reject(error); }
      });
      req.on('error', reject);
      req.end(init.body);
    });
  };
}

export const l1Post = createL1Post('https://92.5.34.128', process.env.L1_RELAY_CA_FILE);
