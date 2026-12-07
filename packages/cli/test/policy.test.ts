/**
 * on the full local stack: CLI-07 (`policy session create/revoke`, `policy approve`: the on-chain session equals the preset,
 * revocation is effective in the next block), `policy deposit/withdraw/freeze/unfreeze/evaluate/refunds claim`, `pay --via-policy`,
 * `reputation show/give`, `trust evaluate/history`; `--json` snapshots; the §6 sentences (policy cap, low trust, approval needed);
 * and a scan of every output line for the private keys (owner, session keys) and the keystore passphrase.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWalletClient, formatEther, http } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fundAccount } from '@chainpe-aevum/devkit';
import { ChainPe } from '@chainpe-aevum/sdk';
import {
  paymentPolicyAbi,
  presetConfig,
  randomBytes32,
  requireContract,
  sessionConfigToJson,
  toAtomic,
  toViemChain,
  trustScoreRegistryAbi,
  type Hex32,
} from '@chainpe-aevum/shared';
import { run } from '../src/cli.ts';
import { decryptKey, KeyStore } from '../src/keystore.ts';
import { startStack, type Stack } from '../../sdk/test/stack.ts';

const PASSPHRASE = 'policy test passphrase'; // test-only keystore passphrase
let s: Stack;
const transcript: string[] = [];
const secrets: string[] = [PASSPHRASE];
let dir: string;
let env: Record<string, string>;
let provider: ChainPe;
let providerAgent: bigint, lowAgent: bigint, ownerAgent: string;
let research: Hex32, directSvc: Hex32;

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { env, io: { out: (x) => out.push(x), err: (x) => err.push(x) } });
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

function mask(v: unknown): unknown {
  return JSON.parse(
    JSON.stringify(v)
      .replace(/0x[0-9a-fA-F]{64}/g, '<bytes32>')
      .replace(/0x[0-9a-fA-F]{40}/g, '<address>')
      .replace(/session-[0-9a-f]{8}/g, 'session-<id>')
      .replace(/"(agentId|expiry)":"\d+"/g, '"$1":"<n>"')
      .replace(/"[0-9a-f-]{36}"/g, '"<uuid>"'),
  );
}

const keyOf = (name: string) => decryptKey(new KeyStore(join(dir, 'keys')).load(name), PASSPHRASE);

async function commit(agentId: bigint, score: number, confidence: number) {
  const w = createWalletClient({ chain: toViemChain(s.dc.cfg), transport: http(s.dc.rpcUrl) });
  const now = (await s.dc.publicClient.getBlock()).timestamp;
  await s.dc.publicClient.waitForTransactionReceipt({
    hash: await w.writeContract({
      account: s.dc.scorer,
      address: requireContract(s.dc.cfg, 'trustScoreRegistry'),
      abi: trustScoreRegistryAbi,
      functionName: 'commitScore',
      args: [
        agentId,
        {
          score,
          confidence,
          riskFlags: 0,
          modelVersion: 1,
          computedAt: now,
          committedAt: 0n,
          evidenceRoot: randomBytes32(),
        },
      ],
    }),
  });
}

const wait = async (f: () => Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 250));
  }
};

beforeAll(async () => {
  s = await startStack({ keeper: true });
  dir = mkdtempSync(join(tmpdir(), 'chainpe-cli-policy-'));
  env = {
    CHAINPE_HOME: dir,
    CHAINPE_NETWORK: 'local',
    LOCAL_RPC_URL: s.dc.rpcUrl,
    CHAINPE_DEPLOYMENT_FILE: s.dc.deploymentPath,
    CHAINPE_API_URL: s.apiUrl,
    CHAINPE_KEY_PASSPHRASE: PASSPHRASE,
    CHAINPE_SCRYPT_N: '1024',
  };
  // the provider side (not under test): SDK
  const pAcct = privateKeyToAccount(generatePrivateKey());
  await fundAccount(s.dc, pAcct.address, {});
  provider = await new ChainPe({
    network: s.dc.cfg,
    rpcUrl: s.dc.rpcUrl,
    account: pAcct,
    apiUrl: s.apiUrl,
    apiKey: await s.apiKeyFor(pAcct),
  }).init();
  providerAgent = (
    await provider.agents.register({ name: 'Atlas', description: 'research', endpoint: 'http://127.0.0.1:9/x' })
  ).agentId;
  const meta = (name: string, modes: Array<'direct' | 'escrow'>) => ({
    schema: 'chainpe.service.v1',
    name,
    category: 'research',
    title: 'brief',
    description: 'brief',
    pricing: { token: 'tUSD8', amountAtomic: '500000' },
    paymentModes: modes,
  });
  research = (
    await provider.services.publish({
      name: 'research',
      price: toAtomic('0.5'),
      category: 'research',
      modes: ['escrow'],
      endpoint: 'http://127.0.0.1:9/x',
      metadata: meta('research', ['escrow']),
    })
  ).serviceId;
  directSvc = (
    await provider.services.publish({
      name: 'direct',
      price: toAtomic('0.5'),
      category: 'research',
      modes: ['direct'],
      endpoint: 'http://127.0.0.1:9/x',
      metadata: meta('direct', ['direct']),
    })
  ).serviceId;
  const low = privateKeyToAccount(generatePrivateKey());
  await fundAccount(s.dc, low.address, {});
  const lowCp = new ChainPe({ network: s.dc.cfg, rpcUrl: s.dc.rpcUrl, account: low });
  lowAgent = (
    await lowCp.agents.register({
      name: 'Low',
      description: 'x',
      endpoint: 'https://low.example',
      uri: 'https://low.example/a.json',
    })
  ).agentId;
  const cheap = (
    await lowCp.services.publish(
      {
        name: 'cheap',
        price: toAtomic('0.2'),
        category: 'research',
        modes: ['escrow'],
        endpoint: 'https://low.example/x',
      },
      lowAgent,
    )
  ).serviceId;
  await commit(providerAgent, 70, 30);
  await commit(lowAgent, 35, 80);
  // off-chain trust computations exist too (trust worker), so `trust evaluate/history` and the approval summary have a report
  const { TrustWorker } = await import('@chainpe-aevum/trust-scoring');
  const { MODEL_V1 } = await import('@chainpe-aevum/trust-engine');
  await new Promise((r) => setTimeout(r, 1500));
  await new TrustWorker({
    db: s.t.db,
    chainId: s.dc.chainId,
    spec: MODEL_V1,
    trust: { neutralFunders: [], sharedHostSuffixes: [], chainpeValidators: [] },
  }).recompute();
  // the owner: CLI init + funds + API key + its ERC-8004 agent (the payer agent of its sessions)
  const init = await cli('init', '--json');
  expect(init.code).toBe(0);
  const owner = privateKeyToAccount(keyOf('default'));
  secrets.push(keyOf('default'));
  await fundAccount(s.dc, owner.address, { native: 10n ** 19n, tusd8: 3_000_000n });
  env.CHAINPE_API_KEY = await s.apiKeyFor(owner);
  const reg = await cli(
    'agent',
    'register',
    '--name',
    'Consumer A',
    '--description',
    'buys research',
    '--endpoint',
    'https://a.example',
    '--json',
  );
  expect(reg.code).toBe(0);
  ownerAgent = String(reg.json!.data.agentId);
  await wait(async () => !!(await provider.services.get(directSvc).catch(() => null)));
  await wait(async () => !!(await provider.services.get(cheap).catch(() => null)));
}, 600_000);

afterAll(async () => {
  await s?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('CLI-07 policy', () => {
  let sessionName: string;
  let sessionKey: string;
  let custom: string;

  it('policy deposit (EIP-3009, one tx) → vault balance', async () => {
    const r = await cli('policy', 'deposit', '2', '--json');
    expect(r.code).toBe(0);
    expect(mask(r.json)).toMatchSnapshot();
    expect(r.json!.data.balanceAtomic).toBe('2000000');
  });

  it('policy session create --preset standard: key generated + stored here, on-chain session = the preset, feedback gas sent', async () => {
    const r = await cli(
      'policy',
      'session',
      'create',
      '--agent',
      ownerAgent,
      '--preset',
      'standard',
      '--max-tx',
      '1',
      '--daily',
      '1',
      '--total',
      '5',
      '--expires',
      '7d',
      '--json',
    );
    expect(r.code, r.err).toBe(0);
    expect(mask(r.json)).toMatchSnapshot();
    sessionKey = r.json!.data.sessionKey;
    sessionName = r.json!.data.keyName;
    secrets.push(keyOf(sessionName));
    expect(privateKeyToAccount(keyOf(sessionName)).address.toLowerCase()).toBe(sessionKey.toLowerCase());
    const onchain = (await s.dc.publicClient.readContract({
      address: requireContract(s.dc.cfg, 'paymentPolicy'),
      abi: paymentPolicyAbi,
      functionName: 'getSession',
      args: [sessionKey],
    })) as { cfg: Record<string, unknown>; active: boolean };
    const want = presetConfig('standard', {
      agentId: BigInt(ownerAgent),
      maxPerTx: 1_000_000n,
      dailyCap: 1_000_000n,
      totalCap: 5_000_000n,
      expiry: BigInt(r.json!.data.config.expiry),
    });
    expect(sessionConfigToJson(onchain.cfg as never)).toEqual(sessionConfigToJson(want));
    expect(r.json!.data.config).toEqual(sessionConfigToJson(want));
    expect(formatEther(await s.dc.publicClient.getBalance({ address: sessionKey as `0x${string}` }))).toBe('0.05');
    const keys = await cli('keys', 'list', '--json');
    expect(keys.json!.data.map((k: { name: string }) => k.name)).toContain(sessionName);
  });

  it('session list / show', async () => {
    await wait(async () => ((await cli('policy', 'session', 'list', '--json')).json?.data?.data?.length ?? 0) === 1);
    const l = await cli('policy', 'session', 'list', '--json');
    expect(l.json!.data).toMatchObject({ balanceAtomic: '2000000', frozen: false });
    const sh = await cli('policy', 'session', 'show', sessionName);
    expect(sh.out).toMatch(/· active · today 1 tUSD8 left · total 5 tUSD8 left · min trust 40$/);
  });

  it('§6 low trust: policy evaluate names the reason in plain words', async () => {
    const r = await cli(
      'policy',
      'evaluate',
      '--session',
      sessionName,
      '--agent',
      lowAgent.toString(),
      '--amount',
      '0.2',
    );
    expect(r.code).toBe(0);
    expect(r.out).toBe(
      `Agent #${lowAgent} has trust 35/100. Your policy blocks payees under 40. See 'chainpe trust evaluate ${lowAgent}'. [TrustScoreTooLow]`,
    );
    const ok = await cli(
      'policy',
      'evaluate',
      '--session',
      sessionName,
      '--agent',
      providerAgent.toString(),
      '--amount',
      '0.5',
      '--service',
      research,
    );
    expect(ok.out).toMatch(
      /^allowed with owner approval \(reduced tier\): This payment needs owner approval \(0\.50 tUSD8 to a payee with confidence 30\)/,
    );
  });

  it('§6 approval needed: pay --via-policy stops with the sentence and the intent id; policy approve signs; the relayer pays', async () => {
    const r = await cli(
      'pay',
      providerAgent.toString(),
      '--service',
      research,
      '--via-policy',
      '--session',
      sessionName,
      '--yes',
    );
    expect(r.code).toBe(1);
    const m = /run 'chainpe policy approve ([0-9a-f-]{36})' on the owner's machine\. \[OWNER_APPROVAL_REQUIRED\]$/.exec(
      r.err,
    );
    expect(r.err).toMatch(
      /^This payment needs owner approval \(0\.50 tUSD8 to a payee with confidence 30\)\. Approval request sent; approve in the dashboard or run 'chainpe policy approve /,
    );
    const intentId = m![1]!;
    const noYes = await cli('policy', 'approve', intentId);
    expect(noYes.code).toBe(1);
    expect(noYes.err).toMatch(
      /^pay 0\.5 tUSD8 to agent #\d+ \(trust \d+\/100, confidence \d+\) in escrow mode: pass --yes to approve \[CONFIRMATION_REQUIRED\]$/,
    );
    const a = await cli('policy', 'approve', intentId, '--yes', '--json');
    expect(a.code, a.err).toBe(0);
    expect(mask(a.json)).toMatchSnapshot();
    await wait(async () => {
      const i = await fetch(`${s.apiUrl}/payments/intents/${intentId}`, {
        headers: { authorization: `Bearer ${env.CHAINPE_API_KEY}` },
      });
      return ['included', 'confirmed'].includes(((await i.json()) as { status: string }).status);
    });
  });

  it('§6 policy cap: a custom session with daily 0.5 pays direct once (gasless), then OverDailyCap before anything is signed', async () => {
    const c = await cli(
      'policy',
      'session',
      'create',
      '--agent',
      ownerAgent,
      '--preset',
      'custom',
      '--max-tx',
      '0.5',
      '--daily',
      '0.5',
      '--total',
      '1',
      '--feedback-gas',
      '0',
      '--name',
      'custom-1',
      '--json',
    );
    expect(c.code, c.err).toBe(0);
    custom = c.json!.data.sessionKey;
    secrets.push(keyOf('custom-1'));
    const p = await cli(
      'pay',
      providerAgent.toString(),
      '--service',
      directSvc,
      '--via-policy',
      '--session',
      'custom-1',
      '--yes',
      '--json',
    );
    expect(p.code, p.err).toBe(0);
    expect(p.json!.data).toMatchObject({ mode: 'direct', finality: 'confirmed', amountAtomic: '500000' });
    const again = await cli(
      'pay',
      providerAgent.toString(),
      '--service',
      directSvc,
      '--via-policy',
      '--session',
      'custom-1',
      '--yes',
    );
    expect(again.code).toBe(1);
    expect(again.err).toBe(
      "Payment blocked by your policy: this would exceed the daily limit (spent 0.50 of 0.50 tUSD8 today). Raise it with 'chainpe policy session update' or wait until 00:00 UTC. [OverDailyCap]",
    );
    const json = await cli(
      'pay',
      providerAgent.toString(),
      '--service',
      directSvc,
      '--via-policy',
      '--session',
      'custom-1',
      '--yes',
      '--json',
    );
    expect(json.json).toMatchObject({ ok: false, error: { code: 'OverDailyCap' } });
  });

  it('revoke is effective in the next block (SessionInactive); freeze / unfreeze; refunds claim with nothing to claim', async () => {
    const rv = await cli('policy', 'session', 'revoke', 'custom-1', '--json');
    expect(rv.code).toBe(0);
    expect(mask(rv.json)).toMatchSnapshot();
    const after = await cli(
      'policy',
      'evaluate',
      '--session',
      'custom-1',
      '--agent',
      providerAgent.toString(),
      '--amount',
      '0.5',
      '--service',
      directSvc,
    );
    expect(after.out).toBe(
      "This session key was revoked. Create a new session with 'chainpe policy session create'. [SessionInactive]",
    );
    expect((await cli('policy', 'freeze')).out).toMatch(
      /^✓ all your sessions are frozen \(withdrawals still work\) · tx /,
    );
    const frozen = await cli(
      'policy',
      'evaluate',
      '--session',
      sessionName,
      '--agent',
      providerAgent.toString(),
      '--amount',
      '0.5',
      '--service',
      research,
    );
    expect(frozen.out).toMatch(/\[OwnerFrozen\]$/);
    expect((await cli('policy', 'unfreeze')).code).toBe(0);
    const pid = (await cli('history', '--role', 'payer', '--json')).json!.data[0].paymentId as string;
    const nothing = await cli('policy', 'refunds', 'claim', pid);
    expect(nothing.code).toBe(1);
    expect(nothing.err).toMatch(/\[NothingToClaim\]$/);
    void custom;
  });

  it('reputation show, trust evaluate (with the session decision), trust history', async () => {
    const rep = await cli('reputation', 'show', providerAgent.toString(), '--all', '--json');
    expect(rep.code).toBe(0);
    expect(rep.json!.data.summary).toMatchObject({ total: 0, counted: 0 });
    const ev = await cli('trust', 'evaluate', lowAgent.toString(), '--amount', '0.2', '--session', sessionName);
    expect(ev.code, ev.err).toBe(0);
    expect(ev.out).toMatch(/^Agent #\d+ trust \d+\/100 \(\w+\), confidence \d+ · model v1/);
    expect(ev.out.split('\n').pop()).toBe(
      `your session: Agent #${lowAgent} has trust 35/100. Your policy blocks payees under 40. See 'chainpe trust evaluate ${lowAgent}'. [TrustScoreTooLow]`,
    );
    const hist = await cli('trust', 'history', providerAgent.toString(), '--json');
    expect(hist.code, hist.err).toBe(0);
    expect(hist.json!.data.data.length).toBeGreaterThan(0);
  });

  it('withdraw all; no private key or passphrase in any output', async () => {
    const w = await cli('policy', 'withdraw', 'all', '--json');
    expect(w.code).toBe(0);
    expect(w.json!.data.balanceAtomic).toBe('0');
    const all = transcript.join('\n').toLowerCase();
    for (const sec of secrets) {
      expect(all).not.toContain(sec.toLowerCase());
      if (sec.startsWith('0x')) expect(all).not.toContain(sec.slice(2).toLowerCase());
    }
  });
});
