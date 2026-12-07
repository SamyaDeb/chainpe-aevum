/**
 * indexer side: TrustScoreRegistry `ModelRegistered` and `ScoreCommitted` projections on the dev chain
 * (trust_models, trust_commitments, trust_scores.committed_*), a StaleCommitment replay rejected on chain, replay = no-op.
 */
import { sql } from 'drizzle-orm';
import { createWalletClient, http, keccak256, toBytes, type Address } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, mine, startDevChain, type DevChain, type TestDb } from '@chainpe-aevum/devkit';
import { requireContract, toViemChain, trustScoreRegistryAbi } from '@chainpe-aevum/shared';
import { MODEL_V1, MODEL_V2, specHash } from '@chainpe-aevum/trust-engine';
import { Indexer } from '../src/indexer.ts';

let dc: DevChain;
let t: TestDb;
let idx: Indexer;
const silent = { info: () => {}, warn: () => {}, error: () => {} };
const index = async () => {
  await mine(dc.rpcUrl, 3);
  await idx.tick();
};
const commit = async (from: Address, agentId: bigint, score: number, computedAt: bigint) => {
  const chain = toViemChain(dc.cfg);
  const { request } = await dc.publicClient.simulateContract({
    account: from,
    address: requireContract(dc.cfg, 'trustScoreRegistry'),
    abi: trustScoreRegistryAbi,
    functionName: 'commitScore',
    args: [
      agentId,
      {
        score,
        confidence: 10,
        riskFlags: 64,
        modelVersion: 1,
        computedAt,
        committedAt: 0n,
        evidenceRoot: keccak256(toBytes(`root-${score}`)),
      },
    ],
  });
  const hash = await createWalletClient({ chain, transport: http(dc.rpcUrl) }).writeContract({
    ...request,
    account: from,
    chain,
  });
  return dc.publicClient.waitForTransactionReceipt({ hash });
};

beforeAll(async () => {
  [dc, t] = await Promise.all([startDevChain(), createTestDb()]);
  idx = new Indexer({ db: t.db, client: dc.publicClient, cfg: dc.cfg, confirmations: 3, logger: silent });
}, 600_000);

afterAll(async () => {
  await t?.drop();
  await dc?.stop();
});

describe('TrustScoreRegistry projections', () => {
  it('ModelRegistered (deploy) → trust_models with the models/v1.json and models/v2.json specHashes', async () => {
    await index();
    const m = (
      await t.db.execute(sql`SELECT model_version, spec_hash, finality FROM trust_models ORDER BY model_version`)
    ).rows;
    expect(m).toEqual([
      { model_version: 1, spec_hash: specHash(MODEL_V1), finality: 'confirmed' },
      { model_version: 2, spec_hash: specHash(MODEL_V2), finality: 'confirmed' },
    ]);
  });

  it('ScoreCommitted → trust_commitments (latest per agent); a StaleCommitment replay reverts on chain', async () => {
    const now = (await dc.publicClient.getBlock()).timestamp;
    await commit(dc.scorer, 7n, 43, now - 10n);
    await commit(dc.scorer, 7n, 50, now - 5n);
    await expect(commit(dc.scorer, 7n, 99, now - 10n)).rejects.toThrow(/StaleCommitment/);
    await expect(commit(dc.deployer, 8n, 1, now)).rejects.toThrow(/AccessControlUnauthorizedAccount/);
    await index();
    const c = (
      await t.db.execute(
        sql`SELECT agent_id, score, confidence, risk_flags_mask, model_version, extract(epoch from computed_at)::bigint::text AS at, finality FROM trust_commitments`,
      )
    ).rows;
    expect(c).toEqual([
      {
        agent_id: '7',
        score: 50,
        confidence: 10,
        risk_flags_mask: 64,
        model_version: 1,
        at: (now - 5n).toString(),
        finality: 'confirmed',
      },
    ]);
  });

  it('replaying the range leaves the trust projections unchanged', async () => {
    const dump = async () => (await t.db.execute(sql`SELECT * FROM trust_commitments ORDER BY agent_id`)).rows;
    const before = await dump();
    await t.db.execute(
      sql`UPDATE indexer_cursors SET last_block = ${dc.cfg.contracts.deployedAtBlock! - 1}, last_block_hash = NULL`,
    );
    await idx.tick();
    expect(await dump()).toEqual(before);
  });
});
