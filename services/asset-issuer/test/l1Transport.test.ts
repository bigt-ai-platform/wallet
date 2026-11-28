import { createServer } from 'node:http';
import { once } from 'node:events';
import { createServer as createHttpsServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createL1Post } from '../src/l1Http.js';
import { expect, it } from 'vitest';
import { OkHttp3Util } from 'bigt-ai-ts/dist/net/bigt-ai/utils/OkHttp3Util.js';
import { installL1Transport, withSignerDeadline } from '../src/l1Transport.js';

it('accepts the configured relay CA only on its configured origin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-tls-'));
  const cert = join(dir, 'test.crt'), key = join(dir, 'test.key');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const server = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_req, res) => res.end('ok'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('missing port');
      const origin = `https://127.0.0.1:${addr.port}`;
      const init = { body: '[]', headers: {}, signal: AbortSignal.timeout(5000) };
      await expect(createL1Post(origin)(origin, init)).rejects.toThrow();
      await expect(createL1Post('https://other.invalid', cert)(origin, init)).rejects.toThrow();
      expect(await (await createL1Post(origin, cert)(origin, init)).text()).toBe('ok');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('aborts an incomplete SDK response and prevents later POSTs from the expired signer', async () => {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(200);
    res.write('{'); // headers delivered; keep the body open
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing port');
    const url = `http://127.0.0.1:${address.port}/`;
    installL1Transport();
    await withSignerDeadline(async () => {
      await expect(OkHttp3Util.post(url, new Uint8Array())).rejects.toThrow();
      await expect(OkHttp3Util.post(url, new Uint8Array())).rejects.toThrow();
    }, 500);
    expect(requests).toBe(1);
  } finally {
    OkHttp3Util.setTransport(null);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
