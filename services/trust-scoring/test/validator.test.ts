/**
 * VER-03 on the dev chain (anvil + real contracts + upstream ValidationRegistry + Postgres + the indexer + the keeper):
 *   - the validator picks up its confirmed ValidationRequest, waits while the escrow has no completion, then runs the checks against
 *     the provider's evidence bundle and output (served over HTTP, fetched through safeFetch), stores the report (content-addressed)
 *     and sends validationResponse from its own key; the keeper waits for the grace period, then releaseWithValidation →
 *     EscrowReleased(reason 3), outcome validated, evidence level 3;
 *   - an output that differs from evidence.outputHash scores 10 (only the deadline passes) and the keeper never releases;
 *   - requests the validator must not answer (another validator, a request hash that does not bind the payment) are refused;
 *   - the validator key must be separate from the relayer, the scorer and the arbiter/admin.
 */
import { createServer, type Server } from 'node:http';
import { sql } from 'drizzle-orm';
import { createWalletClient, http, keccak256, toBytes, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestDb,
  fundAccount,
  fundEscrow,
  freePort,
  mine,
  newActor,
  publishService,
  registerAgent,
  send,
  startDevChain,
  submitCompletion,
  type Actor,
  type DevChain,
  type TestDb,
} from '@chainpe-aevum/devkit';
import { Indexer } from '@chainpe-aevum/indexer';
import { Relayer, runKeeper } from '@chainpe-aevum/relayer';
import {
  agentPaymentEscrowAbi,
  computeValidationRequestHash,
  requireContract,
  toViemChain,
  validationRegistryAbi,
  type Hex32,
} from '@chainpe-aevum/shared';
import { citedUrls, scoreChecks, ValidatorService, type CheckResult } from '../src/validator.ts';

let dc: DevChain;
let t: TestDb;
let idx: Indexer;
let server: Server;
let base: string;
let provider: Actor, payer: Actor, gasRelayer: Actor, validatorActor: Actor;
let providerAgent: bigint, serviceId: Hex32;
const docs = new Map<string, string>();
const relayerAccount = privateKeyToAccount(generatePrivateKey());
const silent = { info: () => {}, warn: () => {}, error: () => {} };

const index = async () => {
  await mine(dc.rpcUrl, 2);
  await idx.tick();
};
const mkValidator = (a: Actor = validatorActor) =>
  new ValidatorService({
    db: t.db,
    cfg: dc.cfg,
    publicClient: dc.publicClient,
    wallet: createWalletClient({ account: a.account, chain: toViemChain(dc.cfg), transport: http(dc.rpcUrl) }),
    reportBaseUrl: 'https://api.chainpe.test',
    maxAttempts: 2,
  });
const mkRelayer = () =>
  new Relayer({ db: t.db, cfg: dc.cfg, client: dc.publicClient, account: relayerAccount, logger: silent });
const escrowStatus = async (pid: Hex32) =>
  (
    (await dc.publicClient.readContract({
      address: requireContract(dc.cfg, 'agentPaymentEscrow'),
      abi: agentPaymentEscrowAbi,
      functionName: 'getEscrow',
      args: [pid],
    })) as { status: number }
  ).status;

const OUTPUT_SCHEMA = {
  type: 'object',
  required: ['answer', 'citations'],
  properties: { answer: { type: 'string', minLength: 1 }, citations: { type: 'array', items: { type: 'string' } } },
};

/** The provider's side of a validated job: output + evidence bundle served over HTTP, validationRequest, submitCompletion. */
async function job(o: { tamperOutput?: boolean; validator?: Address; badHash?: boolean } = {}) {
  const funded = await fundEscrow(dc, gasRelayer, payer, {
    serviceId,
    payeeAgentId: providerAgent,
    payTo: provider.address,
    amount: 500_000n,
  });
  const pid = funded.paymentId as Hex32;
  const output = JSON.stringify({
    answer: 'ERC-8004 gives agents portable identity, reputation and validation registries.',
    citations: [`${base}/cite/1`, `${base}/cite/2`, `${base}/cite/3`, `${base}/cite/4`, `${base}/missing`],
  });
  const tag = pid.slice(2, 10);
  docs.set(`/out/${tag}.json`, o.tamperOutput ? output.replace('portable', 'expensive') : output);
  const evidence = JSON.stringify({
    schema: 'chainpe.evidence.v1',
    requestId: funded.intent.requestId,
    paymentId: pid,
    serviceId,
    providerAgentId: Number(providerAgent),
    outputHash: keccak256(toBytes(output)),
    outputUri: `${base}/out/${tag}.json`,
    outputMediaType: 'application/json',
    startedAt: '2026-11-17T10:00:00.000Z',
    finishedAt: '2026-11-17T10:01:00.000Z',
  });
  docs.set(`/ev/${tag}.json`, evidence);
  const evidenceHash = keccak256(toBytes(evidence));
  const requestHash = o.badHash
    ? keccak256(toBytes(`unbound ${pid}`))
    : computeValidationRequestHash({ chainId: dc.chainId, paymentId: pid, evidenceHash });
  await send(dc, provider, requireContract(dc.cfg, 'validationRegistry'), validationRegistryAbi, 'validationRequest', [
    o.validator ?? validatorActor.address,
    providerAgent,
    `${base}/req/${tag}.json`,
    requestHash,
  ]);
  return { pid, evidenceHash, requestHash, evidenceUri: `${base}/ev/${tag}.json` };
}

beforeAll(async () => {
  [dc, t] = await Promise.all([startDevChain(), createTestDb()]);
  idx = new Indexer({ db: t.db, client: dc.publicClient, cfg: dc.cfg, confirmations: 1, logger: silent });
  provider = await newActor(dc);
  payer = await newActor(dc, 10_000_000n);
  gasRelayer = await newActor(dc);
  validatorActor = await newActor(dc);
  await fundAccount(dc, relayerAccount.address, { native: 10n ** 19n });
  providerAgent = await registerAgent(dc, provider);
  serviceId = await publishService(dc, provider, providerAgent, {
    name: 'research',
    category: 'research',
    price: 500_000n,
    modes: 2,
    completionWindow: 600,
    reviewWindow: 3600,
    requiredValidator: validatorActor.address,
    minValidationScore: 90,
  });
  await index();
  // stands in for the metadata worker (hash + schema checked in services/indexer): the declared output schema and min length
  await t.db.execute(sql`
    UPDATE agent_services SET metadata_valid = true, category_slug = 'research',
      metadata = ${JSON.stringify({
        schema: 'chainpe.service.v1',
        name: 'research',
        category: 'research',
        output: { mediaType: 'application/json', jsonSchema: OUTPUT_SCHEMA, minLength: 40 },
      })}::jsonb
    WHERE service_id = ${serviceId.toLowerCase()}`);
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = createServer((req, res) => {
    const path = req.url ?? '/';
    if (path.startsWith('/cite/')) return void res.writeHead(200).end(req.method === 'HEAD' ? undefined : 'ok');
    const body = docs.get(path);
    if (body === undefined) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(body);
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
}, 600_000);

afterAll(async () => {
  await new Promise((r) => server?.close(r));
  await t?.drop();
  await dc?.stop();
});

describe('VER-03: ChainPe validator + releaseWithValidation (anvil)', () => {
  it('waits for the completion, validates (100), the keeper releases after the grace period (reason 3)', async () => {
    const v = mkValidator();
    const j = await job();
    await index();
    // the request exists, but no escrow references it yet
    expect(await v.tick()).toEqual([
      expect.objectContaining({
        requestHash: j.requestHash,
        action: 'waiting',
        reason: expect.stringMatching(/submitCompletion/),
      }),
    ]);
    await submitCompletion(dc, provider, j.pid, j.evidenceHash, j.evidenceUri, j.requestHash);
    await index();
    const [r] = await v.tick();
    expect(r).toMatchObject({ requestHash: j.requestHash, action: 'responded', response: 100 });
    if (r?.action !== 'responded') throw new Error('not responded');
    // the report is content-addressed and re-checkable: keccak256(stored bytes) == responseHash
    const stored = (await t.db.execute(sql`SELECT body FROM evidence_objects WHERE hash = ${r.responseHash}`))
      .rows[0] as {
      body: Buffer;
    };
    expect(keccak256(new Uint8Array(stored.body))).toBe(r.responseHash);
    const report = JSON.parse(stored.body.toString('utf8'));
    expect(report).toMatchObject({
      schema: 'chainpe.validation-report.v1',
      requestHash: j.requestHash.toLowerCase(),
      paymentId: j.pid.toLowerCase(),
      agentId: providerAgent.toString(),
      validator: validatorActor.address.toLowerCase(),
      category: 'research',
      tag: 'chainpe.research.v1',
      response: 100,
      evidence: { hashOk: true },
      output: { hashOk: true },
    });
    expect(report.checks.map((c: CheckResult) => [c.name, c.passed])).toEqual([
      ['schema', true],
      ['hash', true],
      ['deadline', true],
      ['citations-resolve', true],
      ['non-empty', true],
    ]);
    expect(report.checks[3].detail).toMatch(/^4\/5 cited URLs resolved/);
    expect(r.responseUri).toBe(`https://api.chainpe.test/v1/evidence/${r.responseHash}`);
    // on-chain: the validator's answer (non-zero responseHash, D-3)
    const status = (await dc.publicClient.readContract({
      address: requireContract(dc.cfg, 'validationRegistry'),
      abi: validationRegistryAbi,
      functionName: 'getValidationStatus',
      args: [j.requestHash],
    })) as readonly [Address, bigint, number, Hex32, string, bigint];
    expect(status.slice(0, 5)).toEqual([
      validatorActor.address,
      providerAgent,
      100,
      r.responseHash,
      'chainpe.research.v1',
    ]);
    await index();
    expect(
      (
        await t.db.execute(
          sql`SELECT response, response_hash, tag FROM validation_records WHERE request_hash = ${j.requestHash.toLowerCase()}`,
        )
      ).rows[0],
    ).toEqual({ response: 100, response_hash: r.responseHash, tag: 'chainpe.research.v1' });
    expect(await v.tick()).toEqual([]); // answered: nothing pending
    // keeper: before the grace period the pre-flight skips it; after it, releaseWithValidation
    const k = mkRelayer();
    await k.heartbeat();
    const early = (await runKeeper(k)).find((x) => x.paymentId === j.pid);
    expect(early).toMatchObject({ action: 'releaseWithValidation' });
    expect(early?.txHash).toBeUndefined();
    await dc.testClient.increaseTime({ seconds: 601 });
    await index();
    const due = (await runKeeper(k)).find((x) => x.paymentId === j.pid);
    expect(due).toMatchObject({ action: 'releaseWithValidation', txHash: expect.stringMatching(/^0x/) });
    await index();
    expect(await escrowStatus(j.pid)).toBe(3); // RELEASED
    const rel = (
      await t.db.execute(
        sql`SELECT args FROM indexed_events WHERE event_name = 'EscrowReleased' AND entity_keys @> ARRAY[${`payment:${j.pid}`}]::text[]`,
      )
    ).rows[0] as { args: { reason: string } };
    expect(String(rel.args.reason)).toBe('3');
    expect(
      (await t.db.execute(sql`SELECT outcome, evidence_level FROM service_requests WHERE payment_id = ${j.pid}`))
        .rows[0],
    ).toEqual({ outcome: 'validated', evidence_level: 3 });
    const audit = (
      await t.db.execute(
        sql`SELECT actor FROM audit_log WHERE action = 'validationResponse' AND subject = ${j.requestHash}`,
      )
    ).rows[0] as { actor: string };
    expect(audit.actor).toBe(`validator:${validatorActor.address.toLowerCase()}`);
  });

  it('an output that differs from evidence.outputHash scores 10 and is never released by validation', async () => {
    const v = mkValidator();
    const j = await job({ tamperOutput: true });
    await submitCompletion(dc, provider, j.pid, j.evidenceHash, j.evidenceUri, j.requestHash);
    await index();
    const [r] = (await v.tick()).filter((x) => x.requestHash === j.requestHash);
    expect(r).toMatchObject({ action: 'responded', response: 10 });
    await index();
    await dc.testClient.increaseTime({ seconds: 601 });
    await index();
    const k = mkRelayer();
    const due = (await runKeeper(k)).find((x) => x.paymentId === j.pid);
    expect(due).toMatchObject({ action: 'releaseWithValidation', skipped: expect.any(String) });
    expect(due?.txHash).toBeUndefined();
    expect(await escrowStatus(j.pid)).toBe(2); // still SUBMITTED: the consumer can confirm or dispute
  });

  it('refuses requests it must not answer: another validator; a hash that does not bind payment + evidence', async () => {
    const v = mkValidator();
    const other = await job({ validator: provider.address });
    const unbound = await job({ badHash: true });
    // the escrow itself refuses an unbound hash (requiredValidator is set), so no escrow ever references it: the validator waits
    await expect(
      submitCompletion(dc, provider, unbound.pid, unbound.evidenceHash, unbound.evidenceUri, unbound.requestHash),
    ).rejects.toThrow(/reverted/);
    await index();
    const out = await v.tick();
    expect(out.find((x) => x.requestHash === other.requestHash)).toBeUndefined(); // not addressed to this validator
    expect(out.find((x) => x.requestHash === unbound.requestHash)).toMatchObject({ action: 'waiting' });
  });

  it('the validator key must be separate from the relayer, the scorer and the arbiter/admin', async () => {
    const k = mkRelayer();
    await k.heartbeat(); // relayer_state now names the relayer address
    const asRelayer = new ValidatorService({
      db: t.db,
      cfg: dc.cfg,
      publicClient: dc.publicClient,
      wallet: createWalletClient({ account: relayerAccount, chain: toViemChain(dc.cfg), transport: http(dc.rpcUrl) }),
      reportBaseUrl: 'https://api.chainpe.test',
    });
    await expect(asRelayer.assertSeparateKey()).rejects.toThrow(/relayer key/);
    const unlocked = (address: Address) =>
      new ValidatorService({
        db: t.db,
        cfg: dc.cfg,
        publicClient: dc.publicClient,
        wallet: createWalletClient({
          account: address,
          chain: toViemChain(dc.cfg),
          transport: http(dc.rpcUrl),
        }) as never,
        reportBaseUrl: 'https://api.chainpe.test',
      });
    await expect(unlocked(dc.deployer).assertSeparateKey()).rejects.toThrow(/ARBITER_ROLE|DEFAULT_ADMIN_ROLE/);
    await expect(unlocked(dc.scorer).assertSeparateKey()).rejects.toThrow(/SCORER_ROLE/);
    await expect(mkValidator().assertSeparateKey()).resolves.toBeUndefined();
  });
});

describe('validator scoring rules (pure)', () => {
  const c = (name: CheckResult['name'], weight: number, passed: boolean, applicable = true): CheckResult => ({
    name,
    weight,
    passed,
    applicable,
    detail: '',
  });
  it('research: Σ weight of passed checks; other categories normalised over the applicable weight', () => {
    expect(
      scoreChecks([
        c('schema', 30, true),
        c('hash', 20, true),
        c('deadline', 10, true),
        c('citations-resolve', 30, false),
        c('non-empty', 10, true),
      ]),
    ).toBe(70);
    expect(
      scoreChecks([
        c('schema', 30, true),
        c('hash', 20, true),
        c('deadline', 10, true),
        c('citations-resolve', 30, false, false),
        c('non-empty', 10, false),
      ]),
    ).toBe(86); // 60 / 70
    expect(scoreChecks([c('schema', 30, false, false)])).toBe(0);
  });
  it('citedUrls reads citations / sources (strings or { url }), http(s) only, deduplicated', () => {
    expect(
      citedUrls({
        citations: ['https://a.example/x', 'ftp://no', 'https://a.example/x'],
        sources: [{ url: 'http://b.example' }, { title: 'no url' }, 7],
      }),
    ).toEqual(['https://a.example/x', 'http://b.example']);
    expect(citedUrls('not an object')).toEqual([]);
  });
});
