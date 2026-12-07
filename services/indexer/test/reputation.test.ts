/**
 * / REP-02 on the dev chain: the counting rules in the indexer path, one test per reason,
 * recount on FeedbackRevoked and on a late FeedbackEligible, and replay stays a no-op.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { sql } from 'drizzle-orm';
import { keccak256, toBytes } from 'viem';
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
  send,
  startDevChain,
  type Actor,
  type DevChain,
  type TestDb,
} from '@chainpe-aevum/devkit';
import { requireContract, reputationRegistryAbi, type Hex32 } from '@chainpe-aevum/shared';
import { Indexer } from '../src/indexer.ts';
import { runQueueOnce } from '../src/workers.ts';
import { dumpProjections } from './util.ts';

let dc: DevChain;
let t: TestDb;
let idx: Indexer;
let server: Server;
let base: string;
let provider: Actor, payer: Actor, relayer: Actor, stranger: Actor;
let agentId: bigint, payerAgentId: bigint, serviceId: Hex32;
const silent = { info: () => {}, warn: () => {}, error: () => {} };
const index = async () => {
  await mine(dc.rpcUrl, 3);
  await idx.tick();
};
const job = async (confirm = true): Promise<{ requestId: Hex32; paymentId: Hex32 }> => {
  const d = await payDirect(dc, relayer, payer, {
    serviceId,
    payeeAgentId: agentId,
    payerAgentId,
    payTo: provider.address,
    amount: 100_000n,
  });
  if (confirm) await paymentCall(dc, payer, 'confirmService', [d.paymentId, 1]);
  return { requestId: d.intent.requestId, paymentId: d.paymentId };
};
const fb = async (requestId: string) =>
  (
    await t.db
      .execute(sql`SELECT client, feedback_index::int AS i, counted, rejection_reason AS reason FROM reputation_feedback
      WHERE request_id = ${requestId} ORDER BY block_number, log_index`)
  ).rows as Array<{ client: string; i: number; counted: boolean; reason: string | null }>;
let nextIndex = 0;
const give = async (who: Actor, rid: string | null, o: Parameters<typeof giveFeedback>[5] = {}) => {
  await giveFeedback(dc, who, agentId, 90n, rid as Hex32 | null, o);
  if (who === payer) nextIndex++;
};

beforeAll(async () => {
  [dc, t] = await Promise.all([startDevChain(), createTestDb()]);
  idx = new Indexer({ db: t.db, client: dc.publicClient, cfg: dc.cfg, confirmations: 3, logger: silent });
  server = createServer((req, res) => {
    if (req.url === '/fb-bad.json')
      return res.writeHead(200, { 'content-type': 'application/json' }).end('{"tampered":true}');
    return res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  provider = await newActor(dc);
  payer = await newActor(dc, 10_000_000n);
  relayer = await newActor(dc);
  stranger = await newActor(dc);
  agentId = await registerAgent(dc, provider, 'https://provider.example/agent.json');
  payerAgentId = await registerAgent(dc, payer, 'https://payer.example/agent.json');
  serviceId = await publishService(dc, provider, agentId, { name: 'research', price: 100_000n });
}, 600_000);

afterAll(async () => {
  await new Promise((r) => server?.close(r));
  await t?.drop();
  await dc?.stop();
});

describe('REP-02 counting rules on the dev chain', () => {
  let r1: { requestId: Hex32 };
  it('eligible feedback from the payer counts; a second one is DUPLICATE_FOR_REQUEST; another client is CLIENT_MISMATCH', async () => {
    r1 = await job();
    await give(payer, r1.requestId);
    await give(payer, r1.requestId);
    await give(stranger, r1.requestId);
    await index();
    expect((await fb(r1.requestId)).map((r) => [r.counted, r.reason])).toEqual([
      [true, null],
      [false, 'DUPLICATE_FOR_REQUEST'],
      [false, 'CLIENT_MISMATCH'],
    ]);
  });

  it('FeedbackRevoked → REVOKED, and the next earliest one becomes counted (revoke-and-re-rate)', async () => {
    const first = (await fb(r1.requestId))[0]!;
    await send(dc, payer, requireContract(dc.cfg, 'reputationRegistry'), reputationRegistryAbi, 'revokeFeedback', [
      agentId,
      BigInt(first.i),
    ]);
    await index();
    expect((await fb(r1.requestId)).map((r) => [r.counted, r.reason])).toEqual([
      [false, 'REVOKED'],
      [true, null],
      [false, 'CLIENT_MISMATCH'],
    ]);
  });

  it('NO_ELIGIBILITY: unknown requestId, and no cp: tag at all', async () => {
    const unknown = keccak256(toBytes('no such request'));
    await give(payer, unknown);
    await give(payer, null, { tag2: 'free text' });
    await index();
    expect((await fb(unknown))[0]).toMatchObject({ counted: false, reason: 'NO_ELIGIBILITY' });
    const untagged = (
      await t.db.execute(sql`SELECT counted, rejection_reason FROM reputation_feedback WHERE request_id IS NULL`)
    ).rows;
    expect(untagged).toEqual([{ counted: false, rejection_reason: 'NO_ELIGIBILITY' }]);
  });

  it('a late FeedbackEligible turns NO_ELIGIBILITY into counted', async () => {
    const r = await job(false);
    await give(payer, r.requestId);
    await index();
    expect((await fb(r.requestId))[0]).toMatchObject({ counted: false, reason: 'NO_ELIGIBILITY' });
    await paymentCall(dc, payer, 'confirmService', [r.paymentId, 1]);
    await index();
    expect((await fb(r.requestId))[0]).toMatchObject({ counted: true, reason: null });
  });

  it('HASH_MISMATCH after the fetch worker; an unreachable file counts with FILE_UNAVAILABLE (× 0.5)', async () => {
    const bad = await job();
    const gone = await job();
    await give(payer, bad.requestId, { uri: `${base}/fb-bad.json`, hash: keccak256(toBytes('the real file')) });
    await give(payer, gone.requestId, { uri: `${base}/missing.json`, hash: keccak256(toBytes('x')) });
    await index();
    expect((await fb(bad.requestId))[0]).toMatchObject({ counted: true, reason: 'FILE_UNAVAILABLE' }); // not fetched yet
    await runQueueOnce({ db: t.db, cfg: dc.cfg }, 'fetch.evidence', 10);
    expect((await fb(bad.requestId))[0]).toMatchObject({ counted: false, reason: 'HASH_MISMATCH' });
    expect((await fb(gone.requestId))[0]).toMatchObject({ counted: true, reason: 'FILE_UNAVAILABLE' });
  });

  it('TOO_LATE: more than 30 days after eligibility', async () => {
    const r = await job();
    await dc.testClient.increaseTime({ seconds: 31 * 86_400 });
    await mine(dc.rpcUrl, 1);
    await give(payer, r.requestId);
    await index();
    expect((await fb(r.requestId))[0]).toMatchObject({ counted: false, reason: 'TOO_LATE' });
  });

  it('replaying the whole range leaves counted / rejection_reason unchanged', async () => {
    const before = await dumpProjections(t.db);
    await t.db.execute(
      sql`UPDATE indexer_cursors SET last_block = ${dc.cfg.contracts.deployedAtBlock! - 1}, last_block_hash = NULL`,
    );
    await idx.tick();
    expect(await dumpProjections(t.db)).toEqual(before);
    expect(nextIndex).toBeGreaterThan(0);
  });
});
