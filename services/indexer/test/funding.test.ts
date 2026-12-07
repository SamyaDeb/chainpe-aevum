/**
 * funding graph inputs → agent_wallets.first_funder.
 * 1. `funding.backfill` against a mock Blockscout (field mapping):
 *      fixture addresses map to the expected first funder; failed / zero / outbound / wrong-token items are ignored; paging.
 *   2. On the dev chain: rebuildAgent enqueues one backfill per address, the `token` stream indexes tUSD8 Transfer logs into
 *      addresses of interest (final blocks only), a reorg marks the rows removed and first_funder follows the new chain, and the
 *      trust-scoring World reads the transfers.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { erc20Abi, type Address } from 'viem';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { enqueue } from '@chainpe-aevum/db';
import {
  createTestDb,
  mine,
  newActor,
  registerAgent,
  revert,
  send,
  snapshot,
  startDevChain,
  type DevChain,
  type TestDb,
} from '@chainpe-aevum/devkit';
import { getNetwork } from '@chainpe-aevum/shared';
import { BlockscoutClient, insertFunding, refreshFirstFunder } from '../src/funding.ts';
import { Indexer, TOKEN_STREAM } from '../src/indexer.ts';
import { fundingJobKey } from '../src/projections.ts';
import { runQueueOnce, type WorkerContext } from '../src/workers.ts';

const silent = { info: () => {}, warn: () => {}, error: () => {} };

interface Fixture {
  token: string;
  addresses: Record<string, string>;
  expectedFirstFunder: Record<string, string | null>;
  lists: Record<string, Array<{ items: unknown[]; next_page_params: Record<string, unknown> | null }>>;
}
const fx = JSON.parse(readFileSync(new URL('./fixtures/blockscout.json', import.meta.url), 'utf8')) as Fixture;

describe('funding.backfill against a mock Blockscout', () => {
  let t: TestDb;
  let server: Server;
  let base: string;
  const seen: string[] = [];
  const cfg = getNetwork('local', {
    env: {},
    deployment: {
      network: 'local',
      chainId: 31337,
      token: { address: fx.token as Address },
      contracts: { identityRegistry: { proxy: ('0x' + '11'.repeat(20)) as Address } },
    },
  });

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      seen.push(url.pathname + url.search);
      const m = /^\/api\/v2\/addresses\/(0x[0-9a-fA-F]{40})\/([a-z-]+)$/.exec(url.pathname);
      if (!m) {
        res.writeHead(404);
        return res.end();
      }
      const pages = fx.lists[`${m[1]!.toLowerCase()}/${m[2]}`] ?? [{ items: [], next_page_params: null }];
      // page 2 = a request carrying the next_page_params of page 1
      const page = url.searchParams.has('items_count') ? 1 : 0;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(pages[page] ?? { items: [], next_page_params: null }));
      return undefined;
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    t = await createTestDb();
    let agentId = 1;
    for (const a of Object.values(fx.addresses)) {
      await t.db.execute(sql`
        INSERT INTO agent_wallets (chain_id, agent_id, address, role, first_seen_block, active)
        VALUES (31337, ${agentId++}, ${a}, 'owner', 1, true)`);
    }
  });

  afterAll(async () => {
    await t?.drop();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('fixture addresses map to the expected agent_wallets.first_funder', async () => {
    const blockscout = new BlockscoutClient({
      apiUrl: base,
      fetchOptions: { allowHttp: true, allowPrivate: true },
      minIntervalMs: 0,
    });
    const ctx: WorkerContext = { db: t.db, cfg, blockscout };
    for (const a of Object.values(fx.addresses)) {
      await enqueue(t.db, 'funding.backfill', fundingJobKey(31337, a), { chainId: 31337, address: a });
    }
    const results = await runQueueOnce(ctx, 'funding.backfill', 20);
    expect(results.map((r) => r.ok)).toEqual(Object.values(fx.addresses).map(() => true));

    for (const [name, address] of Object.entries(fx.addresses)) {
      const row = (
        await t.db.execute(sql`SELECT first_funder, first_funded_at FROM agent_wallets WHERE address = ${address}`)
      ).rows[0] as { first_funder: string | null; first_funded_at: Date | string | null };
      expect({ name, funder: row.first_funder }).toEqual({ name, funder: fx.expectedFirstFunder[name] });
      expect(row.first_funded_at === null).toBe(fx.expectedFirstFunder[name] === null);
    }
    // the faucet drip is an internal transaction (VERIFIED mapping): its time comes from the item's timestamp
    const faucet = (
      await t.db.execute(sql`SELECT first_funded_at FROM agent_wallets WHERE address = ${fx.addresses.faucetFunded!}`)
    ).rows[0] as { first_funded_at: Date | string };
    expect(new Date(faucet.first_funded_at).toISOString()).toBe('2026-11-16T11:21:36.000Z');

    // stored rows: native internal (log_index −(1000+i)), native top-level (−1), tUSD8 (log index); nothing ignored is stored
    const stored = (
      await t.db.execute(
        sql`SELECT to_address, from_address, token, log_index, value_atomic::text AS v, source FROM funding_transfers ORDER BY to_address, block_number`,
      )
    ).rows;
    expect(stored).toEqual([
      {
        to_address: fx.addresses.faucetFunded,
        from_address: '0x33d19bde2e1798c13808f17bfba1780b28e4bacc',
        token: 'native',
        log_index: -1001,
        v: '5000000000000000000',
        source: 'blockscout',
      },
      {
        to_address: fx.addresses.faucetFunded,
        from_address: '0xb0000000000000000000000000000000000000ff',
        token: 'native',
        log_index: -1001,
        v: '1000000000000000000',
        source: 'blockscout',
      },
      {
        to_address: fx.addresses.faucetFunded,
        from_address: '0x4551b2a3de4f43e6613e23edf798ab4fb0211564',
        token: 'tusd8',
        log_index: 0,
        v: '1000000',
        source: 'blockscout',
      },
      {
        to_address: fx.addresses.topLevel,
        from_address: '0xb000000000000000000000000000000000000002',
        token: 'native',
        log_index: -1,
        v: '2000000000000000000',
        source: 'blockscout',
      },
      {
        to_address: fx.addresses.tokenOnly,
        from_address: '0xb000000000000000000000000000000000000003',
        token: 'tusd8',
        log_index: 3,
        v: '250000',
        source: 'blockscout',
      },
    ]);

    // paging: page 2 of the faucet-funded address's internal transactions was requested with page 1's next_page_params
    expect(seen).toContain(
      `/api/v2/addresses/${fx.addresses.faucetFunded}/internal-transactions?filter=to&block_number=3316800&index=1&items_count=50&transaction_index=0`,
    );
    expect(seen).toContain(
      `/api/v2/addresses/${fx.addresses.tokenOnly}/token-transfers?type=ERC-20&filter=to&token=${fx.token}`,
    );
    expect(blockscout.capped).toBe(false);
  });

  it('is idempotent: a re-run stores nothing new and keeps first_funder', async () => {
    const before = (await t.db.execute(sql`SELECT count(*)::int AS n FROM funding_transfers`)).rows[0] as { n: number };
    const ctx: WorkerContext = {
      db: t.db,
      cfg,
      blockscout: new BlockscoutClient({ apiUrl: base, fetchOptions: { allowHttp: true, allowPrivate: true } }),
    };
    await enqueue(t.db, 'funding.backfill', fundingJobKey(31337, fx.addresses.topLevel!), {
      chainId: 31337,
      address: fx.addresses.topLevel,
    });
    expect((await runQueueOnce(ctx, 'funding.backfill'))[0]?.ok).toBe(true);
    const after = (await t.db.execute(sql`SELECT count(*)::int AS n FROM funding_transfers`)).rows[0] as { n: number };
    expect(after.n).toBe(before.n);
  });

  it('caps paging at maxPages and flags it', async () => {
    const bs = new BlockscoutClient({
      apiUrl: base,
      fetchOptions: { allowHttp: true, allowPrivate: true },
      minIntervalMs: 0,
      maxPages: 1,
    });
    const rows = await bs.inbound(fx.addresses.faucetFunded!, fx.token);
    expect(bs.capped).toBe(true);
    expect(rows.filter((r) => r.token === 'native')).toHaveLength(1); // page 2 not read
  });

  it('an invalid address is a result, not a retry; no explorer and no RPC is a retryable error', async () => {
    await enqueue(t.db, 'funding.backfill', 'funding:bad', { chainId: 31337, address: 'not-an-address' });
    const [bad] = await runQueueOnce({ db: t.db, cfg }, 'funding.backfill');
    expect(bad).toMatchObject({ ok: true, result: { skipped: 'invalid address' } });

    await enqueue(t.db, 'funding.backfill', 'funding:norpc', { chainId: 31337, address: fx.addresses.nothing });
    const [norpc] = await runQueueOnce({ db: t.db, cfg }, 'funding.backfill');
    expect(norpc?.ok).toBe(false);
    expect(norpc?.error).toMatch(/no explorer API and no RPC client/);
  });

  it('removed rows reset first_funder to the next transfer, or NULL', async () => {
    await t.db.execute(
      sql`UPDATE funding_transfers SET removed = true WHERE to_address = ${fx.addresses.faucetFunded!} AND token = 'native'`,
    );
    await refreshFirstFunder(t.db, 31337, [fx.addresses.faucetFunded!]);
    const r1 = (
      await t.db.execute(sql`SELECT first_funder FROM agent_wallets WHERE address = ${fx.addresses.faucetFunded!}`)
    ).rows[0] as { first_funder: string };
    expect(r1.first_funder).toBe('0x4551b2a3de4f43e6613e23edf798ab4fb0211564');

    await t.db.execute(sql`UPDATE funding_transfers SET removed = true WHERE to_address = ${fx.addresses.topLevel!}`);
    await refreshFirstFunder(t.db, 31337);
    const r2 = (
      await t.db.execute(sql`SELECT first_funder FROM agent_wallets WHERE address = ${fx.addresses.topLevel!}`)
    ).rows[0] as { first_funder: string | null };
    expect(r2.first_funder).toBeNull();
    // a re-insert (e.g. the backfill re-run after a reorg) un-removes the row
    await insertFunding(t.db, 31337, [
      {
        txHash: '0x2200000000000000000000000000000000000000000000000000000000000002',
        logIndex: -1,
        from: '0xb000000000000000000000000000000000000002',
        to: fx.addresses.topLevel!,
        token: 'native',
        value: '2000000000000000000',
        blockNumber: 95,
        blockTime: null,
        source: 'blockscout',
      },
    ]);
    await refreshFirstFunder(t.db, 31337, [fx.addresses.topLevel!]);
    const r3 = (
      await t.db.execute(sql`SELECT first_funder FROM agent_wallets WHERE address = ${fx.addresses.topLevel!}`)
    ).rows[0] as { first_funder: string | null };
    expect(r3.first_funder).toBe('0xb000000000000000000000000000000000000002');
  });
});

describe('token stream on the dev chain', () => {
  let dc: DevChain;
  let t: TestDb;
  let idx: Indexer;

  beforeEach(async () => {
    [dc, t] = await Promise.all([startDevChain(), createTestDb()]);
    idx = new Indexer({ db: t.db, client: dc.publicClient, cfg: dc.cfg, confirmations: 3, logger: silent });
  });

  afterEach(async () => {
    await t?.drop();
    await dc?.stop();
  });

  const token = () => dc.cfg.paymentTokens[0]!.address;
  const firstFunder = async (address: string) =>
    (
      (
        await t.db.execute(
          sql`SELECT DISTINCT first_funder FROM agent_wallets WHERE address = ${address.toLowerCase()} AND role = 'owner'`,
        )
      ).rows as Array<{ first_funder: string | null }>
    ).map((r) => r.first_funder);

  it('indexes tUSD8 transfers into owners (final blocks only), enqueues one backfill per address, feeds the World', async () => {
    const funder = await newActor(dc, 3_000_000n);
    const owner = await newActor(dc);
    await send(dc, funder, token(), erc20Abi, 'transfer', [owner.address, 1_000_000n]);
    const agentId = await registerAgent(dc, owner);

    await idx.tick(); // registration indexed; the transfer block is not 3 deep yet
    expect(await firstFunder(owner.address)).toEqual([null]);
    const jobs = (await t.db.execute(sql`SELECT key, payload FROM jobs WHERE queue = 'funding.backfill' ORDER BY key`))
      .rows as Array<{ key: string; payload: { address: string } }>;
    // the deploy script's own agents get theirs too; exactly one for this owner
    expect(jobs.filter((j) => j.key === fundingJobKey(dc.chainId, owner.address))).toEqual([
      {
        key: fundingJobKey(dc.chainId, owner.address),
        payload: { chainId: dc.chainId, address: owner.address.toLowerCase() },
      },
    ]);

    await mine(dc.rpcUrl, 3);
    await idx.tick();
    expect(await firstFunder(owner.address)).toEqual([funder.address.toLowerCase()]);
    const cur = (await t.db.execute(sql`SELECT last_block FROM indexer_cursors WHERE stream = ${TOKEN_STREAM}`))
      .rows[0] as { last_block: string };
    const head = parseInt((await dc.publicClient.getBlockNumber()).toString(), 10);
    expect(parseInt(cur.last_block, 10)).toBe(head - 3 + 1);

    // replaying the agent (finality promotion, rebuild) does not re-arm the done backfill job
    const ctx: WorkerContext = { db: t.db, cfg: dc.cfg, client: dc.publicClient };
    const done = await runQueueOnce(ctx, 'funding.backfill', 50);
    expect(done.every((j) => j.ok)).toBe(true);
    expect(done.map((j) => j.result)).toContainEqual({ source: 'log', rows: 1, funder: funder.address.toLowerCase() });
    // the owner's first funder is backfilled next (depth 1), so the trust model's root-funder walk has its history
    const chained = (
      await t.db.execute(
        sql`SELECT payload FROM jobs WHERE queue = 'funding.backfill' AND key = ${fundingJobKey(dc.chainId, funder.address)}`,
      )
    ).rows as Array<{ payload: { address: string; depth: number } }>;
    expect(chained.map((j) => j.payload)).toEqual([
      { chainId: dc.chainId, address: funder.address.toLowerCase(), depth: 1 },
    ]);
    const ownerJob = async () =>
      (
        (
          await t.db.execute(
            sql`SELECT status FROM jobs WHERE queue = 'funding.backfill' AND key = ${fundingJobKey(dc.chainId, owner.address)}`,
          )
        ).rows as Array<{ status: string }>
      ).map((r) => r.status);
    await mine(dc.rpcUrl, 3);
    await idx.tick(); // finality promotion replays the agent: enqueueOnce leaves the done job alone
    expect(await ownerJob()).toEqual(['done']);
    await idx.rebuildFrom(0); // an operator rebuild re-arms it on purpose (rows above the rebuild point are re-read)
    expect(await ownerJob()).toEqual(['queued']);
    await idx.tick();
    expect(await firstFunder(owner.address)).toEqual([funder.address.toLowerCase()]);

    // the funding_transfers rows reach the trust-engine World (services/trust-scoring load.ts reads the same table)
    const rows = (
      await t.db.execute(
        sql`SELECT from_address, to_address, token, source FROM funding_transfers WHERE NOT removed AND to_address = ${owner.address.toLowerCase()}`,
      )
    ).rows;
    expect(rows).toEqual([
      {
        from_address: funder.address.toLowerCase(),
        to_address: owner.address.toLowerCase(),
        token: 'tusd8',
        source: 'log',
      },
    ]);
    expect(agentId).toBeGreaterThan(0n);
  });

  it('a reorg marks funding rows removed and first_funder follows the new chain', async () => {
    const funderA = await newActor(dc, 3_000_000n);
    const funderB = await newActor(dc, 3_000_000n);
    const owner = await newActor(dc);
    await mine(dc.rpcUrl, 4);
    await idx.tick();
    const snap = await snapshot(dc.rpcUrl);

    await send(dc, funderA, token(), erc20Abi, 'transfer', [owner.address, 1_000_000n]);
    await registerAgent(dc, owner);
    await mine(dc.rpcUrl, 3);
    await idx.tick();
    expect(await firstFunder(owner.address)).toEqual([funderA.address.toLowerCase()]);

    await revert(dc.rpcUrl, snap);
    await mine(dc.rpcUrl, 1);
    await send(dc, funderB, token(), erc20Abi, 'transfer', [owner.address, 2_000_000n]);
    await registerAgent(dc, owner);
    await mine(dc.rpcUrl, 6);
    await idx.tick();

    expect(await firstFunder(owner.address)).toEqual([funderB.address.toLowerCase()]);
    const rows = (
      await t.db.execute(
        sql`SELECT from_address, removed FROM funding_transfers WHERE to_address = ${owner.address.toLowerCase()} ORDER BY removed, from_address`,
      )
    ).rows as Array<{ from_address: string; removed: boolean }>;
    expect(rows).toEqual([
      { from_address: funderB.address.toLowerCase(), removed: false },
      { from_address: funderA.address.toLowerCase(), removed: true },
    ]);
    // the reorg re-armed the address's backfill job
    const job = (
      await t.db.execute(
        sql`SELECT status FROM jobs WHERE queue = 'funding.backfill' AND key = ${fundingJobKey(dc.chainId, owner.address)}`,
      )
    ).rows[0] as { status: string };
    expect(job.status).toBe('queued');
  });
});
