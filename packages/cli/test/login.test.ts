/**
 * `chainpe login` / `logout`, the default API and the prompts. No chain, no database, nothing leaves this machine: the API is
 * a small local HTTP server that checks the signature, and every other fetch fails the test.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { verifyMessage } from 'viem';
import { createSiweMessage } from 'viem/siwe';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { run } from '../src/cli.ts';
import { Context, type GlobalOpts } from '../src/context.ts';
import { checkSignInMessage } from '../src/login.ts';
import { terminalAsk } from '../src/prompt.ts';
import type { Io } from '../src/output.ts';

const PASSPHRASE = 'correct horse battery staple'; // test-only keystore passphrase
const API_KEY = 'cpk_testtest_0123456789abcdefghijklmnop';
const HOSTED = 'https://aevum.189-72-154-215.sslip.io/v1';

let server: Server;
let api: string;
let dir: string;
let calls: Array<{ path: string; body: Record<string, unknown>; cookie?: string }>;
let message: (address: string) => string;
let failAt = '';
const siwe = (address: string, over: Partial<Parameters<typeof createSiweMessage>[0]> = {}) =>
  createSiweMessage({
    domain: 'localhost',
    address: address as `0x${string}`,
    uri: 'http://localhost',
    version: '1',
    chainId: 44005,
    nonce: 'abcdefgh12345678',
    ...over,
  });

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const path = req.url!.replace('/v1', '');
      const body = JSON.parse(raw) as Record<string, string>;
      calls.push({ path, body, ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}) });
      const send = (status: number, json: unknown, h: Record<string, string> = {}) =>
        res.writeHead(status, { 'content-type': 'application/json', ...h }).end(JSON.stringify(json));
      if (path === failAt) return send(500, {});
      if (path === '/auth/nonce') return send(200, { message: message(body.address!) });
      if (path === '/auth/verify') {
        const m = body.message!;
        const address = /0x[0-9a-fA-F]{40}/.exec(m)![0] as `0x${string}`;
        const ok = await verifyMessage({ address, message: m, signature: body.signature as `0x${string}` });
        return ok ? send(200, {}, { 'set-cookie': 'cp_session=s1; HttpOnly' }) : send(401, {});
      }
      return req.headers.cookie === 'cp_session=s1' ? send(201, { key: API_KEY }) : send(401, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  api = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (u: string | URL, i?: RequestInit) => {
    if (!String(u).startsWith('http://127.0.0.1:')) throw new Error(`test tried to reach ${String(u)}`);
    return real(u, i);
  });
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'chainpe-login-'));
  calls = [];
  failAt = '';
  message = (a) => siwe(a);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const env = (extra: Record<string, string> = {}) => ({
  CHAINPE_HOME: dir,
  CHAINPE_API_URL: api,
  CHAINPE_KEY_PASSPHRASE: PASSPHRASE,
  CHAINPE_SCRYPT_N: '1024',
  ...extra,
});
async function cli(e: Record<string, string>, argv: string[], ask?: Io['ask']) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { env: e, io: { out: (x) => out.push(x), err: (x) => err.push(x), ask } });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const ctx = (e: Record<string, string>, opts: GlobalOpts = {}, ask?: Io['ask']) =>
  new Context(e, { out() {}, err() {}, ask }, opts);

describe('chainpe login', () => {
  it('signs in with the key, stores the API key with mode 0600 and never prints it', async () => {
    await cli(env(), ['keys', 'new', 'default']);
    const r = await cli(env(), ['login', '--json']);
    expect(r.code).toBe(0);
    expect(calls.map((c) => c.path)).toEqual(['/auth/nonce', '/auth/verify', '/keys']);
    expect(calls[2]!.body.scopes).toEqual(['read', 'intents:write', 'evidence:write', 'services:write']);
    const file = join(dir, 'credentials.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).toContain(API_KEY);
    const text = await cli(env(), ['login']);
    expect(text.out).toContain('signed in');
    for (const s of [r, text]) expect(s.out + s.err).not.toContain(API_KEY);
    // the SDK the commands use gets it; CHAINPE_API_KEY still wins
    expect(ctx(env()).apiKey()).toBe(API_KEY);
    expect(ctx(env({ CHAINPE_API_KEY: 'cpk_env' })).apiKey()).toBe('cpk_env');
  });

  it('the stored key belongs to one API and one address: it is not sent to another', async () => {
    await cli(env(), ['keys', 'new', 'default']);
    await cli(env(), ['keys', 'new', 'other']);
    await cli(env(), ['login']);
    expect(ctx(env(), { api: 'https://evil.example/v1' }).apiKey()).toBeUndefined();
    expect(ctx(env(), { key: 'other' }).apiKey()).toBeUndefined();
    expect(ctx(env(), { api: `${api}/` }).apiKey()).toBe(API_KEY); // trailing slash: same API
  });

  it('logout removes it; a second logout says so', async () => {
    await cli(env(), ['keys', 'new', 'default']);
    await cli(env(), ['login']);
    expect(JSON.parse((await cli(env(), ['logout', '--json'])).out).data.removed).toBe(true);
    expect(ctx(env()).apiKey()).toBeUndefined();
    expect(() => statSync(join(dir, 'credentials.json'))).toThrow();
    expect((await cli(env(), ['logout'])).out).toBe('You were not signed in.');
  });

  it('plain errors: no key, API refuses, API down, http API, damaged file', async () => {
    const none = await cli(env(), ['login']);
    expect([none.code, none.err]).toEqual([
      1,
      'you have no key "default" yet: run \'chainpe init\' first [KEY_NOT_FOUND]',
    ]);
    await cli(env(), ['keys', 'new', 'default']);
    failAt = '/keys';
    expect((await cli(env(), ['login'])).err).toMatch(/refused the sign-in \(\/keys: HTTP 500\) \[API_SIGN_IN\]/);
    const down = await cli(env({ CHAINPE_API_URL: 'http://127.0.0.1:9/v1' }), ['login']);
    expect([down.code, down.err]).toEqual([
      2,
      'cannot reach the ChainPe API at http://127.0.0.1:9/v1 [API_UNREACHABLE]',
    ]);
    expect((await cli(env({ CHAINPE_API_URL: 'http://api.example/v1' }), ['login'])).err).toMatch(/must be https/);
    expect((await cli(env({ CHAINPE_API_URL: '' }), ['login'])).err).toMatch(/no ChainPe API/);
    writeFileSync(join(dir, 'credentials.json'), '{');
    expect((await cli(env(), ['logout'])).err).toMatch(/CREDENTIALS_INVALID/);
  });

  it('refuses to sign a message that is not a sign-in to this API for this key and chain', async () => {
    await cli(env(), ['keys', 'new', 'default']);
    for (const m of [
      () => 'please sign this transfer',
      (a: string) => siwe(a, { domain: 'other-site.example' }),
      (a: string) => siwe(a, { chainId: 1 }),
      () => siwe('0x000000000000000000000000000000000000dEaD'),
    ]) {
      calls = [];
      message = m;
      expect((await cli(env(), ['login'])).err).toMatch(/nothing was signed \[API_SIGN_IN\]/);
      expect(calls.map((c) => c.path)).toEqual(['/auth/nonce']);
    }
  });

  it('accepts the message format of the hosted API (recorded)', () => {
    const address = '0x000000000000000000000000000000000000dEaD';
    const recorded = `aevum.189-72-154-215.sslip.io wants you to sign in with your Ethereum account:\n${address}\n\nSign in to ChainPe on QDay Aevum.\n\nURI: https://aevum.189-72-154-215.sslip.io\nVersion: 1\nChain ID: 44005\nNonce: 70c09f248347a8ab782c3d0beedf16ce\nIssued At: 2026-12-06T19:51:58.591Z\nExpiration Time: 2026-12-06T20:01:58.591Z`;
    expect(() => checkSignInMessage(recorded, { apiUrl: HOSTED, address, chainId: 44005 })).not.toThrow();
    expect(() =>
      checkSignInMessage(recorded, { apiUrl: 'https://evil.example/v1', address, chainId: 44005 }),
    ).toThrow();
  });
});

describe('default API', () => {
  const bare = () => ({ CHAINPE_HOME: dir });
  it('flag > env > config > hosted default; empty = none; local has none', () => {
    expect(ctx(bare()).apiUrl()).toBe(HOSTED);
    expect(ctx(bare()).sdk({ withAccount: false }).api?.baseUrl).toBe(HOSTED);
    ctx(bare()).saveConfig({ apiUrl: 'https://config.example/v1' });
    expect(ctx(bare()).apiUrl()).toBe('https://config.example/v1');
    expect(ctx({ ...bare(), CHAINPE_API_URL: api }).apiUrl()).toBe(api);
    expect(ctx({ ...bare(), CHAINPE_API_URL: api }, { api: 'https://flag.example/v1' }).apiUrl()).toBe(
      'https://flag.example/v1',
    );
    ctx(bare()).saveConfig({});
    expect(ctx({ ...bare(), CHAINPE_API_URL: '' }).sdk({ withAccount: false }).api).toBeUndefined();
    const token = { CHAINPE_TOKEN_ADDRESS: `0x${'11'.repeat(20)}` };
    expect(ctx({ ...bare(), ...token, CHAINPE_NETWORK: 'local' }).apiUrl()).toBeUndefined();
    expect(ctx({ ...bare(), AEVUM_RPC_URL: 'http://127.0.0.1:8545' }).apiUrl()).toBeUndefined(); // a fork
  });

  it('--version prints a version', async () => {
    const r = await cli(env(), ['--version']);
    expect([r.code, r.out]).toEqual([0, '0.0.0-dev']);
  });
});

describe('passphrase prompt', () => {
  it('is asked when it is not in the environment; a new one twice; never without a terminal or with --json', async () => {
    const e = env();
    const { CHAINPE_KEY_PASSPHRASE: _p, ...noPass } = e;
    const answers = [PASSPHRASE, PASSPHRASE];
    const ask = vi.fn(async () => answers.shift()!);
    const c = ctx(noPass, {}, ask);
    await c.ensurePassphrase({ create: true });
    expect(c.passphrase()).toBe(PASSPHRASE);
    expect(ask).toHaveBeenCalledTimes(2);
    await expect(ctx(noPass, {}, async () => 'short').ensurePassphrase({ create: true })).rejects.toThrow(/at least 8/);
    const differs = ['one passphrase', 'another passphrase'];
    await expect(ctx(noPass, {}, async () => differs.shift()!).ensurePassphrase({ create: true })).rejects.toThrow(
      /are different/,
    );
    await expect(ctx(noPass).ensurePassphrase()).rejects.toMatchObject({ code: 'PASSPHRASE_REQUIRED' });
    await cli(e, ['keys', 'new', 'default']);
    expect((await cli(noPass, ['login'], async () => PASSPHRASE)).code).toBe(0);
    expect((await cli(noPass, ['login'], async () => 'wrong passphrase')).err).toMatch(/WRONG_PASSPHRASE/);
    expect((await cli(noPass, ['login', '--json'], async () => PASSPHRASE)).out).toMatch(/PASSPHRASE_REQUIRED/);
  });

  it('terminalAsk: default value, hidden input, Ctrl-D cancels', async () => {
    const tty = () => {
      const input = new PassThrough();
      const output = new PassThrough();
      let shown = '';
      output.on('data', (c) => (shown += String(c)));
      return { input, ask: terminalAsk(input, output), shown: () => shown };
    };
    const a = tty();
    const p = a.ask('Name', { default: 'x' });
    a.input.write('\r');
    expect(await p).toBe('x');
    expect(a.shown()).toContain('Name [x]: ');
    const b = tty();
    const q = b.ask('Passphrase', { secret: true });
    b.input.write('s3cret words\r');
    expect(await q).toBe('s3cret words');
    expect(b.shown()).toContain('Passphrase: ');
    expect(b.shown()).not.toContain('s3cret');
    const d = tty();
    const r = d.ask('Name');
    d.input.write('\x04');
    await expect(r).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
