/**
 * CLI-01..05 (snapshot tests of `--json` output, error messages), CLI-06 (proxy) and E2E-02 via the proxy, `trust show` /
 * `trust commit` (local part), on the full local stack
 * (dev chain + Postgres + indexer + API + relayer). The CLI runs in-process; all output is captured and scanned for secrets.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { createWalletClient, http, keccak256, toBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, fundAccount } from '@chainpe-aevum/devkit';
import { ChainPe } from '@chainpe-aevum/sdk';
import { toAtomic, toViemChain, trustScoreRegistryAbi, type Hex32 } from '@chainpe-aevum/shared';
import { MODEL_V1 } from '@chainpe-aevum/trust-engine';
import { TrustWorker } from '@chainpe-aevum/trust-scoring';
import { run } from '../src/cli.ts';
import { decryptKey, encryptKey, KeyStore } from '../src/keystore.ts';
import { sentence, CliError } from '../src/output.ts';
import { startStack, type Stack } from '../../sdk/test/stack.ts';

const PASSPHRASE = 'correct horse battery staple'; // test-only keystore passphrase
let s: Stack;
const transcript: string[] = [];
const secrets: string[] = [PASSPHRASE];

interface Home {
  dir: string;
  env: Record<string, string>;
}

function home(extra: Record<string, string> = {}): Home {
  const dir = mkdtempSync(join(tmpdir(), 'chainpe-cli-'));
  return {
    dir,
    env: {
      CHAINPE_HOME: dir,
      CHAINPE_NETWORK: 'local',
      LOCAL_RPC_URL: s.dc.rpcUrl,
      CHAINPE_DEPLOYMENT_FILE: s.dc.deploymentPath,
      CHAINPE_API_URL: s.apiUrl,
      CHAINPE_KEY_PASSPHRASE: PASSPHRASE,
      CHAINPE_SCRYPT_N: '1024', // fast keystores in tests; the default N = 2^17 is tested in keystore.test.ts
      ...extra,
    },
  };
}

let onProxy: ((p: NonNullable<typeof proxy>) => void) | undefined;
async function cli(h: Home, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, {
    env: h.env,
    io: { out: (x) => out.push(x), err: (x) => err.push(x) },
    ...(onProxy ? { onProxy } : {}),
  });
  transcript.push(...out, ...err);
  const text = out.join('\n');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test convenience: --json bodies are asserted field by field
  let json: Record<string, any> | null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { code, out: text, err: err.join('\n'), json };
}

/** Stable snapshot: hashes, addresses, numbers that change per run are masked. */
function mask(v: unknown): unknown {
  return JSON.parse(
    JSON.stringify(v)
      .replace(/0x[0-9a-fA-F]{64}/g, '<bytes32>')
      .replace(/0x[0-9a-fA-F]{40}/g, '<address>')
      .replace(/"(agentId|blockNumber|confirmations)":"?\d+"?/g, '"$1":"<n>"')
      .replace(/https?:\/\/127\.0\.0\.1:\d+/g, '<local>')
      .replace(/"\d{4}-\d\d-\d\dT[^"]+"/g, '"<time>"')
      .replace(/"native":"[^"]+"/g, '"native":"<n>"'),
  );
}

const unlockAccount = (h: Home, name = 'default') =>
  privateKeyToAccount(decryptKey(new KeyStore(join(h.dir, 'keys')).load(name), PASSPHRASE));

let provider: Home, consumer: Home;
let agentId: string, directId: Hex32, escrowId: Hex32;
let proxyPort: number,
  backend: Server,
  backendFail = false;
let proxy: Awaited<ReturnType<typeof import('../src/proxy.ts').startProxy>> | undefined;

beforeAll(async () => {
  s = await startStack();
  provider = home();
  consumer = home();
  proxyPort = await freePort();
  const backendPort = await freePort();
  backend = createServer((req, res) => {
    if (backendFail) return res.writeHead(500).end('backend down');
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () =>
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ answer: 'ERC-8004 adoption is growing', echo: body.length })),
    );
    return undefined;
  });
  await new Promise<void>((r) => backend.listen(backendPort, '127.0.0.1', r));
  (globalThis as { backendUrl?: string }).backendUrl = `http://127.0.0.1:${backendPort}`;
}, 600_000);

afterAll(async () => {
  await proxy?.close();
  await new Promise((r) => backend?.close(r));
  await s?.stop();
  for (const h of [provider, consumer]) if (h) rmSync(h.dir, { recursive: true, force: true });
});

describe('CLI-01 init / keys / doctor / faucet', () => {
  it('init creates an encrypted key, saves config, checks the chain, prints no key', async () => {
    const r = await cli(provider, 'init', '--json');
    expect(r.code).toBe(0);
    expect(mask(r.json)).toMatchSnapshot();
    const acct = unlockAccount(provider);
    secrets.push(decryptKey(new KeyStore(join(provider.dir, 'keys')).load('default'), PASSPHRASE));
    expect(r.json!.data.address.toLowerCase()).toBe(acct.address.toLowerCase());
    await fundAccount(s.dc, acct.address, { native: 10n ** 19n });
    provider.env.CHAINPE_API_KEY = await s.apiKeyFor(acct);
    const again = await cli(provider, 'init', '--json');
    expect(again.json!.data.created).toBe(false);
    const c = await cli(consumer, 'init', '--json');
    const cAcct = unlockAccount(consumer);
    secrets.push(decryptKey(new KeyStore(join(consumer.dir, 'keys')).load('default'), PASSPHRASE));
    await fundAccount(s.dc, cAcct.address, { native: 10n ** 18n, tusd8: 5_000_000n });
    consumer.env.CHAINPE_API_KEY = await s.apiKeyFor(cAcct);
    expect(c.code).toBe(0);
  });

  it('keys list / new / export-address never print private keys; remove needs --yes', async () => {
    expect(mask((await cli(provider, 'keys', 'new', 'wallet', '--json')).json)).toMatchSnapshot();
    expect(mask((await cli(provider, 'keys', 'list', '--json')).json)).toMatchSnapshot();
    const e = await cli(provider, 'keys', 'remove', 'wallet', '--json');
    expect([e.code, e.json!.error.code]).toEqual([1, 'CONFIRMATION_REQUIRED']);
    const help = await cli(provider, 'keys', '--help');
    expect(help.out + help.err).not.toMatch(/export-private|private-key/);
  });

  it('doctor reports chain, contracts, token, API, key', async () => {
    const r = await cli(provider, 'doctor', '--json');
    expect(r.json!.data.checks.find((c: { check: string }) => c.check === 'eth_chainId').ok).toBe(true);
    expect(r.json!.data.checks.find((c: { check: string }) => c.check === 'api health').ok).toBe(true);
  });

  it('faucet: local has none (stable error JSON, exit 1)', async () => {
    const r = await cli(provider, 'faucet', '--json');
    expect(r.code).toBe(1);
    expect(r.json).toMatchSnapshot();
  });
});

describe('CLI-02 / CLI-03 agent + service', () => {
  it('agent register → agentId (default saved), inspect shows checks', async () => {
    const r = await cli(
      provider,
      'agent',
      'register',
      '--name',
      'Atlas',
      '--description',
      'research agent',
      '--capability',
      'research.summarize',
      '--endpoint',
      `http://127.0.0.1:${proxyPort}`,
      '--json',
    );
    expect(r.code).toBe(0);
    expect(mask(r.json)).toMatchSnapshot();
    agentId = r.json!.data.agentId;
    for (let i = 0; i < 40; i++)
      if ((await cli(provider, 'agent', 'inspect', agentId, '--json')).code === 0) break;
      else await new Promise((x) => setTimeout(x, 250));
    const ins = await cli(provider, 'agent', 'inspect', agentId, '--json');
    expect(ins.json!.data.agent.checks).toMatchObject({ registered: true, walletVerified: true });
  });

  it('agent wallet set: the wallet key signs AgentWalletSet', async () => {
    const w = await cli(provider, 'keys', 'export-address', 'wallet', '--json');
    const r = await cli(
      provider,
      'agent',
      'wallet',
      'set',
      w.json!.data.address,
      '--key-of-wallet',
      'wallet',
      '--json',
    );
    expect(r.code).toBe(0);
    // switch back so payTo = the provider key (simpler for the proxy test)
    const me = await cli(provider, 'keys', 'export-address', 'default', '--json');
    expect(
      (await cli(provider, 'agent', 'wallet', 'set', me.json!.data.address, '--key-of-wallet', 'default', '--json'))
        .code,
    ).toBe(0);
  });

  it('service publish: on-chain service equals the inputs; metadata hash valid', async () => {
    const endpoint = `http://127.0.0.1:${proxyPort}/research`;
    const d = await cli(
      provider,
      'service',
      'publish',
      '--name',
      'research-direct',
      '--price',
      '0.05',
      '--category',
      'research',
      '--mode',
      'direct',
      '--endpoint',
      endpoint,
      '--json',
    );
    expect(d.code).toBe(0);
    expect(mask(d.json)).toMatchSnapshot();
    directId = d.json!.data.serviceId;
    const e = await cli(
      provider,
      'service',
      'publish',
      '--name',
      'research-escrow',
      '--price',
      '0.05',
      '--category',
      'research',
      '--mode',
      'escrow',
      '--endpoint',
      endpoint,
      '--completion',
      '2m',
      '--review',
      '1m',
      '--json',
    );
    escrowId = e.json!.data.serviceId;
    const cp = new ChainPe({ network: s.dc.cfg, rpcUrl: s.dc.rpcUrl });
    const onchain = await cp.services.getOnChain(escrowId);
    expect(onchain).toMatchObject({
      name: 'research-escrow',
      price: 50_000n,
      modes: 2,
      completionWindow: 120,
      reviewWindow: 60,
      endpoint,
      active: true,
    });
    expect(onchain.category).toBe(keccak256(toBytes('research')));
    const doc = await fetch(`${s.apiUrl}/evidence/${onchain.metadataHash}`).then((r) => r.text());
    expect(keccak256(toBytes(doc))).toBe(onchain.metadataHash);
    const bad = await cli(
      provider,
      'service',
      'publish',
      '--name',
      'x',
      '--price',
      '0.0000001',
      '--category',
      'r',
      '--endpoint',
      endpoint,
      '--json',
    );
    expect([bad.code, bad.json!.error.code]).toEqual([1, 'AMOUNT_PRECISION']);
    // later tests (pay, discover, history, the proxy) read the services through the API: wait until the indexer has them
    for (const id of [directId, escrowId]) {
      let ok = false;
      for (let i = 0; i < 40 && !ok; i++) {
        ok = (await fetch(`${s.apiUrl}/services/${id}`)).ok;
        if (!ok) await new Promise((x) => setTimeout(x, 250));
      }
      expect(ok, `service ${id} indexed`).toBe(true);
    }
  });
});

describe('CLI-06 proxy + CLI-04 pay + E2E-02', () => {
  it('chainpe start runs the proxy; unpaid → 402 with the quote', async () => {
    onProxy = (p) => (proxy = p);
    const st = await cli(
      provider,
      'start',
      '--target',
      (globalThis as { backendUrl?: string }).backendUrl!,
      '--service',
      directId,
      '--port',
      String(proxyPort),
      '--json',
    );
    onProxy = undefined;
    expect(st.code).toBe(0);
    const r = await fetch(`http://127.0.0.1:${proxyPort}/research`, { method: 'POST', body: '{}' });
    expect(r.status).toBe(402);
    const q = (await r.json()) as { chainpe: Record<string, unknown> };
    expect(mask(q)).toMatchSnapshot();
    expect(r.headers.get('x-chainpe-quote')).toBeTruthy();
    const admin = await fetch(`http://127.0.0.1:${proxyPort}/chainpe-admin/health`);
    expect(((await admin.json()) as { ok: boolean }).ok).toBe(true);
  });

  it('E2E-02: direct 0.05 via the relayer → served once → confirmService(SATISFIED) via the CLI → feedback recorded', async () => {
    const cAcct = unlockAccount(consumer);
    const cp = new ChainPe({
      network: s.dc.cfg,
      rpcUrl: s.dc.rpcUrl,
      account: cAcct,
      apiUrl: s.apiUrl,
      apiKey: consumer.env.CHAINPE_API_KEY!,
    });
    const r = await cp.request<{ answer: string }>(directId, {
      body: { question: 'ERC-8004?' },
      maxAmount: toAtomic('0.05'),
    });
    expect(r.response.status).toBe(200);
    expect(r.body.answer).toContain('ERC-8004');
    // served once: the same payment headers again → 409
    const again = await fetch(`http://127.0.0.1:${proxyPort}/research`, {
      method: 'POST',
      headers: { 'x-chainpe-request-id': r.requestId, 'x-chainpe-payment-id': r.paymentId },
      body: '{}',
    });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe('ALREADY_SERVED');
    // a foreign payment id is refused before forwarding
    const fake = await fetch(`http://127.0.0.1:${proxyPort}/research`, {
      headers: { 'x-chainpe-request-id': r.requestId, 'x-chainpe-payment-id': `0x${'ab'.repeat(32)}` },
    });
    expect(fake.status).toBe(402);
    const conf = await cli(consumer, 'request', 'confirm', r.requestId, '--json');
    expect(conf.code).toBe(0);
    for (
      let i = 0;
      i < 40 && (await cli(consumer, 'request', 'status', r.requestId, '--json')).json!.data.status !== 'confirmed';
      i++
    )
      await new Promise((x) => setTimeout(x, 250));
    const st = await cli(consumer, 'request', 'status', r.requestId, '--json');
    expect(st.json!.data).toMatchObject({ status: 'confirmed', outcome: 'satisfied', feedbackEligible: true });
    await cp.reputation.give(r.requestId, 90, 'accurate');
    let fb: Record<string, unknown> | undefined;
    for (let i = 0; i < 40 && !fb; i++) {
      fb = (
        await s.t.db.execute(
          sql`SELECT request_id, value, client, counted, rejection_reason FROM reputation_feedback WHERE request_id = ${r.requestId} AND counted`,
        )
      ).rows[0];
      if (!fb) await new Promise((x) => setTimeout(x, 250));
    }
    // the ReputationAggregator counts it (evidence level 1, client = the paying agentWallet)
    expect(fb).toMatchObject({
      request_id: r.requestId,
      value: '90',
      client: cAcct.address.toLowerCase(),
      counted: true,
    });
    // null once the fetch worker has checked the file; FILE_UNAVAILABLE (counted at × 0.5) until then
    expect([null, 'FILE_UNAVAILABLE']).toContain(fb!.rejection_reason);
    (globalThis as { e2e02?: unknown }).e2e02 = { paymentId: r.paymentId, txHash: r.txHash, requestId: r.requestId };
  });

  it('escrow via the proxy: forwards only when FUNDED, builds evidence, submitCompletion; backend 500 → no completion, retry ok', async () => {
    await proxy!.close();
    const { startProxy } = await import('../src/proxy.ts');
    const { Context } = await import('../src/context.ts');
    proxy = await startProxy({
      ctx: new Context(provider.env, { out: () => {}, err: () => {} }, {}),
      target: (globalThis as { backendUrl?: string }).backendUrl!,
      serviceId: escrowId,
      port: proxyPort,
    });
    const cp = new ChainPe({
      network: s.dc.cfg,
      rpcUrl: s.dc.rpcUrl,
      account: unlockAccount(consumer),
      apiUrl: s.apiUrl,
      apiKey: consumer.env.CHAINPE_API_KEY!,
    });
    const paid = await cp.payments.pay(escrowId, { maxAmount: toAtomic('0.05') });
    const headers = {
      'x-chainpe-request-id': paid.requestId,
      'x-chainpe-payment-id': paid.paymentId,
      'content-type': 'application/json',
    };
    backendFail = true;
    const down = await fetch(`http://127.0.0.1:${proxyPort}/research`, { method: 'POST', headers, body: '{"q":1}' });
    expect(down.status).toBe(500);
    expect(proxy!.stats.completions).toBe(0);
    backendFail = false;
    const ok = await fetch(`http://127.0.0.1:${proxyPort}/research`, { method: 'POST', headers, body: '{"q":1}' });
    expect(ok.status).toBe(200);
    const evHash = ok.headers.get('x-chainpe-evidence-hash');
    expect(evHash).toMatch(/^0x[0-9a-f]{64}$/);
    const text = await ok.text();
    const ev = (await fetch(`${s.apiUrl}/evidence/${evHash}`).then((r) => r.json())) as {
      outputHash: string;
      schema: string;
    };
    expect(ev).toMatchObject({ schema: 'chainpe.evidence.v1', outputHash: keccak256(toBytes(text)) });
    for (let i = 0; i < 40 && (await cp.requests.status(paid.requestId)).status !== 'submitted'; i++)
      await new Promise((x) => setTimeout(x, 250));
    expect((await cp.requests.status(paid.requestId)).status).toBe('submitted');
    expect(proxy!.stats.completions).toBe(1);
  });
});

describe('CLI-04 / CLI-05 pay, discover, history; error messages', () => {
  it('pay needs a confirmation; with --yes it pays through the relayer', async () => {
    const no = await cli(consumer, 'pay', agentId, '--service', 'research-direct', '--json');
    expect([no.code, no.json!.error.code]).toEqual([1, 'CONFIRMATION_REQUIRED']);
    const r = await cli(consumer, 'pay', agentId, '--service', 'research-direct', '--yes', '--json');
    expect(r.code).toBe(0);
    expect(mask(r.json)).toMatchSnapshot();
    const low = await cli(
      consumer,
      'pay',
      agentId,
      '--service',
      'research-direct',
      '--amount',
      '0.01',
      '--yes',
      '--json',
    );
    expect([low.code, low.json!.error.code]).toEqual([1, 'MAX_AMOUNT_EXCEEDED']);
  });

  it('discover and history output is stable', async () => {
    await s.t.db.execute(sql`UPDATE agent_services SET metadata_valid = true, category_slug = 'research'`); // the fetch worker's job
    const d = await cli(consumer, 'discover', 'research', '--max', '1', '--json');
    expect(d.code).toBe(0);
    expect(d.json!.data.map((x: { name: string }) => x.name).sort()).toEqual(['research-direct', 'research-escrow']);
    const h = await cli(provider, 'history', '--role', 'payee', '--json');
    expect(h.json!.data.length).toBeGreaterThanOrEqual(3);
    const text = await cli(consumer, 'discover', 'research');
    expect(text.out).toMatch(/1\. research-/);
  });

  it('errors: plain sentences with the code in brackets; exit codes 1 / 2', async () => {
    expect(sentence(new CliError('PRICE_MISMATCH', 'x'))).toBe(
      'The service price changed since the quote. Run the command again to accept the new price. [PRICE_MISMATCH]',
    );
    expect(sentence(new CliError('NO_GAS', 'x'), { faucetUrl: 'https://faucet.qday.info/en' })).toContain('[NO_GAS]');
    const offline = await cli(
      { ...consumer, env: { ...consumer.env, CHAINPE_API_URL: 'http://127.0.0.1:9/v1' } },
      'agent',
      'inspect',
      '1',
    );
    expect(offline.code).toBe(2);
    expect(offline.err).toMatch(/\[API_UNREACHABLE\]$/);
    const wrong = await cli(consumer, 'init', '--network', 'mars', '--json');
    expect(wrong.json).toMatchSnapshot();
  });
});

describe('trust show / trust commit', () => {
  let scorer: Home;
  const maskTrust = (v: unknown) =>
    JSON.parse(
      JSON.stringify(mask(v)).replace(
        /"(score|confidence|riskFlags|riskFlagsMask|gasUsed|inputBlock|band|confidenceBand)":("[^"]*"|\d+)/g,
        '"$1":"<v>"',
      ),
    );
  const registry = () => s.dc.cfg.contracts.trustScoreRegistry!;

  beforeAll(async () => {
    // the trust worker computes the score the commands read (in production: services/trust-scoring)
    const worker = new TrustWorker({
      db: s.t.db,
      chainId: s.dc.chainId,
      spec: MODEL_V1,
      trust: { neutralFunders: [], sharedHostSuffixes: [], chainpeValidators: [] },
    });
    await worker.recompute([agentId], { reason: 'test' });
    // a separate CLI key that the deployer grants SCORER_ROLE (never the deployer's or anvil's keys)
    scorer = home();
    expect((await cli(scorer, 'init', '--json')).code).toBe(0);
    secrets.push(decryptKey(new KeyStore(join(scorer.dir, 'keys')).load('default'), PASSPHRASE));
    const scorerAddress = unlockAccount(scorer).address;
    await fundAccount(s.dc, scorerAddress, { native: 10n ** 18n });
    const admin = createWalletClient({
      account: s.dc.deployer,
      chain: toViemChain(s.dc.cfg),
      transport: http(s.dc.rpcUrl),
    });
    const role = (await s.dc.publicClient.readContract({
      address: registry(),
      abi: trustScoreRegistryAbi,
      functionName: 'SCORER_ROLE',
    })) as `0x${string}`;
    const tx = await admin.writeContract({
      address: registry(),
      abi: trustScoreRegistryAbi,
      functionName: 'grantRole',
      args: [role, scorerAddress],
    });
    await s.dc.publicClient.waitForTransactionReceipt({ hash: tx });
  });
  afterAll(() => {
    if (scorer) rmSync(scorer.dir, { recursive: true, force: true });
  });

  it('show before any commit: computed score from the API, on-chain never committed', async () => {
    const r = await cli(consumer, 'trust', 'show', agentId, '--json');
    expect(r.code).toBe(0);
    expect(r.json!.data.onchain).toBeNull();
    expect(r.json!.data.computed.modelVersion).toBe(1);
    expect(maskTrust(r.json)).toMatchSnapshot();
    const text = await cli(consumer, 'trust', 'show', agentId);
    expect(text.out).toMatch(new RegExp(`^Agent #${agentId} trust \\d+/100`));
    expect(text.out).toContain('on-chain: never committed');
  });

  it('commit without SCORER_ROLE is refused before sending (NOT_SCORER, exit 1)', async () => {
    const r = await cli(consumer, 'trust', 'commit', agentId, '--json');
    expect([r.code, r.json!.error.code]).toEqual([1, 'NOT_SCORER']);
    expect(maskTrust(r.json)).toMatchSnapshot();
  });

  it('commit --dry-run simulates with the scorer key and sends nothing', async () => {
    const r = await cli(scorer, 'trust', 'commit', agentId, '--dry-run', '--json');
    expect(r.code).toBe(0);
    expect(r.json!.data).toMatchObject({ sent: false, reason: 'dry run', txHash: null });
    expect(maskTrust(r.json)).toMatchSnapshot();
    const c = (await s.dc.publicClient.readContract({
      address: registry(),
      abi: trustScoreRegistryAbi,
      functionName: 'getScore',
      args: [BigInt(agentId)],
    })) as { computedAt: bigint };
    expect(c.computedAt).toBe(0n);
  });

  it('commit sends commitScore; the registry holds exactly the API computation; a repeat sends nothing', async () => {
    const api = (await cli(consumer, 'trust', 'show', agentId, '--json')).json!.data.computed;
    const r = await cli(scorer, 'trust', 'commit', agentId, '--json');
    expect(r.code).toBe(0);
    expect(r.json!.data.sent).toBe(true);
    expect(r.json!.data.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(maskTrust(r.json)).toMatchSnapshot();
    const c = (await s.dc.publicClient.readContract({
      address: registry(),
      abi: trustScoreRegistryAbi,
      functionName: 'getScore',
      args: [BigInt(agentId)],
    })) as { score: number; confidence: number; riskFlags: number; computedAt: bigint; evidenceRoot: string };
    expect({
      score: c.score,
      confidence: c.confidence,
      riskFlags: c.riskFlags,
      computedAt: new Date(parseInt(c.computedAt.toString(), 10) * 1000).toISOString(),
      evidenceRoot: c.evidenceRoot.toLowerCase(),
    }).toEqual({
      score: api.score,
      confidence: api.confidence,
      riskFlags: api.riskFlagsMask,
      computedAt: api.computedAt,
      evidenceRoot: api.evidenceRoot.toLowerCase(),
    });
    const again = await cli(scorer, 'trust', 'commit', agentId, '--json');
    expect(again.json!.data).toMatchObject({ sent: false, reason: 'already committed', txHash: null });
  });

  it('show after the commit: in sync and fresh; --onchain works without the API', async () => {
    const r = await cli(consumer, 'trust', 'show', agentId, '--json');
    expect(r.json!.data).toMatchObject({ inSync: true, onchain: { fresh: true } });
    expect(maskTrust(r.json)).toMatchSnapshot();
    const noApi = { ...consumer, env: { ...consumer.env, CHAINPE_API_URL: '' } };
    const chainOnly = await cli(noApi, 'trust', 'show', agentId, '--onchain', '--json');
    expect(chainOnly.code).toBe(0);
    expect(chainOnly.json!.data).toMatchObject({ computed: null, inSync: null, onchain: { fresh: true } });
    const text = await cli(consumer, 'trust', 'show', agentId);
    expect(text.out).toMatch(/on-chain: \d+\/100, .* · fresh \(max age 86400 s\)$/);
  });

  it('validates input: agentId must be a decimal, --max-age an integer', async () => {
    const bad = await cli(consumer, 'trust', 'show', '12abc', '--json');
    expect([bad.code, bad.json!.error.code]).toEqual([1, 'VALIDATION_ERROR']);
    const age = await cli(consumer, 'trust', 'show', agentId, '--max-age', '-1', '--json');
    expect(age.code).toBe(1);
    const none = await cli(consumer, 'trust', 'show', '999999', '--json');
    expect(none.code).toBe(1);
    expect(none.json!.ok).toBe(false);
  });
});

describe('secret scan (CLI-SEC)', () => {
  it('no private key or passphrase ever appeared in stdout/stderr', () => {
    expect(secrets.length).toBeGreaterThanOrEqual(3);
    const all = transcript.join('\n').toLowerCase();
    for (const sec of secrets) {
      expect(all.includes(sec.toLowerCase())).toBe(false);
      if (sec.startsWith('0x')) expect(all.includes(sec.slice(2).toLowerCase())).toBe(false);
    }
    // every 64-hex string printed is a public value (tx hash, id) that the chain or API also knows: none is a key
    const printed = new Set(all.match(/[0-9a-f]{64}/g) ?? []);
    for (const sec of secrets.filter((x) => x.startsWith('0x')))
      expect(printed.has(sec.slice(2).toLowerCase())).toBe(false);
  });
});

describe('keystore', () => {
  it('round-trips with the default scrypt N = 2^17; wrong passphrase refused', () => {
    const pk = `0x${'12'.repeat(32)}` as const;
    const ks = encryptKey(pk, 'a long passphrase');
    expect(ks.crypto.kdfparams.n).toBe(131072);
    expect(JSON.stringify(ks)).not.toContain('12'.repeat(32));
    expect(decryptKey(ks, 'a long passphrase')).toBe(pk);
    expect(() => decryptKey(ks, 'wrong passphrase')).toThrow('wrong passphrase');
    expect(() => encryptKey(pk, 'short')).toThrow();
  });
});
