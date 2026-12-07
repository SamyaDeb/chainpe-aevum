/**
 * smoke test: both examples run as their READMEs say, as child processes (`npm run … -w <example>`), against an isolated local
 * stack (anvil + Postgres + API + indexer + relayer + trust worker/publisher + validator). Keys live in a temporary CHAINPE_HOME
 * keystore created with the CLI (`chainpe keys new`), funded with the devkit (the README uses the local faucet). Nothing here reaches
 * Aevum testnet.
 *
 *   provider: npm run setup (register + publish research 0.5 tUSD8 escrow) → npm start (research agent + `chainpe start`) → 402 unpaid
 *   consumer: npm start (discover → trust → pay via policy session → verify → confirm → feedback) → exit 0
 *   then: EscrowReleased to the provider, the backend served exactly once, one counted feedback for the provider.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KeyStore, run } from '@chainpe-aevum/cli';
import { freePort, fundAccount, REPO_ROOT } from '@chainpe-aevum/devkit';
import { agentPaymentEscrowAbi, requireContract, toAtomic, type Hex32 } from '@chainpe-aevum/shared';
import { events, tusd8 } from '../lib/io.ts';
import { sql, startStack, type Stack } from '../lib/stack.ts';

const PROVIDER = '@chainpe-aevum/example-monetized-ai-agent';
const CONSUMER = '@chainpe-aevum/example-agent-to-agent-payment';
const PRICE = toAtomic('0.5');

let s: Stack;
let home: string;
let env: Record<string, string>;
let proxyPort: number;
let providerAddress: `0x${string}`;
const passphrase = randomBytes(16).toString('hex');
const children: ChildProcess[] = [];
const procs: Array<{ name: string; out: string[] }> = [];

interface Proc {
  child: ChildProcess;
  out: string[];
  exited: Promise<number>;
  waitFor(re: RegExp, ms: number): Promise<string>;
}

/** `npm run -s <script> -w <workspace>` from the repo root, in its own process group (killed in afterAll). */
function npmRun(workspace: string, script: string, extra: Record<string, string> = {}): Proc {
  const child = spawn('npm', ['run', '-s', script, '-w', workspace], {
    cwd: REPO_ROOT,
    env: { ...env, ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  children.push(child);
  const out: string[] = [];
  procs.push({ name: `${workspace} ${script}`, out });
  const onData = (c: Buffer) => out.push(...c.toString().split('\n').filter(Boolean));
  child.stdout!.on('data', onData);
  child.stderr!.on('data', onData);
  const exited = new Promise<number>((r) => child.on('exit', (code) => r(code ?? 1)));
  return {
    child,
    out,
    exited,
    async waitFor(re, ms) {
      const end = Date.now() + ms;
      let done = false;
      void exited.then(() => (done = true));
      for (;;) {
        const hit = out.find((l) => re.test(l));
        if (hit) return hit;
        if (done || Date.now() > end) throw new Error(`no line matching ${re} (exited: ${done}):\n${out.join('\n')}`);
        await new Promise((r) => setTimeout(r, 200));
      }
    },
  };
}

const kill = (c: ChildProcess) => {
  if (c.exitCode !== null || c.pid === undefined) return;
  try {
    process.kill(-c.pid, 'SIGTERM');
  } catch {
    c.kill('SIGTERM');
  }
};

beforeAll(async () => {
  s = await startStack();
  home = mkdtempSync(join(tmpdir(), 'chainpe-examples-'));
  // the README's `chainpe keys new <name>` (scrypt N lowered for the test only: the files are still v3 keystores)
  const quiet = { out: () => {}, err: () => {} };
  for (const name of ['provider', 'consumer-owner', 'consumer-session']) {
    const code = await run(['keys', 'new', name], {
      env: { CHAINPE_HOME: home, CHAINPE_KEY_PASSPHRASE: passphrase, CHAINPE_SCRYPT_N: '1024' },
      io: quiet,
    });
    expect(code).toBe(0);
  }
  const keys = Object.fromEntries(
    new KeyStore(join(home, 'keys')).list().map((k) => [k.name, k.address as `0x${string}`]),
  );
  providerAddress = keys.provider!;
  // the README's faucet step: 10 native to the provider, 10 native + 5 tUSD8 to the consumer owner; the session key gets nothing
  await fundAccount(s.dc, providerAddress, {});
  await fundAccount(s.dc, keys['consumer-owner']!, { tusd8: toAtomic('5') });
  proxyPort = await freePort();
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k, v]) => v !== undefined && !/^(CHAINPE_|CONSUMER_|RESEARCH_|PROVIDER_)/.test(k),
    ),
  ) as Record<string, string>;
  env = {
    ...inherited,
    // what `.chainpe-local.env` holds for `npm run stack:local`
    CHAINPE_NETWORK: 'local',
    LOCAL_RPC_URL: s.dc.rpcUrl,
    CHAINPE_DEPLOYMENT_FILE: s.dc.deploymentPath,
    CHAINPE_API_URL: s.apiUrl,
    CHAINPE_CONFIRMATIONS: String(s.dc.cfg.confirmations),
    CHAINPE_HOME: home,
    CHAINPE_KEY_PASSPHRASE: passphrase,
    CHAINPE_PROXY_PORT: String(proxyPort),
    RESEARCH_AGENT_PORT: String(await freePort()),
  };
}, 300_000);

afterAll(async () => {
  // EXAMPLES_SMOKE_VERBOSE=1 prints what the examples printed (it never contains key material)
  if (process.env.EXAMPLES_SMOKE_VERBOSE) for (const p of procs) console.log(`--- ${p.name}\n${p.out.join('\n')}`);
  children.forEach(kill);
  await Promise.all(children.map((c) => (c.exitCode === null ? new Promise((r) => c.once('exit', r)) : null)));
  await s?.stop();
  if (home) rmSync(home, { recursive: true, force: true });
});

describe('examples smoke', () => {
  let provider: Proc;
  let serviceId: Hex32;
  let providerAgentId: string;

  it('monetized-ai-agent: setup registers + publishes; start answers 402 unpaid', async () => {
    const setup = npmRun(PROVIDER, 'setup');
    const code = await setup.exited;
    expect(code, setup.out.join('\n')).toBe(0);
    serviceId = (await setup.waitFor(/^serviceId 0x/, 0)).split(' ')[1] as Hex32;
    providerAgentId = (await setup.waitFor(/^agentId \d+/, 0)).split(' ')[1]!;
    expect(serviceId).toMatch(/^0x[0-9a-f]{64}$/);

    provider = npmRun(PROVIDER, 'start');
    await provider.waitFor(/^ready: POST /, 60_000);
    const unpaid = await fetch(`http://127.0.0.1:${proxyPort}/research`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'free?' }),
    });
    expect(unpaid.status).toBe(402);
    expect(((await unpaid.json()) as { chainpe: { amountAtomic: string; serviceId: string } }).chainpe).toMatchObject({
      amountAtomic: PRICE.toString(),
      serviceId,
    });
    expect(provider.out.filter((l) => l.includes('POST /research #'))).toHaveLength(0);
  });

  it('agent-to-agent-payment: discover → trust → pay via policy → verify → confirm → feedback; escrow released, served once, feedback counted', async () => {
    const before = await tusd8(s, providerAddress);
    const consumer = npmRun(CONSUMER, 'start');
    const code = await consumer.exited;
    expect(code, consumer.out.join('\n')).toBe(0);
    const sum = JSON.parse((await consumer.waitFor(/^summary \{/, 0)).slice('summary '.length)) as {
      serviceId: string;
      providerAgentId: string;
      paymentId: Hex32;
      requestId: Hex32;
      confirmTx: Hex32;
    };
    expect(sum).toMatchObject({ serviceId, providerAgentId });
    expect(consumer.out.some((l) => /needs owner approval/.test(l))).toBe(true);

    // chain: the escrow was released (consumer confirm, reason 1) to the provider
    const esc = requireContract(s.dc.cfg, 'agentPaymentEscrow');
    const [rel] = await events<{ reason: number; amount: bigint }>(s, esc, agentPaymentEscrowAbi, 'EscrowReleased', {
      paymentId: sum.paymentId,
    });
    expect(rel!.args).toMatchObject({ reason: 1, amount: PRICE });
    expect(rel!.transactionHash).toBe(sum.confirmTx);
    expect(await tusd8(s, providerAddress)).toBe(before + PRICE);

    // the backend behind the proxy was hit exactly once
    expect(provider.out.filter((l) => l.includes('POST /research #'))).toHaveLength(1);

    // DB: one counted feedback for the provider, from the session key, bound to the request
    const fb = await s.q<{ counted: boolean; value: string; request_id: string }>(
      sql`SELECT counted, value::text, request_id FROM reputation_feedback WHERE agent_id = ${providerAgentId}`,
    );
    expect(fb).toEqual([{ counted: true, value: '90', request_id: sum.requestId }]);

    // no output line carries the keystore passphrase
    expect([...provider.out, ...consumer.out].join('\n')).not.toContain(passphrase);
  });
});
