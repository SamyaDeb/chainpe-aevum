/**
 * fetch workers on the Postgres jobs queue (SKIP LOCKED), hash checks (match / mismatch), schema validation, retry schedule.
 * A local HTTP server plays the provider's hosting (local mode: http + 127.0.0.1 allowed, as on the `local` network).
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { sql } from 'drizzle-orm';
import { keccak256, toBytes } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claim, enqueue, fail, retryDelayS } from '@chainpe-aevum/db';
import { createTestDb, type TestDb } from '@chainpe-aevum/devkit';
import { getNetwork, validateDocument } from '@chainpe-aevum/shared';
import { runQueueOnce, scheduleProbes, type WorkerContext } from '../src/workers.ts';

const REGISTRY = '0x' + '11'.repeat(20);
const cfg = getNetwork('local', {
  env: {},
  deployment: {
    network: 'local',
    chainId: 31337,
    token: { address: '0x' + '22'.repeat(20) },
    contracts: { identityRegistry: { proxy: REGISTRY } },
  },
});

let t: TestDb;
let server: Server;
let base: string;
const files = new Map<string, string>();
let ctx: WorkerContext;

const registration = (agentId: number, registry = REGISTRY) => ({
  type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
  name: 'Atlas',
  description: 'Research agent',
  services: [{ name: 'research', endpoint: `${base}/research` }],
  registrations: [{ agentId, agentRegistry: `eip155:31337:${registry}` }],
  chainpe: { version: '1', capabilities: ['research.summarize'] },
});
const metadata = {
  schema: 'chainpe.service.v1',
  name: 'research',
  category: 'research',
  title: 'Cited research brief',
  description: 'Brief with sources',
  pricing: { token: 'tUSD8', amountAtomic: '500000' },
  paymentModes: ['escrow'],
};

beforeAll(async () => {
  server = createServer((req, res) => {
    const body = files.get(req.url ?? '');
    if (body === undefined) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.method === 'HEAD' ? undefined : body);
    return undefined;
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t = await createTestDb();
  ctx = { db: t.db, cfg };
  expect(validateDocument('agent-registration', registration(7)).ok).toBe(true);
  expect(validateDocument('service-metadata', metadata).ok).toBe(true);
});

afterAll(async () => {
  await t?.drop();
  await new Promise<void>((r) => server.close(() => r()));
});

async function insertAgent(agentId: number, uri: string) {
  await t.db.execute(sql`
    INSERT INTO agents (chain_id, agent_id, identity_registry, owner, agent_uri, registered_block, registered_at)
    VALUES (31337, ${agentId}, ${REGISTRY}, ${'0x' + '33'.repeat(20)}, ${uri}, 1, now())`);
}

async function insertService(serviceId: string, hash: string, uri: string) {
  await t.db.execute(sql`
    INSERT INTO agent_services (chain_id, service_id, agent_id, name, category_hash, pay_to, token, price_atomic, modes,
      completion_window_s, review_window_s, endpoint, metadata_uri, metadata_hash, published_block, updated_block)
    VALUES (31337, ${serviceId}, 7, 'research', ${keccak256(toBytes('research'))}, ${'0x' + '33'.repeat(20)}, ${'0x' + '22'.repeat(20)},
      500000, 2, 600, 120, ${`${base}/research`}, ${uri}, ${hash}, 1, 1)`);
}

describe('fetch.registration', () => {
  it('valid file naming this agent → card_valid + display fields; matching /.well-known → domain_verified', async () => {
    const doc = JSON.stringify(registration(7));
    files.set('/agents/7.json', doc);
    files.set('/.well-known/agent-registration.json', doc);
    await insertAgent(7, `${base}/agents/7.json`);
    await enqueue(t.db, 'fetch.registration', 'agent:31337:7', {
      chainId: 31337,
      agentId: '7',
      uri: `${base}/agents/7.json`,
    });
    const [r] = await runQueueOnce(ctx, 'fetch.registration');
    expect(r).toMatchObject({ ok: true, result: { cardValid: true, domainVerified: true } });
    const a = (
      await t.db.execute(sql`SELECT card_valid, domain_verified, name, capabilities FROM agents WHERE agent_id = 7`)
    ).rows[0];
    expect(a).toEqual({ card_valid: true, domain_verified: true, name: 'Atlas', capabilities: ['research.summarize'] });
  });

  it('a file for another registry is not a valid card', async () => {
    files.set('/agents/8.json', JSON.stringify(registration(8, '0x' + '99'.repeat(20))));
    await insertAgent(8, `${base}/agents/8.json`);
    await enqueue(t.db, 'fetch.registration', 'agent:31337:8', {
      chainId: 31337,
      agentId: '8',
      uri: `${base}/agents/8.json`,
    });
    const [r] = await runQueueOnce(ctx, 'fetch.registration');
    expect(r).toMatchObject({ ok: true, result: { cardValid: false } });
  });
});

describe('fetch.metadata (keccak vs metadataHash)', () => {
  it('match → metadata_valid, metadata stored, category slug verified', async () => {
    const body = JSON.stringify(metadata);
    files.set('/meta/ok.json', body);
    const hash = keccak256(toBytes(body));
    const sid = '0x' + 'a1'.repeat(32);
    await insertService(sid, hash, `${base}/meta/ok.json`);
    await enqueue(t.db, 'fetch.metadata', `m:${sid}`, {
      chainId: 31337,
      serviceId: sid,
      uri: `${base}/meta/ok.json`,
      hash,
    });
    const [r] = await runQueueOnce(ctx, 'fetch.metadata');
    expect(r).toMatchObject({ ok: true, result: { hashOk: true, schemaOk: true } });
    const s = (
      await t.db.execute(
        sql`SELECT metadata_valid, category_slug, metadata->>'title' AS title FROM agent_services WHERE service_id = ${sid}`,
      )
    ).rows[0];
    expect(s).toEqual({ metadata_valid: true, category_slug: 'research', title: 'Cited research brief' });
  });

  it('mismatch → metadata_valid false, nothing stored, not retried', async () => {
    files.set('/meta/bad.json', JSON.stringify({ ...metadata, title: 'tampered' }));
    const hash = keccak256(toBytes(JSON.stringify(metadata)));
    const sid = '0x' + 'a2'.repeat(32);
    await insertService(sid, hash, `${base}/meta/bad.json`);
    await enqueue(t.db, 'fetch.metadata', `m:${sid}`, {
      chainId: 31337,
      serviceId: sid,
      uri: `${base}/meta/bad.json`,
      hash,
    });
    const [r] = await runQueueOnce(ctx, 'fetch.metadata');
    expect(r).toMatchObject({ ok: true, result: { hashOk: false } });
    const s = (await t.db.execute(sql`SELECT metadata_valid, metadata FROM agent_services WHERE service_id = ${sid}`))
      .rows[0];
    expect(s).toEqual({ metadata_valid: false, metadata: null });
    const j = (await t.db.execute(sql`SELECT status FROM jobs WHERE key = ${`m:${sid}`}`)).rows[0];
    expect(j).toEqual({ status: 'done' });
  });
});

describe('fetch.evidence (keccak vs evidenceHash)', () => {
  it('match → stored in evidence_objects; mismatch → audit_log entry', async () => {
    const ev = JSON.stringify({ hello: 'evidence' });
    files.set('/ev/1.json', ev);
    const good = keccak256(toBytes(ev));
    await enqueue(t.db, 'fetch.evidence', `evidence:${good}`, {
      chainId: 31337,
      kind: 'evidence',
      uri: `${base}/ev/1.json`,
      hash: good,
      paymentId: '0x' + 'b1'.repeat(32),
    });
    const bad = '0x' + 'cc'.repeat(32);
    await enqueue(t.db, 'fetch.evidence', `evidence:${bad}`, {
      chainId: 31337,
      kind: 'evidence',
      uri: `${base}/ev/1.json`,
      hash: bad,
      paymentId: '0x' + 'b2'.repeat(32),
    });
    const res = await runQueueOnce(ctx, 'fetch.evidence');
    expect(res.map((r) => (r.result as { hashOk: boolean }).hashOk).sort()).toEqual([false, true]);
    expect((await t.db.execute(sql`SELECT size FROM evidence_objects WHERE hash = ${good}`)).rows).toEqual([
      { size: ev.length },
    ]);
    expect(
      (await t.db.execute(sql`SELECT action, subject FROM audit_log WHERE action = 'hash_mismatch'`)).rows,
    ).toEqual([{ action: 'hash_mismatch', subject: '0x' + 'b2'.repeat(32) }]);
  });
});

describe('retry schedule and queue semantics', () => {
  it('network failures retry after 1 m, 5 m, 30 m, then every 6 h', async () => {
    expect([1, 2, 3, 4, 9].map(retryDelayS)).toEqual([60, 300, 1800, 21600, 21600]);
    await enqueue(t.db, 'fetch.metadata', 'm:missing', {
      chainId: 31337,
      serviceId: '0x' + 'a3'.repeat(32),
      uri: `${base}/nope.json`,
      hash: '0x' + '00'.repeat(32),
    });
    const now = new Date('2026-11-16T00:00:00Z');
    const [r] = await runQueueOnce({ ...ctx, now: () => now }, 'fetch.metadata');
    expect(r!.ok).toBe(false);
    expect(r!.error).toContain('HTTP 404');
    expect(r!.retryAt!.getTime() - now.getTime()).toBe(60_000);
    const j = (await t.db.execute(sql`SELECT status, attempts FROM jobs WHERE key = 'm:missing'`)).rows[0];
    expect(j).toEqual({ status: 'queued', attempts: 1 });
    expect((await fail(t.db, { id: 0, attempts: 2 }, 'x', now)).getTime() - now.getTime()).toBe(300_000);
  });

  it('concurrent workers never claim the same job (FOR UPDATE SKIP LOCKED)', async () => {
    for (let i = 0; i < 20; i++) await enqueue(t.db, 'fetch.evidence', `skip:${i}`, { i });
    const [a, b] = await Promise.all([claim(t.db, 'fetch.evidence', 15), claim(t.db, 'fetch.evidence', 15)]);
    const ids = [...a, ...b].map((j) => j.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(20);
  });

  it('probe.service records reachability and availability_24h, then re-arms', async () => {
    await t.db.execute(sql`UPDATE agent_services SET active = false`);
    const sid = '0x' + 'a4'.repeat(32);
    await insertService(sid, '0x' + '00'.repeat(32), '');
    files.set('/research', '{}');
    expect(await scheduleProbes(ctx, 600)).toBe(1);
    const [r] = await runQueueOnce(ctx, 'probe.service');
    expect(r).toMatchObject({ ok: true, result: { ok: true, status: 200 } });
    const s = (await t.db.execute(sql`SELECT availability_24h FROM agent_services WHERE service_id = ${sid}`)).rows[0];
    expect(s).toEqual({ availability_24h: '1.0000' });
    const j = (await t.db.execute(sql`SELECT status FROM jobs WHERE key = ${`probe:${sid}`}`)).rows[0];
    expect(j).toEqual({ status: 'queued' });
  });
});
