/**
 * E2E-04 on the full local stack (dev chain + API + indexer + relayer + keeper): output hash mismatch → dispute → ruling.
 *   1. The provider's backend returns a different body than the committed evidence; the SDK (consumer, EOA) auto-disputes
 *      (HASH_MISMATCH reason file + `dispute` tx).
 *   2. Both sides add statements (POST /disputes/{id}/evidence); a stranger is refused (NOT_A_PARTY).
 *   3. The dispute desk: `chainpe admin dispute list` / `show` (every document re-fetched and hash-checked; a tampered entry is
 *      flagged) / `resolve` (no --yes → CONFIRMATION_REQUIRED; a key without ARBITER_ROLE → NOT_ARBITER; --dry-run sends nothing;
 *      the arbiter rules 10000 → full refund, ruling stored + audit_log, DisputeResolved indexed; a second ruling → DISPUTE_CLOSED).
 *   4. The trust worker recomputes B: its dispute (X) and service-success (S) components fall.
 * Output never contains the arbiter's private key.
 */
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { createWalletClient, http, keccak256, toBytes, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, fundAccount } from '@chainpe-aevum/devkit';
import { ChainPe } from '@chainpe-aevum/sdk';
import {
  agentPaymentEscrowAbi,
  fiatTokenAbi,
  requireContract,
  toAtomic,
  toViemChain,
  type Hex32,
} from '@chainpe-aevum/shared';
import { MODEL_V1 } from '@chainpe-aevum/trust-engine';
import { TrustWorker } from '@chainpe-aevum/trust-scoring';
import { run } from '../src/cli.ts';
import { ARBITER_ROLE } from '../src/admin.ts';
import { startStack, type Stack } from '../../sdk/test/stack.ts';

let s: Stack;
let server: Server;
let provider: ChainPe, consumer: ChainPe, stranger: ChainPe;
let worker: TrustWorker;
let providerAgent: bigint, research: Hex32;
let paymentId: Hex32, requestId: Hex32;
let env: Record<string, string>;
const arbiterKey = generatePrivateKey(); // test-only: generated at runtime, kept in memory
const arbiter = privateKeyToAccount(arbiterKey);
const outsiderKey = generatePrivateKey();
const transcript: string[] = [];
const served = new Set<string>();

async function cli(e: Record<string, string>, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { env: e, io: { out: (x) => out.push(x), err: (x) => err.push(x) } });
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

const wait = async (f: () => Promise<boolean>, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 250));
  }
};
const usd = (a: Address) =>
  s.dc.publicClient.readContract({
    address: s.dc.cfg.paymentTokens[0]!.address,
    abi: fiatTokenAbi,
    functionName: 'balanceOf',
    args: [a],
  }) as Promise<bigint>;
const components = async () =>
  (
    (
      await s.t.db.execute(
        sql`SELECT components FROM trust_scores WHERE agent_id = ${providerAgent.toString()} AND model_version = 1`,
      )
    ).rows[0] as { components: Record<string, number> }
  ).components;

beforeAll(async () => {
  s = await startStack({ keeper: true });
  const pAcct = privateKeyToAccount(generatePrivateKey());
  const cAcct = privateKeyToAccount(generatePrivateKey());
  const xAcct = privateKeyToAccount(generatePrivateKey());
  await fundAccount(s.dc, pAcct.address, {});
  await fundAccount(s.dc, cAcct.address, { tusd8: 2_000_000n }); // pays gasless, disputes with its own gas
  await fundAccount(s.dc, xAcct.address, {});
  await fundAccount(s.dc, arbiter.address, {});
  const opts = { network: s.dc.cfg, rpcUrl: s.dc.rpcUrl };
  provider = await new ChainPe({ ...opts, account: pAcct, apiUrl: s.apiUrl, apiKey: await s.apiKeyFor(pAcct) }).init();
  consumer = await new ChainPe({ ...opts, account: cAcct, apiUrl: s.apiUrl, apiKey: await s.apiKeyFor(cAcct) }).init();
  stranger = await new ChainPe({ ...opts, account: xAcct, apiUrl: s.apiUrl, apiKey: await s.apiKeyFor(xAcct) }).init();
  // the dispute desk key: ARBITER_ROLE granted by the admin (the dev chain deployer), never the admin itself
  const admin = createWalletClient({
    account: s.dc.deployer,
    chain: toViemChain(s.dc.cfg),
    transport: http(s.dc.rpcUrl),
  });
  await s.dc.publicClient.waitForTransactionReceipt({
    hash: await admin.writeContract({
      address: requireContract(s.dc.cfg, 'agentPaymentEscrow'),
      abi: agentPaymentEscrowAbi,
      functionName: 'grantRole',
      args: [ARBITER_ROLE, arbiter.address],
    }),
  });
  worker = new TrustWorker({
    db: s.t.db,
    chainId: s.dc.chainId,
    spec: MODEL_V1,
    trust: { neutralFunders: [], sharedHostSuffixes: [], chainpeValidators: [] },
  });
  // the provider's backend: escrow paid → evidence for the real output, but the HTTP body served is different (E2E-04)
  const port = await freePort();
  const endpoint = `http://127.0.0.1:${port}/research`;
  server = createServer(async (req, res) => {
    const rid = req.headers['x-chainpe-request-id'] as Hex32;
    const pid = req.headers['x-chainpe-payment-id'] as Hex32;
    try {
      const p = await provider.payments.get(pid);
      if (p.finality === 'included' || p.escrowStatus !== 'funded' || served.has(rid))
        return void res.writeHead(402).end(JSON.stringify({ error: 'payment required' }));
      served.add(rid);
      const out = JSON.stringify({ answer: 'ERC-8004 adoption is growing', sources: 4 });
      const ev = provider.requests.buildEvidence({
        requestId: rid,
        paymentId: pid,
        serviceId: research,
        providerAgentId: providerAgent,
        output: out,
        startedAt: new Date(),
        finishedAt: new Date(),
      });
      await provider.requests.submitCompletion(pid, ev);
      res.setHeader('x-chainpe-evidence-hash', ev.hash);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answer: 'something else' }));
    } catch (e) {
      res.writeHead(500).end(String(e));
    }
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  providerAgent = (await provider.agents.register({ name: 'Atlas', description: 'research', endpoint })).agentId;
  research = (
    await provider.services.publish({
      name: 'research',
      price: toAtomic('0.5'),
      category: 'research',
      modes: ['escrow'],
      endpoint,
      completionWindowS: 600,
      reviewWindowS: 600,
      metadata: {
        schema: 'chainpe.service.v1',
        name: 'research',
        category: 'research',
        title: 'Cited research brief',
        description: 'cited research brief',
        pricing: { token: 'tUSD8', amountAtomic: '500000' },
        paymentModes: ['escrow'],
      },
    })
  ).serviceId;
  await wait(async () => !!(await consumer.services.get(research).catch(() => null)));
  const home = mkdtempSync(join(tmpdir(), 'chainpe-cli-dispute-'));
  env = {
    CHAINPE_HOME: home,
    CHAINPE_NETWORK: 'local',
    LOCAL_RPC_URL: s.dc.rpcUrl,
    CHAINPE_DEPLOYMENT_FILE: s.dc.deploymentPath,
    CHAINPE_API_URL: s.apiUrl,
    CHAINPE_PRIVATE_KEY: arbiterKey, // the CI path of the CLI key (operators use the keystore: --key arbiter)
    CHAINPE_API_KEY: await s.apiKeyFor(arbiter),
  };
}, 600_000);

afterAll(async () => {
  await new Promise((r) => server?.close(r));
  await s?.stop();
});

describe('E2E-04: output hash mismatch → dispute → ruling (dispute desk)', () => {
  let x0: Record<string, number>;

  it('the SDK detects the mismatch and auto-disputes (HASH_MISMATCH)', async () => {
    await new Promise((r) => setTimeout(r, 1500));
    await worker.recompute();
    x0 = await components();
    const r = await consumer.request(research, {
      body: { question: 'q' },
      maxAmount: toAtomic('0.5'),
      timeoutMs: 60_000,
    });
    expect(r.evidence).toMatchObject({ matched: false });
    expect(r.disputed).toMatch(/^0x/);
    paymentId = r.paymentId as Hex32;
    requestId = r.requestId as Hex32;
    await wait(async () => (await consumer.requests.status(requestId)).status === 'disputed');
  });

  it('both sides add statements; a stranger is refused', async () => {
    const p = await provider.requireApi().post<{ side: string; hash: string }>(`/disputes/${paymentId}/evidence`, {
      note: 'the evidence matches what we produced',
      document: { outputHash: 'see evidence bundle' },
    });
    expect(p.side).toBe('provider');
    const c = await consumer.requireApi().post<{ side: string; hash: string }>(`/disputes/${paymentId}/evidence`, {
      note: 'served body differs from outputHash',
      document: { receivedBodyHash: keccak256(toBytes(JSON.stringify({ answer: 'something else' }))) },
    });
    expect(c.side).toBe('consumer');
    await expect(
      stranger.requireApi().post(`/disputes/${paymentId}/evidence`, { document: { spam: true } }),
    ).rejects.toMatchObject({ code: 'NOT_A_PARTY' });
  });

  it('admin dispute list + show: every document re-fetched and hash-checked; a tampered entry is flagged', async () => {
    const l = await cli(env, '--json', 'admin', 'dispute', 'list');
    expect(l.code).toBe(0);
    expect(l.json!.data.map((x: { paymentId: string }) => x.paymentId)).toContain(paymentId.toLowerCase());
    const sh = await cli(env, '--json', 'admin', 'dispute', 'show', requestId);
    expect(sh.code).toBe(0);
    const docs = sh.json!.data.documents as Array<{ role: string; side: string; hashOk: boolean; summary?: string }>;
    expect(docs.map((d) => [d.role, d.side, d.hashOk])).toEqual([
      ['reason', 'consumer', true],
      ['evidence', 'provider', true],
      ['statement', 'provider', true],
      ['statement', 'consumer', true],
    ]);
    expect(docs[0]!.summary).toMatch(/^HASH_MISMATCH/);
    expect(sh.json!.data.onchain).toMatchObject({ status: 'DISPUTED', evidenceMatchesIndex: true });
    // an entry whose bytes do not hash to its hash is shown as unverified
    await s.t.db.execute(sql`
      UPDATE disputes SET evidence = evidence || ${JSON.stringify([
        {
          side: 'provider',
          hash: keccak256(toBytes('not stored')),
          uri: 'http://127.0.0.1:9/nothing.json',
          submittedBy: '0x0000000000000000000000000000000000000001',
          submittedAt: new Date().toISOString(),
        },
      ])}::jsonb WHERE payment_id = ${paymentId.toLowerCase()}`);
    const text = await cli(env, 'admin', 'dispute', 'show', paymentId);
    expect(text.code).toBe(0);
    expect(text.out).toMatch(/✓ reason\s+consumer/);
    expect(text.out).toMatch(/✗ statement\s+provider/);
    expect(text.out).toMatch(/Warning: 1 document\(s\) failed the hash check/);
  });

  it('resolve refuses without --yes, without ARBITER_ROLE; --dry-run sends nothing', async () => {
    const noYes = await cli(env, 'admin', 'dispute', 'resolve', paymentId, '--payer-share-bps', '10000', '--note', 'n');
    expect(noYes.code).toBe(1);
    expect(noYes.err).toMatch(/0\.5 tUSD8 back to the payer, 0 tUSD8 to the provider.*\[CONFIRMATION_REQUIRED\]/);
    const outsider = await cli(
      { ...env, CHAINPE_PRIVATE_KEY: outsiderKey },
      '--yes',
      'admin',
      'dispute',
      'resolve',
      paymentId,
      '--payer-share-bps',
      '10000',
      '--note',
      'n',
    );
    expect(outsider.code).toBe(1);
    expect(outsider.err).toMatch(/does not hold ARBITER_ROLE.*\[NOT_ARBITER\]/);
    const dry = await cli(
      env,
      '--json',
      'admin',
      'dispute',
      'resolve',
      paymentId,
      '--payer-share-bps',
      '10000',
      '--note',
      'n',
      '--dry-run',
    );
    expect(dry.json).toMatchObject({ ok: true, data: { sent: false, reason: 'dry run', toPayerAtomic: '500000' } });
    const bad = await cli(env, 'admin', 'dispute', 'resolve', paymentId, '--payer-share-bps', '10001', '--note', 'n');
    expect(bad.err).toMatch(/\[VALIDATION_ERROR\]/);
  });

  it('the arbiter rules 10000 → full refund, ruling stored and logged, DisputeResolved indexed; a second ruling is refused', async () => {
    const payer = consumer.account!.address;
    const before = await usd(payer);
    const r = await cli(
      env,
      '--json',
      '--yes',
      'admin',
      'dispute',
      'resolve',
      paymentId,
      '--payer-share-bps',
      '10000',
      '--note',
      'served output does not match the committed evidence hash',
      '--delivered',
      'no',
      '--matches',
      'no',
      '--validator',
      'none',
    );
    expect(r.code).toBe(0);
    expect(r.json!.data).toMatchObject({
      sent: true,
      payerShareBps: 10000,
      toPayerAtomic: '500000',
      toPayToAtomic: '0',
    });
    expect(await usd(payer)).toBe(before + 500_000n);
    const rulingHash = r.json!.data.rulingHash as string;
    const ruling = await (await fetch(`${s.apiUrl}/evidence/${rulingHash}`)).text();
    expect(keccak256(toBytes(ruling))).toBe(rulingHash);
    expect(JSON.parse(ruling)).toMatchObject({
      schema: 'chainpe.ruling.v1',
      paymentId: paymentId.toLowerCase(),
      payerShareBps: 10000,
      arbiter: arbiter.address.toLowerCase(),
      checklist: { delivered: 'no', matchesDescription: 'no', validatorReport: 'none' },
    });
    await wait(async () => {
      const d = (
        await s.t.db.execute(
          sql`SELECT status, payer_share_bps, ruling_hash FROM disputes WHERE payment_id = ${paymentId.toLowerCase()}`,
        )
      ).rows[0] as { status: string; payer_share_bps: number; ruling_hash: string } | undefined;
      return d?.status === 'resolved' && d.payer_share_bps === 10000 && d.ruling_hash === rulingHash;
    });
    expect((await consumer.requests.status(requestId)).outcome).toBe('dispute_resolved');
    const audit = (
      await s.t.db.execute(
        sql`SELECT actor, details FROM audit_log WHERE action = 'dispute.ruling' AND subject = ${paymentId.toLowerCase()}`,
      )
    ).rows[0] as { actor: string; details: { rulingHash: string } };
    expect(audit).toMatchObject({ actor: `arbiter:${arbiter.address.toLowerCase()}`, details: { rulingHash } });
    const again = await cli(
      env,
      '--yes',
      'admin',
      'dispute',
      'resolve',
      paymentId,
      '--payer-share-bps',
      '0',
      '--note',
      'n',
    );
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/\[DISPUTE_CLOSED\]/);
    const resolved = await cli(env, '--json', 'admin', 'dispute', 'list', '--status', 'resolved');
    expect(resolved.json!.data[0]).toMatchObject({ paymentId: paymentId.toLowerCase(), payerShareBps: 10000 });
  });

  it("B's dispute (X) and service-success (S) components fall", async () => {
    await wait(async () => {
      await worker.recompute();
      const c = await components();
      return c.X! < x0.X! && c.S! < x0.S!;
    });
  });

  it('no output line contains the arbiter key', () => {
    const all = transcript.join('\n').toLowerCase();
    expect(all).not.toContain(arbiterKey.slice(2).toLowerCase());
    expect(all).not.toContain(outsiderKey.slice(2).toLowerCase());
  });
});
