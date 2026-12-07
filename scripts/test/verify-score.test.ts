/**
 * AC: scripts/verify-score.ts reproduces an on-chain commitment from public chain data + the indexer DB + models/v1.json on
 * the dev chain, and fails when one evidence leaf is tampered with (a feedback value changed in the DB).
 */
import { sql } from 'drizzle-orm';
import { createWalletClient, http } from 'viem';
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
  type DevChain,
  type TestDb,
} from '../../packages/devkit/src/index.ts';
import { requireContract, toViemChain } from '../../packages/shared/src/index.ts';
import { MODEL_V1 } from '../../packages/trust-engine/src/index.ts';
import { Indexer } from '../../services/indexer/src/index.ts';
import { CommitPublisher, TrustWorker } from '../../services/trust-scoring/src/index.ts';
import { verifyScore } from '../verify-score.ts';

let dc: DevChain;
let t: TestDb;
let provider: bigint;
const TRUST = { neutralFunders: [], sharedHostSuffixes: [], chainpeValidators: [] };

beforeAll(async () => {
  [dc, t] = await Promise.all([startDevChain(), createTestDb()]);
  const idx = new Indexer({
    db: t.db,
    client: dc.publicClient,
    cfg: dc.cfg,
    confirmations: 1,
    logger: { info() {}, warn() {}, error() {} },
  });
  const relayer = await newActor(dc);
  const p = await newActor(dc);
  provider = await registerAgent(dc, p);
  const serviceId = await publishService(dc, p, provider, { name: 'research', price: 500_000n });
  for (let i = 0; i < 3; i++) {
    const c = await newActor(dc, 1_000_000n);
    const ca = await registerAgent(dc, c);
    const d = await payDirect(dc, relayer, c, {
      serviceId,
      payeeAgentId: provider,
      payerAgentId: ca,
      payTo: p.address,
      amount: 500_000n,
    });
    await paymentCall(dc, c, 'confirmService', [d.paymentId, 1]);
    await giveFeedback(dc, c, provider, 80n + BigInt(i * 5), d.intent.requestId);
  }
  await mine(dc.rpcUrl, 2);
  await idx.tick();
  await new TrustWorker({ db: t.db, chainId: dc.chainId, spec: MODEL_V1, trust: TRUST }).recompute();
  const chain = toViemChain(dc.cfg);
  const pub = new CommitPublisher({
    db: t.db,
    chainId: dc.chainId,
    registry: requireContract(dc.cfg, 'trustScoreRegistry'),
    publicClient: dc.publicClient,
    wallet: createWalletClient({ account: dc.scorer, chain, transport: http(dc.rpcUrl) }),
  });
  expect((await pub.publishOnce()).sent).toBe(true);
  await mine(dc.rpcUrl, 2);
  await idx.tick();
}, 600_000);

afterAll(async () => {
  await t?.drop();
  await dc?.stop();
});

describe('verify-score', () => {
  it('recomputes score, confidence, flags and the evidence root from public data: MATCH', async () => {
    const r = await verifyScore({
      db: t.db,
      client: dc.publicClient,
      cfg: dc.cfg,
      agentId: provider.toString(),
      trust: TRUST,
    });
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.recomputed!.evidenceRoot).toBe(r.onchain.evidenceRoot.toLowerCase());
  });

  it('one tampered leaf (a feedback value changed in the indexer DB) → MISMATCH on the evidence root', async () => {
    await t.db
      .execute(sql`UPDATE reputation_feedback SET value = 5 WHERE agent_id = ${provider.toString()} AND feedback_index = 1
      AND client = (SELECT client FROM reputation_feedback WHERE agent_id = ${provider.toString()} ORDER BY block_number LIMIT 1)`);
    const r = await verifyScore({
      db: t.db,
      client: dc.publicClient,
      cfg: dc.cfg,
      agentId: provider.toString(),
      trust: TRUST,
    });
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.what.startsWith('evidence root'))!.ok).toBe(false);
  });

  it('an agent without a commitment fails cleanly', async () => {
    const r = await verifyScore({ db: t.db, client: dc.publicClient, cfg: dc.cfg, agentId: '424242', trust: TRUST });
    expect(r.ok).toBe(false);
  });
});
