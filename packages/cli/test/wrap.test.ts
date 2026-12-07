/**
 * `chainpe wrap`: the whole command with a fake chain + API (in memory), a fake sign-in and a fake proxy. No network. The fakes keep
 * state between runs like the chain does, so "run it again" is tested for every place it can stop.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keccak256, toBytes } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChainPe, ServiceInput } from '@chainpe-aevum/sdk';
import { getNetwork } from '@chainpe-aevum/shared';
import { run } from '../src/cli.ts';
import type { Io } from '../src/output.ts';
import { computeServiceId, defaultName, publicEndpoint, wrapDeps, type WrapDeps } from '../src/wrap.ts';

const PASSPHRASE = 'correct horse battery staple'; // test-only keystore passphrase
const API = 'https://api.test/v1';
const TARGET = 'http://127.0.0.1:3000/summarize';
const PUBLIC = 'https://tunnel.example';
const FLAGS = ['--public-url', PUBLIC, '--price', '0.01', '--category', 'summarization'];
const cardHash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

let dir: string;
let env: Record<string, string>;
let chain: ReturnType<typeof newChain>;

/** agents, services, stored cards and a list of every transaction */
function newChain() {
  return {
    owner: new Map<bigint, string>(),
    uri: new Map<bigint, string>(),
    cards: new Map<string, { registrations: Array<{ agentId: number }> }>(),
    services: new Map<string, Record<string, unknown>>(),
    gas: 10n ** 18n,
    txs: [] as string[],
    failOn: '',
    signIns: 0,
    reaches: true,
    portFree: true,
    indexed: true,
  };
}

function tx(name: string) {
  if (chain.failOn === name) throw new Error(`${name} failed`);
  chain.txs.push(name);
  return `0x${chain.txs.length.toString(16).padStart(64, '0')}`;
}

function fakeSdk(ctx: Parameters<WrapDeps['sdk']>[0], withAccount: boolean): ChainPe {
  const me = withAccount ? ctx.account().address : undefined;
  const setCard = (id: bigint, names: number) => {
    const h = cardHash(chain.cards.size + 1);
    chain.cards.set(h, { registrations: [{ agentId: names }] });
    chain.uri.set(id, `${API}/evidence/${h}`);
  };
  const put = (id: string, agentId: bigint, s: ServiceInput) =>
    chain.services.set(id, {
      agentId,
      name: s.name,
      price: s.price,
      category: keccak256(toBytes(s.category)),
      modes: (s.modes.includes('direct') ? 1 : 0) | (s.modes.includes('escrow') ? 2 : 0),
      endpoint: s.endpoint,
      completionWindow: s.completionWindowS,
      reviewWindow: s.reviewWindowS,
      requiredValidator: s.validator ?? `0x${'00'.repeat(20)}`,
      minValidationScore: s.minValidationScore ?? 0,
      active: true,
      metadata: s.metadata,
    });
  const cp = {
    cfg: getNetwork('aevum-testnet', { env: {} }),
    agentId: ctx.config().agentId ? BigInt(ctx.config().agentId!) : undefined,
    init: vi.fn(async () => cp),
    publicClient: {
      getBalance: async () => chain.gas,
      readContract: async (c: { functionName: string; args: [bigint] }) => {
        const m = c.functionName === 'ownerOf' ? chain.owner : chain.uri;
        if (!m.has(c.args[0])) throw new Error('execution reverted: ERC721NonexistentToken');
        return m.get(c.args[0]);
      },
    },
    requireApi: () => ({
      get: async (path: string) => {
        if (path.startsWith('/evidence/')) return chain.cards.get(path.slice(10));
        const who = path.split('owner=')[1]!.toLowerCase();
        return {
          data: chain.indexed
            ? [...chain.owner].filter(([, o]) => o.toLowerCase() === who).map(([id]) => ({ agentId: id.toString() }))
            : [],
        };
      },
    }),
    agents: {
      register: async () => {
        const t = tx('register');
        const id = BigInt(chain.owner.size + 12);
        chain.owner.set(id, me!);
        setCard(id, 0);
        cp.agentId ??= id;
        await cp.agents.updateCard(id);
        return { agentId: id, txHash: t };
      },
      updateCard: async (id: bigint) => {
        const t = tx('setAgentURI');
        setCard(id, parseInt(id.toString(), 10));
        return { uri: chain.uri.get(id), txHash: t };
      },
    },
    services: {
      getOnChain: async (id: string) => chain.services.get(id) ?? { name: '', active: false },
      get: async () => ({ category: 'from-index' }),
      publish: async (s: ServiceInput, agentId: bigint) => {
        const t = tx('publish');
        put(computeServiceId(agentId, s.name), agentId, s);
        return { txHash: t };
      },
      update: async (id: string, s: ServiceInput) => {
        const t = tx('update');
        put(id, chain.services.get(id)!.agentId as bigint, s);
        return t;
      },
      setActive: async (id: string, active: boolean) => {
        const t = tx('setActive');
        chain.services.get(id)!.active = active;
        return t;
      },
    },
  };
  return cp as unknown as ChainPe;
}

async function wrap(args: string[], o: { ask?: Io['ask']; url?: string } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const proxies: Array<Record<string, unknown>> = [];
  const code = await run(['wrap', o.url ?? TARGET, ...args], {
    env,
    io: { out: (x) => out.push(x), err: (x) => err.push(x), ask: o.ask },
    onProxy: () => {},
    wrapDeps: {
      sdk: fakeSdk,
      mintApiKey: async () => {
        chain.signIns++;
        return 'cpk_secretse_cret';
      },
      startProxy: (async (p: Record<string, unknown>) => {
        proxies.push(p);
        return { url: `http://127.0.0.1:${String(p.port)}` };
      }) as never,
      portFree: async () => chain.portFree,
      reaches: async () => chain.reaches,
    },
  });
  expect(out.join() + err.join()).not.toContain('cpk_secret');
  return { code, out: out.join('\n'), err: err.join('\n'), proxies };
}
const config = () => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as Record<string, unknown>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'chainpe-wrap-'));
  chain = newChain();
  env = { CHAINPE_HOME: dir, CHAINPE_API_URL: API, CHAINPE_KEY_PASSPHRASE: PASSPHRASE, CHAINPE_SCRYPT_N: '1024' };
  vi.stubGlobal('fetch', () => {
    throw new Error('the test must not use the network');
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe('wrap: first run', () => {
  it('creates the key, signs in, registers, publishes and starts the proxy', async () => {
    const r = await wrap([...FLAGS, '--yes']);
    expect(r.err).toContain('registered agent #12');
    expect(r.code).toBe(0);
    expect(chain.txs).toEqual(['register', 'setAgentURI', 'publish']);
    const id = computeServiceId(12n, 'summarize');
    expect(chain.services.get(id)).toMatchObject({
      name: 'summarize',
      price: 10_000n,
      endpoint: `${PUBLIC}/summarize`,
      modes: 2,
      completionWindow: 600,
      reviewWindow: 120,
      metadata: { schema: 'chainpe.service.v1', category: 'summarization', description: 'summarize API' },
    });
    expect(r.proxies).toMatchObject([{ target: TARGET, serviceId: id, port: 4402, host: '127.0.0.1' }]);
    expect(r.out).toContain('0.01 tUSD8 per call');
    expect(r.out).toContain(`${PUBLIC}/summarize leads to this proxy`);
    expect(config()).toMatchObject({ agentId: '12', key: 'default', network: 'aevum-testnet' });
  });

  it('asks plain questions for everything that is missing, then confirms', async () => {
    const { CHAINPE_KEY_PASSPHRASE: _p, ...rest } = env;
    env = rest;
    const asked: string[] = [];
    const answer = (q: string, d?: string) =>
      /passphrase|again/.test(q)
        ? PASSPHRASE
        : /^Price/.test(q)
          ? '0.02'
          : /^Category/.test(q)
            ? 'research'
            : /^Public/.test(q)
              ? PUBLIC
              : d!;
    const r = await wrap([], { ask: async (q, o) => (asked.push(q), answer(q, o?.default)) });
    expect(r.code).toBe(0);
    expect(asked.map((q) => q.split(' ')[0])).toEqual([
      'Short',
      'Price',
      'Public',
      'Category',
      'One',
      '1.',
      'Choose',
      'Type',
    ]);
    expect(asked[2]).toContain('must lead to the proxy on port 4402');
    expect(chain.services.get(computeServiceId(12n, 'summarize'))).toMatchObject({ price: 20_000n });
  });

  it('answering no sends nothing and creates no key', async () => {
    const r = await wrap(FLAGS, { ask: async (q, o) => (q.startsWith('1.') ? 'no' : o!.default!) });
    expect([r.code, r.err]).toEqual([1, 'nothing was sent [CANCELLED]']);
    expect([chain.txs.length, existsSync(join(dir, 'keys'))]).toEqual([0, false]);
  });

  it('without a terminal: names the missing flags, and needs --yes to send', async () => {
    expect((await wrap(['--price', '0.01'])).err).toMatch(/please also pass --public-url, --category/);
    const r = await wrap(FLAGS);
    expect(r.err).toMatch(/pass --yes, or look first with --dry-run \[CONFIRMATION_REQUIRED\]/);
    expect([chain.txs.length, existsSync(join(dir, 'keys'))]).toEqual([0, false]);
  });

  it('warns when the public address does not reach the proxy', async () => {
    chain.reaches = false;
    const r = await wrap([...FLAGS, '--yes']);
    expect(r.out).toMatch(/does not answer with this proxy's payment request yet/);
    expect(r.out).toMatch(/IMPORTANT: https:\/\/tunnel\.example\/summarize must lead to the proxy on port 4402/);
  });
});

describe('wrap --dry-run', () => {
  it('prints the plan and what is missing; creates, signs, asks and saves nothing', async () => {
    const ask = vi.fn();
    const r = await wrap(['--dry-run'], { url: 'https://example.com', ask });
    expect(r.code).toBe(0);
    expect(r.out).toMatchSnapshot();
    expect(ask).not.toHaveBeenCalled();
    expect([chain.txs, chain.signIns, r.proxies, existsSync(join(dir, 'config.json'))]).toEqual([[], 0, [], false]);
    expect(existsSync(join(dir, 'keys'))).toBe(false);
  });

  it('--json is stable, and after a real run everything is reused', async () => {
    await wrap([...FLAGS, '--yes']);
    const before = chain.txs.length;
    const r = await wrap(['--dry-run', '--json']);
    const d = JSON.parse(r.out).data as { dryRun: boolean; missing: string[]; steps: Array<Record<string, unknown>> };
    expect([d.dryRun, d.missing]).toEqual([true, []]);
    expect(d.steps.map((s) => [s.step, s.action, s.tx])).toEqual([
      ['key', 'reuse', false],
      ['sign-in', 'reuse', false],
      ['agent', 'reuse', false],
      ['service', 'reuse', false],
      ['proxy', 'start', false],
    ]);
    expect(chain.txs.length).toBe(before);
  });
});

describe('wrap: run it again', () => {
  it('a second run needs no flags and no --yes, sends nothing, starts the same service', async () => {
    await wrap([...FLAGS, '--yes']);
    const n = chain.txs.length;
    const r = await wrap([]);
    expect([r.code, chain.txs.length, chain.signIns]).toEqual([0, n, 1]);
    expect(r.proxies[0]!.serviceId).toBe(computeServiceId(12n, 'summarize'));
  });

  it('no gas: keeps the key, shows the address and the faucet; continues after the faucet', async () => {
    chain.gas = 0n;
    const r = await wrap([...FLAGS, '--yes']);
    expect(r.code).toBe(1);
    const key = JSON.parse(readFileSync(join(dir, 'keys/default.json'), 'utf8')) as { address: string };
    expect(r.err.toLowerCase()).toContain(`your address is 0x${key.address}`);
    expect(r.err).toMatch(/https:\/\/faucet\.qday\.info.*run this again\. \[NO_GAS\]/);
    expect([chain.txs, chain.signIns]).toEqual([[], 0]);
    chain.gas = 1n;
    expect((await wrap([...FLAGS, '--yes'])).code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'keys/default.json'), 'utf8')).address).toBe(key.address);
  });

  it('stopped between the two registration transactions: finishes the card, does not register twice', async () => {
    chain.failOn = 'setAgentURI';
    const r = await wrap([...FLAGS, '--yes']);
    expect(r.err).toMatch(/Run the same command again/);
    expect([chain.txs, config().agentId]).toEqual([['register'], '12']);
    chain.failOn = '';
    expect((await wrap([...FLAGS, '--yes'])).code).toBe(0);
    expect(chain.txs).toEqual(['register', 'setAgentURI', 'publish']);
  });

  it('stopped before publishing: only publishes', async () => {
    chain.failOn = 'publish';
    await wrap([...FLAGS, '--yes']);
    chain.failOn = '';
    await wrap([...FLAGS, '--yes']);
    expect(chain.txs).toEqual(['register', 'setAgentURI', 'publish']);
  });

  it('lost config: finds the agent of this key through the API', async () => {
    await wrap([...FLAGS, '--yes']);
    writeFileSync(join(dir, 'config.json'), '{}');
    const r = await wrap([]);
    expect([r.code, chain.txs.length]).toEqual([0, 3]);
    expect(config().agentId).toBe('12');
  });

  it("a saved agent that belongs to another key is not used, and the new agent's number is saved", async () => {
    chain.owner.set(3n, '0x000000000000000000000000000000000000dEaD');
    writeFileSync(join(dir, 'config.json'), '{"agentId":"3"}');
    await run(['keys', 'new', 'default'], { env, io: { out() {}, err() {} } });
    expect((await wrap([...FLAGS, '--yes'])).code).toBe(0);
    expect([chain.txs[0], config().agentId]).toEqual(['register', '13']);
  });

  it('several agents: asks to choose with --agent; someone else’s agent is refused', async () => {
    await wrap([...FLAGS, '--yes']);
    chain.owner.set(40n, chain.owner.get(12n)!);
    chain.uri.set(40n, 'ipfs://own-card');
    chain.owner.set(41n, '0x000000000000000000000000000000000000dEaD');
    writeFileSync(join(dir, 'config.json'), '{}');
    expect((await wrap([])).err).toMatch(/several agents \(#12, #40\): choose one with --agent/);
    expect((await wrap(['--agent', '41'])).err).toMatch(/agent #41 does not belong to your key/);
    expect((await wrap([...FLAGS, '--agent', '40', '--yes'])).code).toBe(0);
    expect(chain.txs).toEqual(['register', 'setAgentURI', 'publish', 'publish']); // a card hosted elsewhere is left alone
  });

  it('new price or address: one update, the rest (windows, validator) stays', async () => {
    await wrap([...FLAGS, '--yes', '--completion', '5m']);
    const id = computeServiceId(12n, 'summarize');
    chain.services.get(id)!.requiredValidator = `0x${'ab'.repeat(20)}`;
    chain.services.get(id)!.minValidationScore = 70;
    const r = await wrap(['--price', '0.02', '--public-url', 'https://new.example', '--yes']);
    expect(r.code).toBe(0);
    expect(chain.txs.slice(3)).toEqual(['update']);
    expect(chain.services.get(id)).toMatchObject({
      price: 20_000n,
      endpoint: 'https://new.example/summarize',
      completionWindow: 300,
      requiredValidator: `0x${'ab'.repeat(20)}`,
      minValidationScore: 70,
      category: keccak256(toBytes('summarization')),
    });
  });

  it('a paused service is switched on again', async () => {
    await wrap([...FLAGS, '--yes']);
    chain.services.get(computeServiceId(12n, 'summarize'))!.active = false;
    expect((await wrap([])).err).toMatch(/CONFIRMATION_REQUIRED/);
    await wrap(['--yes']);
    expect(chain.txs.slice(3)).toEqual(['setActive']);
  });
});

describe('wrap: what it refuses, in plain words', () => {
  it.each([
    ['not a url', [], /is not a web address/],
    ['ftp://x.example', [], /must start with https/],
    ['https://user:pw@x.example', [], /must not contain a user name, password/],
    ['https://x.example/?key=1', [], /published on chain/],
    [TARGET, ['--public-url', 'http://tunnel.example'], /--public-url must start with https/],
    [TARGET, ['--public-url', 'https://localhost:4402'], /this computer only/],
    ['https://x.example/a', ['--public-url', 'https://x.example'], /buyers would skip the payment/],
    [TARGET, ['--public-url', `https://x.example/${'a'.repeat(300)}`], /too long/],
    [TARGET, ['--name', 'My API'], /the name "My API" may contain only/],
    [TARGET, ['--price', '0'], /more than 0/],
    [TARGET, ['--price', '0.0000001'], /AMOUNT_PRECISION/],
    [TARGET, ['--mode', 'free'], /--mode escrow\|direct\|both/],
    [TARGET, ['--port', '99999'], /--port must be 1\.\.65535/],
    [TARGET, ['--agent', '3'], /--agent needs the key/],
  ])('%s %j', async (url, args, message) => {
    const r = await wrap([...args, '--dry-run'], { url });
    expect(r.err).toMatch(message);
    expect(r.code).toBe(1);
  });

  it('a busy port is reported before anything is asked or sent', async () => {
    chain.portFree = false;
    const ask = vi.fn();
    const r = await wrap([], { ask });
    expect(ask).not.toHaveBeenCalled();
    expect(r.err).toMatch(/port 4402 is already used.*\[PORT_IN_USE\]/);
    expect([chain.txs, existsSync(join(dir, 'keys'))]).toEqual([[], false]);
  });

  it('no API: says so', async () => {
    env.CHAINPE_API_URL = '';
    expect((await wrap(['--dry-run'])).err).toMatch(/wrap needs the ChainPe API/);
  });
});

describe('helpers', () => {
  it('defaultName', () => {
    const n = (u: string) => defaultName(new URL(u));
    expect(n('https://api.example.com/v1/Summarize_It/')).toBe('summarize-it');
    expect(n('https://example.com')).toBe('example-com');
    expect(n('http://localhost:3000')).toBe('my-api');
    expect(n('https://example.com/%F0%9F')).toMatch(/^[a-z0-9-]+$/);
  });

  it('publicEndpoint: adds the path once, http and localhost only on the local chain', () => {
    const t = new URL('http://127.0.0.1:3000/a/b');
    expect(publicEndpoint('https://x.example/', t, false)).toBe('https://x.example/a/b');
    expect(publicEndpoint('https://x.example/a/b', t, false)).toBe('https://x.example/a/b');
    expect(publicEndpoint('http://127.0.0.1:4402', t, true)).toBe('http://127.0.0.1:4402/a/b');
    expect(publicEndpoint('https://x.example/', new URL('http://127.0.0.1:3000'), false)).toBe('https://x.example');
  });

  it('computeServiceId equals the contract (a published service on Aevum: agent 3, "summarize")', () => {
    expect(computeServiceId(3n, 'summarize')).toBe(
      '0x4776747473f2f81473e09327f61b84e158ad1245377fa3821f85c60e79b3dff5',
    );
  });

  it('portFree', async () => {
    const s = createServer();
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const { port } = s.address() as { port: number };
    expect(await wrapDeps.portFree(port, '127.0.0.1')).toBe(false);
    await new Promise((r) => s.close(r));
    expect(await wrapDeps.portFree(port, '127.0.0.1')).toBe(true);
  });

  it('reaches: only a 402 counts', async () => {
    for (const [status, ok] of [
      [402, true],
      [200, false],
    ] as const) {
      vi.stubGlobal('fetch', async () => new Response(null, { status }));
      expect(await wrapDeps.reaches('https://x.example')).toBe(ok);
    }
    vi.stubGlobal('fetch', async () => Promise.reject(new Error('down')));
    expect(await wrapDeps.reaches('https://x.example')).toBe(false);
  });
});
