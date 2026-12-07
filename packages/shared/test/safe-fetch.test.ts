/** BE-SSRF-1..4: the SSRF-guarded fetcher. Local servers stand in for public hosts via `publicOverride`. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SAFE_FETCH_DEFAULTS,
  embeddedIpv4,
  isPrivateAddress,
  parseJsonLimited,
  safeFetch,
  safeFetchJson,
} from '../src/node/safe-fetch.ts';

let server: Server;
let base: string;
let port: number;

beforeAll(async () => {
  server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname === '/ok') return res.end(JSON.stringify({ ok: true }));
    if (u.pathname === '/redirect') {
      res.writeHead(302, { location: u.searchParams.get('to') ?? '/ok' });
      return res.end();
    }
    if (u.pathname === '/loop') {
      res.writeHead(302, { location: '/loop' });
      return res.end();
    }
    if (u.pathname === '/big') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' }); // no content-length: counted while streaming
      const chunk = Buffer.alloc(64 * 1024, 97);
      for (let i = 0; i < 20; i++) res.write(chunk);
      return res.end();
    }
    if (u.pathname === '/declared-big') {
      res.writeHead(200, { 'content-length': String(2 * 1024 * 1024) });
      return res.end();
    }
    if (u.pathname === '/slow') {
      setTimeout(() => res.end('late'), 2_000);
      return;
    }
    if (u.pathname === '/deep') return res.end('['.repeat(40) + ']'.repeat(40));
    res.writeHead(404);
    res.end();
    return undefined;
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

/** The test server plays a public host: http allowed, 127.0.0.1 treated as public. */
const asPublic = { allowHttp: true, publicOverride: ['127.0.0.1'] };

describe('BE-SSRF-1: private, loopback, link-local and other non-public addresses are refused', () => {
  it.each([
    'https://127.0.0.1/',
    'https://10.1.2.3/',
    'https://172.16.0.1/',
    'https://192.168.1.1/',
    'https://169.254.169.254/latest/meta-data',
    'https://100.64.0.1/',
    'https://0.0.0.0/',
    'https://[::1]/',
    'https://[fe80::1]/',
    'https://[fc00::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://[::ffff:a9fe:a9fe]/',
    'https://[64:ff9b::a00:1]/',
    'https://224.0.0.1/',
    'https://[ff02::1]/',
  ])('%s', async (url) => {
    await expect(safeFetch(url)).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
  });

  it('refuses a name with any non-public A/AAAA record', async () => {
    await expect(
      safeFetch('https://internal.example/', { resolve: async () => ['93.184.215.14', '10.0.0.7'] }),
    ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
    await expect(safeFetch('https://v6.example/', { resolve: async () => ['::1'] })).rejects.toMatchObject({
      code: 'SSRF_BLOCKED',
    });
  });

  it('classifies addresses', () => {
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    expect(isPrivateAddress('2606:4700:4700::1111')).toBe(false);
    expect(isPrivateAddress('192.0.2.5')).toBe(true);
    expect(isPrivateAddress('not-an-ip')).toBe(true);
    expect(isPrivateAddress('::ffff:8.8.8.8')).toBe(false);
    expect(embeddedIpv4('::ffff:7f00:1')).toBe('127.0.0.1');
    expect(embeddedIpv4('2001:db8::1')).toBeNull();
  });

  it('refuses credentials in URLs and fails cleanly on DNS errors', async () => {
    await expect(safeFetch('https://user:pw@example.com/')).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
    await expect(
      safeFetch('https://nx.example/', {
        resolve: async () => {
          throw new Error('ENOTFOUND');
        },
      }),
    ).rejects.toMatchObject({ code: 'DNS_FAILED' });
    await expect(safeFetch('https://empty.example/', { resolve: async () => [] })).rejects.toMatchObject({
      code: 'DNS_FAILED',
    });
    await expect(safeFetch('not a url')).rejects.toMatchObject({ code: 'FETCH_FAILED' });
  });
});

describe('BE-SSRF-2: redirects are re-validated', () => {
  it('a public URL redirecting to a private address is refused', async () => {
    await expect(
      safeFetch(`${base}/redirect?to=${encodeURIComponent('http://10.0.0.5/admin')}`, asPublic),
    ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
    await expect(
      safeFetch(`${base}/redirect?to=${encodeURIComponent('http://evil.example/')}`, {
        ...asPublic,
        resolve: async () => ['192.168.0.10'],
      }),
    ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
  });

  it('follows at most 3 redirects, and a safe redirect works', async () => {
    await expect(safeFetch(`${base}/loop`, asPublic)).rejects.toMatchObject({ code: 'TOO_MANY_REDIRECTS' });
    const r = await safeFetchJson(`${base}/redirect?to=/ok`, asPublic);
    expect(r.json).toEqual({ ok: true });
    expect(SAFE_FETCH_DEFAULTS.maxRedirects).toBe(3);
  });

  it('an https page cannot redirect to http outside local mode', async () => {
    await expect(safeFetch(`${base}/redirect?to=/ok`, { publicOverride: ['127.0.0.1'] })).rejects.toMatchObject({
      code: 'SCHEME_NOT_ALLOWED',
    });
  });
});

describe('BE-SSRF-3: DNS rebinding', () => {
  it('resolves once per hop and connects to the validated address only', async () => {
    let calls = 0;
    const resolve = async () => (++calls === 1 ? ['127.0.0.1'] : ['10.0.0.1']); // second answer would be private
    const r = await safeFetchJson(`http://rebind.example:${port}/ok`, { ...asPublic, resolve });
    expect(r.json).toEqual({ ok: true });
    expect(calls).toBe(1);
  });

  it('a hop that resolves to private on its own lookup is refused', async () => {
    let calls = 0;
    const resolve = async () => (++calls === 1 ? ['127.0.0.1'] : ['10.0.0.1']);
    await expect(
      safeFetch(`http://rebind.example:${port}/redirect?to=${encodeURIComponent(`http://rebind.example:${port}/ok`)}`, {
        ...asPublic,
        resolve,
      }),
    ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
  });
});

describe('BE-SSRF-4: size, time and scheme caps', () => {
  it('aborts bodies over 1 MB (declared or streamed)', async () => {
    await expect(safeFetch(`${base}/big`, asPublic)).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
    await expect(safeFetch(`${base}/declared-big`, asPublic)).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
    expect(SAFE_FETCH_DEFAULTS.maxBytes).toBe(1_048_576);
  });

  it('HEAD is not refused for the GET body size it announces (the validator probes large cited pages with HEAD)', async () => {
    const r = await safeFetch(`${base}/declared-big`, { ...asPublic, method: 'HEAD' });
    expect(r.status).toBe(200);
    expect(r.body.length).toBe(0);
  });

  it('times out (5 s by default; 300 ms here)', async () => {
    await expect(safeFetch(`${base}/slow`, { ...asPublic, timeoutMs: 300 })).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(SAFE_FETCH_DEFAULTS.timeoutMs).toBe(5_000);
  });

  it('refuses http:// and other schemes outside local mode', async () => {
    await expect(safeFetch('http://example.com/')).rejects.toMatchObject({ code: 'SCHEME_NOT_ALLOWED' });
    await expect(safeFetch('ftp://example.com/x')).rejects.toMatchObject({ code: 'SCHEME_NOT_ALLOWED' });
    await expect(safeFetch('file:///etc/passwd')).rejects.toMatchObject({ code: 'SCHEME_NOT_ALLOWED' });
  });

  it('local mode (allowHttp + allowPrivate) reaches 127.0.0.1', async () => {
    const r = await safeFetch(`${base}/ok`, { allowHttp: true, allowPrivate: true, method: 'GET' });
    expect(r.status).toBe(200);
    expect(r.address).toBe('127.0.0.1');
  });
});

describe('data:, ipfs:// and JSON limits', () => {
  it('decodes data: URIs locally (base64 and percent-encoded) with the size cap', async () => {
    const doc = { a: 1 };
    const b64 = `data:application/json;base64,${Buffer.from(JSON.stringify(doc)).toString('base64')}`;
    expect((await safeFetchJson(b64)).json).toEqual(doc);
    expect((await safeFetchJson(`data:application/json,${encodeURIComponent('{"b":2}')}`)).json).toEqual({ b: 2 });
    await expect(safeFetch('data:text/plain,xxxx', { maxBytes: 2 })).rejects.toMatchObject({
      code: 'RESPONSE_TOO_LARGE',
    });
    await expect(safeFetch('data:garbage')).rejects.toMatchObject({ code: 'FETCH_FAILED' });
  });

  it('maps ipfs:// to the gateway, which is validated like any URL', async () => {
    await expect(safeFetch('ipfs://bafyexample', { ipfsGateway: 'https://10.0.0.1/ipfs/' })).rejects.toMatchObject({
      code: 'SSRF_BLOCKED',
    });
    const r = await safeFetchJson('ipfs://ok', { ...asPublic, ipfsGateway: `${base}/` });
    expect(r.json).toEqual({ ok: true });
  });

  it('rejects non-2xx and JSON nested deeper than 32', async () => {
    await expect(safeFetchJson(`${base}/missing`, asPublic)).rejects.toMatchObject({ code: 'FETCH_FAILED' });
    await expect(safeFetchJson(`${base}/deep`, asPublic)).rejects.toMatchObject({ code: 'FETCH_FAILED' });
    expect(parseJsonLimited('{"s":"[[[[\\"]]"}', 2)).toEqual({ s: '[[[["]]' });
  });
});
