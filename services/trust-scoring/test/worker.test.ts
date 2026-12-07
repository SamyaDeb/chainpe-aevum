/**
 * on the dev chain (anvil + real contracts + Postgres + the indexer):
 *   - LISTEN chainpe_events → only confirmed events trigger → 2 s debounce → recompute ≤ 30 s (measured);
 *   - cold start on Registered (43 / 0); trust_scores + history (input_block) + flags;
 *   - determinism check: a recompute at the stored input_block reproduces the stored output exactly;
 *   - publisher: commitScores → ScoreCommitted indexed → isFresh on chain; a stale replay is rejected; divergence monitor;
 *   - the model-version guard refuses a spec whose hash differs from the on-chain registered one.
 */
import pg from 'pg';
import { sql } from 'drizzle-orm';
import {
  createWalletClient,
  http,
  keccak256,
  toBytes,
  type Account,
  type Chain,
  type Transport,
  type WalletClient,
} from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestDb,
  giveFeedback,
  mine,
  newActor,
  payDirect,
  paymentCall,
  publishService,
  registerAgent,
  startDevChain,
  type Actor,
  type DevChain,
  type TestDb,
} from '@chainpe-aevum/devkit';
import { Indexer } from '@chainpe-aevum/indexer';
import { requireContract, toViemChain, trustScoreRegistryAbi } from '@chainpe-aevum/shared';
import { MODEL_V1 } from '@chainpe-aevum/trust-engine';
import { CommitPublisher, confirmedEvents, TrustWorker } from '../src/index.ts';

let dc: DevChain;
let t: TestDb;
let idx: Indexer;
let worker: TrustWorker;
let listener: pg.Client;
let provider: Actor, payer: Actor, relayer: Actor;
let providerAgent: bigint, payerAgent: bigint;
const silent = { info: () => {}, warn: () => {}, error: () => {} };
const notified: number[] = [];
const index = async () => {
  await mine(dc.rpcUrl, 3);
  await idx.tick();
};
const scoreRow = async (agentId: bigint) =>
  (
    await t.db
      .execute(sql`SELECT score, confidence, risk_flags_mask, input_block::int, extract(epoch from computed_at)::bigint::int AS at
      FROM trust_scores WHERE agent_id = ${agentId.toString()}`)
  ).rows[0] as
    { score: number; confidence: number; risk_flags_mask: number; input_block: number; at: number } | undefined;
/** in-process version of main.ts's loop: notifications → touch; poll due() */
async function loopUntil(cond: () => Promise<boolean>, ms = 30_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const due = worker.due();
    if (due.length) await worker.recompute(due, { reason: 'event' });
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

beforeAll(async () => {
  [dc, t] = await Promise.all([startDevChain(), createTestDb()]);
  idx = new Indexer({ db: t.db, client: dc.publicClient, cfg: dc.cfg, confirmations: 3, logger: silent });
  worker = new TrustWorker({
    db: t.db,
    chainId: dc.chainId,
    spec: MODEL_V1,
    trust: { neutralFunders: [], sharedHostSuffixes: [], chainpeValidators: [] },
  });
  listener = new pg.Client({ connectionString: t.url });
  await listener.connect();
  listener.on('notification', (n) => {
    const evs = confirmedEvents(n.payload ?? '');
    if (evs.length === 0) return;
    notified.push(Date.now());
    void worker.agentsForEvents(evs).then((ids) => worker.touch(ids));
  });
  await listener.query('LISTEN chainpe_events');
  provider = await newActor(dc);
  payer = await newActor(dc, 10_000_000n);
  relayer = await newActor(dc);
}, 600_000);

afterAll(async () => {
  await listener?.end();
  await t?.drop();
  await dc?.stop();
});

describe('trust worker', () => {
  it('model guard: the on-chain registered v1 hash equals the local spec; a different spec is refused', async () => {
    await index();
    expect(await worker.guardModel()).toEqual({ registered: true, staleVersions: [] });
    const other = new TrustWorker({
      db: t.db,
      chainId: dc.chainId,
      spec: { ...structuredClone(MODEL_V1), kappa: 4 },
      trust: worker.trust,
    });
    await expect(other.guardModel()).rejects.toThrow(/refusing to score/);
  });

  it('cold start: a Registered agent gets 43 / confidence 0 after its event is confirmed (included events do not trigger)', async () => {
    providerAgent = await registerAgent(dc, provider, 'https://provider.example/agent.json');
    payerAgent = await registerAgent(dc, payer, 'https://payer.example/agent.json');
    await idx.tick(); // included only: no trigger
    expect(worker.due(Date.now() + 10_000)).toEqual([]);
    await index();
    expect(await loopUntil(async () => (await scoreRow(providerAgent)) !== undefined)).toBe(true);
    expect(await scoreRow(providerAgent)).toMatchObject({ score: 43, confidence: 0 });
    const flags = (
      await t.db.execute(
        sql`SELECT code, severity, active FROM trust_risk_flags WHERE agent_id = ${providerAgent.toString()} ORDER BY code`,
      )
    ).rows;
    expect(flags).toEqual([{ code: 'NEW_AGENT', severity: 'info', active: true }]);
  });

  it('recompute ≤ 30 s after a confirmed event (measured), with history + input_block; determinism check passes', async () => {
    const serviceId = await publishService(dc, provider, providerAgent, { name: 'research', price: 500_000n });
    const d = await payDirect(dc, relayer, payer, {
      serviceId,
      payeeAgentId: providerAgent,
      payerAgentId: payerAgent,
      payTo: provider.address,
      amount: 500_000n,
    });
    await paymentCall(dc, payer, 'confirmService', [d.paymentId, 1]);
    await giveFeedback(dc, payer, providerAgent, 95n, d.intent.requestId);
    const before = (await scoreRow(providerAgent))!;
    await idx.tick();
    await mine(dc.rpcUrl, 3);
    const promotedAt = Date.now();
    await idx.tick(); // promotion → NOTIFY confirmed
    const ok = await loopUntil(async () => ((await scoreRow(providerAgent))?.input_block ?? 0) > before.input_block);
    const latencyMs = Date.now() - promotedAt;
    expect(ok).toBe(true);
    expect(latencyMs).toBeLessThan(30_000);
    (globalThis as { latencyMs?: number }).latencyMs = latencyMs;
    console.log(`recompute latency after the confirmed event: ${latencyMs} ms (debounce ${worker.debounceMs} ms)`);
    const after = (await scoreRow(providerAgent))!;
    expect(after.score).toBeGreaterThan(43);
    expect(after.confidence).toBeGreaterThan(0);
    const hist = (
      await t.db.execute(
        sql`SELECT count(*)::int AS n FROM trust_score_history WHERE agent_id = ${providerAgent.toString()}`,
      )
    ).rows[0] as { n: number };
    expect(hist.n).toBeGreaterThanOrEqual(2);
    const fb = (
      await t.db.execute(sql`SELECT counted FROM reputation_feedback WHERE request_id = ${d.intent.requestId}`)
    ).rows[0];
    expect(fb).toEqual({ counted: true });
    const det = await worker.determinismCheck(providerAgent.toString());
    expect(det.recomputed).toEqual(det.stored);
    expect(det.ok).toBe(true);
  });

  it('graph job persists trust_runs; the decay sweep runs once a day after 00:10 UTC', async () => {
    const day = Date.UTC(2026, 11, 2, 0, 5);
    worker.markSwept(day - 86_400_000);
    expect(await worker.scheduled(day)).toBe('graph_job'); // 00:05: not yet the sweep, but the graph job is due
    expect(await worker.scheduled(day + 6 * 60_000)).toBe('decay_sweep'); // 00:11
    expect(await worker.scheduled(day + 7 * 60_000)).toBeNull();
    const runs = (await t.db.execute(sql`SELECT count(*)::int AS n FROM trust_runs`)).rows[0] as { n: number };
    expect(runs.n).toBe(2);
  });
});

describe('commitment publisher (dev chain)', () => {
  let pub: CommitPublisher;
  let wallet: WalletClient<Transport, Chain, Account>;
  beforeAll(() => {
    const chain = toViemChain(dc.cfg);
    // dc.scorer: an unlocked anvil account holding SCORER_ROLE (separate from the deployer); no key in the test
    wallet = createWalletClient({ account: dc.scorer, chain, transport: http(dc.rpcUrl) });
    pub = new CommitPublisher({
      db: t.db,
      chainId: dc.chainId,
      registry: requireContract(dc.cfg, 'trustScoreRegistry'),
      publicClient: dc.publicClient,
      wallet,
      cadenceMs: 60_000,
    });
  });

  it('queued agents are committed in one commitScores; ScoreCommitted is indexed; isFresh on chain', async () => {
    const queued = (await t.db.execute(sql`SELECT agent_id::text, reason FROM trust_commit_queue ORDER BY agent_id`))
      .rows as Array<{ agent_id: string }>;
    expect(queued.map((q) => q.agent_id)).toEqual(
      expect.arrayContaining([providerAgent.toString(), payerAgent.toString()]),
    );
    await dc.testClient.setNextBlockTimestamp({ timestamp: BigInt(Math.floor(Date.now() / 1000) + 5) }).catch(() => {});
    const r = await pub.tick(true);
    expect(r?.sent).toBe(true);
    expect(r!.agentIds).toEqual(expect.arrayContaining([providerAgent.toString(), payerAgent.toString()]));
    expect((await pub.publishOnce()).reason).toMatch(/rate limit/); // ≤ 1 tx per 60 s
    await index();
    const c = (
      await t.db.execute(
        sql`SELECT score, confidence FROM trust_commitments WHERE agent_id = ${providerAgent.toString()}`,
      )
    ).rows[0];
    const s = await scoreRow(providerAgent);
    expect(c).toEqual({ score: s!.score, confidence: s!.confidence });
    const fresh = await dc.publicClient.readContract({
      address: requireContract(dc.cfg, 'trustScoreRegistry'),
      abi: trustScoreRegistryAbi,
      functionName: 'isFresh',
      args: [providerAgent, 86_400],
    });
    expect(fresh).toBe(true);
    const ts = (
      await t.db.execute(sql`SELECT committed_tx FROM trust_scores WHERE agent_id = ${providerAgent.toString()}`)
    ).rows[0] as { committed_tx: string };
    expect(ts.committed_tx).toBe(r!.txHash);
    expect(await pub.divergence()).toEqual([]);
    (globalThis as { commitTx?: string }).commitTx = r!.txHash;
  });

  it('a StaleCommitment replay is rejected on chain, and the publisher drops already-committed entries', async () => {
    const s = (await scoreRow(providerAgent))!;
    await expect(
      dc.publicClient.simulateContract({
        account: dc.scorer,
        address: requireContract(dc.cfg, 'trustScoreRegistry'),
        abi: trustScoreRegistryAbi,
        functionName: 'commitScore',
        args: [
          providerAgent,
          {
            score: 99,
            confidence: 99,
            riskFlags: 0,
            modelVersion: 1,
            computedAt: BigInt(s.at),
            committedAt: 0n,
            evidenceRoot: keccak256(toBytes('x')),
          },
        ],
      }),
    ).rejects.toThrow(/StaleCommitment/);
    await pub.enqueue([providerAgent.toString()]);
    const fresh = new CommitPublisher({
      db: t.db,
      chainId: dc.chainId,
      registry: requireContract(dc.cfg, 'trustScoreRegistry'),
      publicClient: dc.publicClient,
      wallet,
    });
    const r = await fresh.publishOnce([providerAgent.toString()]);
    expect(r.sent).toBe(false);
    expect(r.skipped).toEqual([{ agentId: providerAgent.toString(), why: 'already committed (computedAt not newer)' }]);
  });

  it('divergence monitor: an on-chain value we never computed raises an alert', async () => {
    const chain = toViemChain(dc.cfg);
    const { request } = await dc.publicClient.simulateContract({
      account: dc.scorer,
      address: requireContract(dc.cfg, 'trustScoreRegistry'),
      abi: trustScoreRegistryAbi,
      functionName: 'commitScore',
      args: [
        payerAgent,
        {
          score: 100,
          confidence: 100,
          riskFlags: 0,
          modelVersion: 1,
          computedAt: BigInt(Math.floor(Date.now() / 1000) + 30),
          committedAt: 0n,
          evidenceRoot: keccak256(toBytes('forged')),
        },
      ],
    });
    await dc.publicClient.waitForTransactionReceipt({
      hash: await createWalletClient({ chain, transport: http(dc.rpcUrl) }).writeContract({
        ...request,
        account: dc.scorer,
        chain,
      }),
    });
    await index();
    const d = await pub.divergence();
    expect(d.map((x) => x.agentId)).toEqual([payerAgent.toString()]);
  });
});
