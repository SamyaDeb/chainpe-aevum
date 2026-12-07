/**
 * an identity registry ChainPe shares with strangers. The index starts at our deploy block, so agents registered before it are
 * ignored even when events about them arrive later, and no on-chain text can stop the stream.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createTestDb,
  mine,
  newActor,
  publishService,
  registerAgent,
  send,
  startDevChain,
  type Actor,
  type DevChain,
  type TestDb,
} from '@chainpe-aevum/devkit';
import { identityRegistryAbi, requireContract } from '@chainpe-aevum/shared';
import { jsonSafe } from '../src/decode.ts';
import { Indexer } from '../src/indexer.ts';

let dc: DevChain, t: TestDb, idx: Indexer, old: Actor, stranger: Actor, ours: Actor;
let oldId: bigint, strangerId: bigint, ourId: bigint;
const silent = { info: () => {}, warn: () => {}, error: () => {} };

beforeAll(async () => {
  [dc, t] = await Promise.all([startDevChain(), createTestDb()]);
  [old, stranger, ours] = [await newActor(dc), await newActor(dc), await newActor(dc)];
  oldId = await registerAgent(dc, old, 'https://old.example/a.json');
  await mine(dc.rpcUrl, 1);
  const startBlock = Number(await dc.publicClient.getBlockNumber({ cacheTime: 0 })) + 1;
  // late events of the old agent: URI change, then transfer to a new owner
  const id = requireContract(dc.cfg, 'identityRegistry');
  await send(dc, old, id, identityRegistryAbi, 'setAgentURI', [oldId, 'https://old.example/b.json']);
  await send(dc, old, id, identityRegistryAbi, 'transferFrom', [old.address, stranger.address, oldId]);
  strangerId = await registerAgent(dc, stranger, 'https://evil.example/\0"}\\u0000{<script>');
  ourId = await registerAgent(dc, ours, 'https://ours.example/a.json');
  await publishService(dc, ours, ourId, { name: 'research', price: 10_000n });
  idx = new Indexer({ db: t.db, client: dc.publicClient, cfg: dc.cfg, confirmations: 3, logger: silent, startBlock });
  await mine(dc.rpcUrl, 3);
  await idx.tick();
});
afterAll(async () => {
  await t?.drop();
  await dc?.stop();
});

const agents = async () =>
  (await t.db.execute(sql`SELECT agent_id::text AS id, agent_uri FROM agents ORDER BY agent_id`)).rows as Array<{
    id: string;
    agent_uri: string;
  }>;

it('ignores an agent registered before the start block, also after its late events', async () => {
  expect((await agents()).map((a) => a.id)).toEqual([strangerId.toString(), ourId.toString()]);
  const w = await t.db.execute(sql`SELECT 1 FROM agent_wallets WHERE agent_id = ${oldId.toString()}`);
  expect(w.rows).toHaveLength(0);
});

it('stores a URI with a NUL byte without stopping, and indexes what comes after it', async () => {
  expect((await agents())[0]!.agent_uri).toBe('https://evil.example/\uFFFD"}\\u0000{<script>');
  expect((await t.db.execute(sql`SELECT 1 FROM agent_services`)).rows).toHaveLength(1);
  expect((await idx.lag()).lagBlocks).toBe(0);
});

it('jsonSafe replaces NUL in nested values and keeps other text', () => {
  expect(jsonSafe({ a: ['x\0y', 1n], b: 'ok' })).toEqual({ a: ['x\uFFFDy', '1'], b: 'ok' });
});
