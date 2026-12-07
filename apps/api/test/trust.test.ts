/**
 * trust routes on the dev chain (TR-01, TR-02, TR-05, TR-06): real jobs + feedback → trust worker → publisher commit →
 * indexer → /trust/{id} (with onchain.fresh), /confidence, /flags, /history, /evidence (proofs verify), /models/1, evaluate, appeals.
 */
import { sql } from 'drizzle-orm';
import { createWalletClient, http } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  giveFeedback,
  newActor,
  type Actor,
  payDirect,
  paymentCall,
  publishService,
  registerAgent,
} from '@chainpe-aevum/devkit';
import { requireContract, toViemChain } from '@chainpe-aevum/shared';
import { MODEL_V1, processProof, specHash } from '@chainpe-aevum/trust-engine';
import { CommitPublisher, TrustWorker } from '@chainpe-aevum/trust-scoring';
import { call, signIn, startHarness, type Harness } from './helpers.ts';

let h: Harness;
let provider: bigint;
let owner: Actor;
const TRUST = { neutralFunders: [], sharedHostSuffixes: [], chainpeValidators: [] };

beforeAll(async () => {
  h = await startHarness();
  const relayer = await newActor(h.dc);
  const p = await newActor(h.dc);
  owner = p;
  provider = await registerAgent(h.dc, p);
  const serviceId = await publishService(h.dc, p, provider, { name: 'research', price: 500_000n, modes: 3 });
  for (let i = 0; i < 2; i++) {
    const c = await newActor(h.dc, 1_000_000n);
    const ca = await registerAgent(h.dc, c);
    const d = await payDirect(h.dc, relayer, c, {
      serviceId,
      payeeAgentId: provider,
      payerAgentId: ca,
      payTo: p.address,
      amount: 500_000n,
    });
    await paymentCall(h.dc, c, 'confirmService', [d.paymentId, 1]);
    await giveFeedback(h.dc, c, provider, 90n, d.intent.requestId);
  }
  await h.index();
  await h.index();
  const w = new TrustWorker({ db: h.t.db, chainId: h.dc.chainId, spec: MODEL_V1, trust: TRUST });
  await w.recompute();
  const chain = toViemChain(h.dc.cfg);
  const pub = new CommitPublisher({
    db: h.t.db,
    chainId: h.dc.chainId,
    registry: requireContract(h.dc.cfg, 'trustScoreRegistry'),
    publicClient: h.dc.publicClient,
    wallet: createWalletClient({ account: h.dc.scorer, chain, transport: http(h.dc.rpcUrl) }),
  });
  expect((await pub.publishOnce()).sent).toBe(true);
  await h.index();
}, 600_000);
afterAll(async () => h?.stop());

describe('/health trust.lastRun', () => {
  it("reports the trust worker's last run as an ISO timestamp", async () => {
    const r = await call(h, 'GET', '/health');
    const lastRun = r.json.trust.lastRun as string;
    expect(lastRun).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
    const latest = (
      await h.t.db.execute(sql`SELECT max(computed_at) AS at FROM trust_scores WHERE chain_id = ${h.dc.chainId}`)
    ).rows[0] as { at: Date | string };
    expect(lastRun).toBe(new Date(latest.at).toISOString());
  });
});

describe('/trust routes', () => {
  it('GET /trust/{id}: score, band, flags with sentences, onchain commitment with fresh = true', async () => {
    const r = await call(h, 'GET', `/trust/${provider}`);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ agentId: provider.toString(), modelVersion: 1, onchain: { fresh: true } });
    expect(r.json.score).toBeGreaterThan(43);
    expect(r.json.onchain.score).toBe(r.json.score);
    expect(r.json.onchain.evidenceRoot).toBe(r.json.evidenceRoot);
    expect(r.json.flags).toEqual([
      { code: 'NEW_AGENT', severity: 'info', sentence: expect.stringMatching(/^Registered 0 days ago/) },
    ]);
    expect((await call(h, 'GET', '/trust/999999')).status).toBe(404);
    expect((await call(h, 'GET', '/trust/abc')).status).toBe(400);
  });

  it('signed out, GET /trust/{id} returns component sentences, factors and the raw ERC-8004 average', async () => {
    const r = await call(h, 'GET', `/trust/${provider}`); // no cookie, no API key
    expect(r.status).toBe(200);
    expect(Object.keys(r.json.componentSentences).length).toBeGreaterThan(0);
    for (const s of Object.values(r.json.componentSentences)) expect(s).toEqual(expect.any(String));
    expect(r.json.topFactors.length).toBeGreaterThan(0);
    expect(r.json.explanation).toEqual(expect.any(String));
    expect(r.json.contributions).toHaveProperty('S');
    // two clients rated 90: the unfiltered ERC-8004 average, next to the filtered ChainPe score
    expect(r.json.erc8004Raw).toEqual({ average: '90.00', count: 2 });
    const none = await call(h, 'GET', '/trust/999998');
    expect(none.status).toBe(404);
  });

  it('/trust/models/2 serves model v2 (not registered on this chain yet → onchain null or matching)', async () => {
    const m = await call(h, 'GET', '/trust/models/2');
    expect(m.status).toBe(200);
    expect(m.json).toMatchObject({
      modelVersion: 2,
      spec: { modelVersion: 2, flags: { COMMON_CONTROL: { bit: 12 } } },
    });
    if (m.json.onchain) expect(m.json.onchain.match).toBe(true);
    expect((await call(h, 'GET', '/trust/models/3')).status).toBe(404);
  });

  it('TR-02: evaluate returns the TrustReport with one sentence per component; no session key → no policy decision', async () => {
    expect((await call(h, 'POST', `/trust/${provider}/evaluate`, { body: {} })).status).toBe(401);
    const cookie = await signIn(h, owner.account);
    const r = await call(h, 'POST', `/trust/${provider}/evaluate`, {
      cookie,
      body: { forPayment: { amountAtomic: '500000' } },
    });
    expect(r.status).toBe(200);
    expect(Object.keys(r.json.componentSentences).sort()).toEqual(['D', 'F', 'H', 'P', 'S', 'V', 'X']);
    for (const s of Object.values(r.json.componentSentences)) expect(s).toMatch(/\.$/);
    expect(r.json.componentSentences.S).toMatch(/2 finished jobs as a provider, 2 delivered/);
    expect(r.json.componentSentences.V).toMatch(/no independent validations yet/);
    expect(r.json.flags[0].sentence).toMatch(/^Registered/);
    expect(r.json.topFactors.length).toBeGreaterThan(0);
    expect(r.json.explanation).toMatch(/^Strongest: /);
    expect(r.json.policyDecision).toMatchObject({ available: false, reason: 'NO_SESSION' });
  });

  it('confidence, flags, history (TR-06), models/1', async () => {
    const c = await call(h, 'GET', `/trust/${provider}/confidence`);
    expect(c.json).toMatchObject({ evidenceCount: { requests: 2, feedback: 2, validations: 0 }, band: 'low' });
    const f = await call(h, 'GET', `/trust/${provider}/flags`);
    expect(f.json.data[0]).toMatchObject({ code: 'NEW_AGENT', severity: 'info' });
    const hist = await call(h, 'GET', `/trust/${provider}/history?limit=5`);
    expect(hist.json.data.length).toBeGreaterThanOrEqual(1);
    expect(hist.json.data[0]).toMatchObject({
      modelVersion: 1,
      score: expect.any(Number),
      components: { S: expect.any(String) },
    });
    const m = await call(h, 'GET', '/trust/models/1');
    expect(m.json).toMatchObject({ modelVersion: 1, specHash: specHash(MODEL_V1), onchain: { match: true } });
    expect((await call(h, 'GET', '/trust/models/3')).status).toBe(404); // v2 exists
  });

  it('TR-05: /evidence recomputes the committed root; every proof verifies', async () => {
    const e = await call(h, 'GET', `/trust/${provider}/evidence`);
    expect(e.status).toBe(200);
    expect(e.json.match).toBe(true);
    expect(e.json.root).toBe(e.json.committedRoot);
    expect(e.json.leaves.length).toBeGreaterThan(2);
    for (const l of e.json.leaves as Array<{ leaf: `0x${string}`; proof: `0x${string}`[] }>)
      expect(processProof(l.leaf, l.proof)).toBe(e.json.root);
  });

  it('appeals need the owner session', async () => {
    expect(
      (await call(h, 'POST', `/trust/${provider}/appeals`, { body: { flagId: '1', text: 'new agent' } })).status,
    ).toBe(401);
    const cookie = await signIn(h, owner.account);
    const flagId = (await call(h, 'GET', `/trust/${provider}/flags`)).json.data[0].id as string;
    const a = await call(h, 'POST', `/trust/${provider}/appeals`, {
      cookie,
      body: { flagId, text: 'I am new, not a sybil' },
    });
    expect(a.status).toBe(201);
    expect(a.json).toMatchObject({ agentId: provider.toString(), flagId, code: 'NEW_AGENT', status: 'received' });
    expect(
      (await call(h, 'POST', `/trust/${provider}/appeals`, { cookie, body: { flagId: '999999', text: 'x' } })).status,
    ).toBe(404);
  });
});
