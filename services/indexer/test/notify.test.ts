/** the indexer NOTIFYs 'chainpe_events' (event ids + finality) for the API websocket and the trust worker. */
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createTestDb,
  mine,
  newActor,
  registerAgent,
  startDevChain,
  type DevChain,
  type TestDb,
} from '@chainpe-aevum/devkit';
import { Indexer } from '../src/indexer.ts';

let dc: DevChain;
let t: TestDb;
beforeAll(async () => {
  [dc, t] = await Promise.all([startDevChain(), createTestDb()]);
});
afterAll(async () => {
  await t?.drop();
  await dc?.stop();
});

it('LISTEN chainpe_events receives included, then confirmed', async () => {
  const listener = new pg.Client({ connectionString: t.url });
  await listener.connect();
  const got: Array<{ chainId: number; events: Array<{ name: string; finality: string; tx: string }> }> = [];
  listener.on('notification', (n) => got.push(JSON.parse(n.payload ?? '{}')));
  await listener.query('LISTEN chainpe_events');
  const idx = new Indexer({
    db: t.db,
    client: dc.publicClient,
    cfg: dc.cfg,
    confirmations: 3,
    logger: { info() {}, warn() {}, error() {} },
  });
  await idx.tick();
  got.length = 0;
  const a = await newActor(dc);
  await registerAgent(dc, a);
  await idx.tick();
  await mine(dc.rpcUrl, 3);
  await idx.tick();
  await new Promise((r) => setTimeout(r, 200));
  await listener.end();
  const flat = got.flatMap((g) => g.events.map((e) => `${e.name}:${e.finality}`));
  expect(got.every((g) => g.chainId === 31337)).toBe(true);
  expect(flat).toContain('Registered:included');
  expect(flat).toContain('Registered:confirmed');
});
