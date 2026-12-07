/**
 * ranking.changed. Unit: the position diff. Integration: real trust scores from the M4 worker on the dev
 * chain; a new provider earns its first score, the hub re-ranks the category and emits exactly the moves that GET /services shows
 * (before vs after), and nothing when a trust run changes no position.
 */
import { sql } from 'drizzle-orm';
import { keccak256, toBytes } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { newActor, payDirect, paymentCall, publishService, registerAgent, type Actor } from '@chainpe-aevum/devkit';
import { MODEL_V1 } from '@chainpe-aevum/trust-engine';
import { TrustWorker } from '@chainpe-aevum/trust-scoring';
import { positionChanges, rankingChanges } from '../src/domain/ranking.ts';
import { call, startHarness, type Harness } from './helpers.ts';

describe('positionChanges / rankingChanges (pure)', () => {
  const agentOf = (id: string) => id.replace('s', 'a');
  it('reports only the services whose 1-based position changed', () => {
    expect(positionChanges('research', ['s1', 's2', 's3'], ['s1', 's2', 's3'], agentOf)).toEqual([]);
    expect(positionChanges('research', ['s1', 's2', 's3'], ['s2', 's1', 's3'], agentOf)).toEqual([
      { category: 'research', serviceId: 's2', agentId: 'a2', oldRank: 2, newRank: 1 },
      { category: 'research', serviceId: 's1', agentId: 'a1', oldRank: 1, newRank: 2 },
    ]);
  });
  it('a service entering or leaving the listing has a null rank on that side', () => {
    expect(positionChanges('x', ['s1'], ['s2', 's1'], agentOf)).toEqual([
      { category: 'x', serviceId: 's2', agentId: 'a2', oldRank: null, newRank: 1 },
      { category: 'x', serviceId: 's1', agentId: 'a1', oldRank: 1, newRank: 2 },
    ]);
    expect(positionChanges('x', ['s1', 's2'], ['s1'], agentOf)).toEqual([
      { category: 'x', serviceId: 's2', agentId: 'a2', oldRank: 2, newRank: null },
    ]);
  });
  it('only moves within the top 20 are announced', () => {
    const ids = Array.from({ length: 25 }, (_, i) => `s${i + 1}`);
    const swapped = [...ids];
    [swapped[22], swapped[23]] = [swapped[23]!, swapped[22]!]; // positions 23 ↔ 24
    expect(positionChanges('x', ids, swapped, agentOf)).toEqual([]);
    const climbed = [ids[24]!, ...ids.slice(0, 24)]; // #25 → #1: everyone in the top 20 moves down one
    const ch = positionChanges('x', ids, climbed, agentOf);
    expect(ch[0]).toMatchObject({ serviceId: 's25', oldRank: 25, newRank: 1 });
    expect(ch.map((c) => c.newRank)).toEqual(Array.from({ length: 21 }, (_, i) => i + 1)); // s20 (20 → 21) is still reported
  });

  it('rankingChanges re-ranks with the previous scores of the updated agents only', () => {
    const c = (serviceId: string, agentId: string, score: number) => ({
      serviceId,
      agentId,
      priceAtomic: 100n,
      score,
      confidence: 50,
      textRank: null,
      availability24h: null,
      flags: [],
    });
    const now = [c('0x01', '1', 70), c('0x02', '2', 60)];
    // agent 2 was at 80 before this run: it led, now it is second
    expect(rankingChanges('r', now, new Map([['2', { score: 80, confidence: 50 }]]))).toEqual([
      { category: 'r', serviceId: '0x01', agentId: '1', oldRank: 2, newRank: 1 },
      { category: 'r', serviceId: '0x02', agentId: '2', oldRank: 1, newRank: 2 },
    ]);
    // a small score change that keeps the order emits nothing
    expect(rankingChanges('r', now, new Map([['2', { score: 61, confidence: 50 }]]))).toEqual([]);
  });
});

describe('ranking.changed over /v1/ws', () => {
  let h: Harness;
  let worker: TrustWorker;
  let relayer: Actor;
  const payers: Actor[] = [];
  const payerAgents: bigint[] = [];
  const mk = async (name: string, price: bigint, category: string, jobs: number) => {
    const a = await newActor(h.dc);
    const agentId = await registerAgent(h.dc, a);
    const serviceId = await publishService(h.dc, a, agentId, { name, price, category, modes: 3 });
    for (let i = 0; i < jobs; i++) {
      const d = await payDirect(h.dc, relayer, payers[i]!, {
        serviceId,
        payeeAgentId: agentId,
        payerAgentId: payerAgents[i]!,
        payTo: a.address,
        amount: price,
      });
      await paymentCall(h.dc, payers[i]!, 'confirmService', [d.paymentId, 1]);
    }
    return { agentId, serviceId };
  };
  const markValid = () =>
    h.t.db.execute(sql`UPDATE agent_services SET metadata_valid = true,
      category_slug = CASE WHEN category_hash = ${keccak256(toBytes('research'))} THEN 'research' ELSE 'translation' END,
      metadata = jsonb_build_object('title', name || ' brief', 'description', 'a paid agent service')`);
  const order = async () =>
    ((await call(h, 'GET', '/services?category=research')).json.data as Array<{ serviceId: string }>).map(
      (s) => s.serviceId,
    );

  beforeAll(async () => {
    h = await startHarness();
    relayer = await newActor(h.dc);
    for (let i = 0; i < 3; i++) payers.push(await newActor(h.dc, 5_000_000n));
    for (const p of payers) payerAgents.push(await registerAgent(h.dc, p));
    await mk('research-pro', 500_000n, 'research', 3);
    await mk('research-new', 400_000n, 'research', 0);
    await mk('translate', 100_000n, 'translation', 1);
    await h.index();
    await h.index();
    await markValid();
    worker = new TrustWorker({
      db: h.t.db,
      chainId: h.dc.chainId,
      spec: MODEL_V1,
      trust: { neutralFunders: [], sharedHostSuffixes: [], chainpeValidators: [] },
    });
    await worker.recompute();
  });
  afterAll(async () => h?.stop());

  it('a new provider earns its first score: the moves equal GET /services before vs after; per-category topics', async () => {
    const got = { all: [] as unknown[], research: [] as unknown[], translation: [] as unknown[] };
    const open = async (topics: string[], sink: unknown[]) => {
      const ws = new WebSocket(h.wsUrl);
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString()) as { type: string; data: unknown };
        if (m.type === 'ranking.changed') sink.push(m.data);
      });
      await new Promise<void>((r) => ws.on('open', () => r()));
      const ack = new Promise<void>((r) =>
        ws.on('message', (d) => {
          if ((JSON.parse(d.toString()) as { type: string }).type === 'subscribed') r();
        }),
      );
      ws.send(JSON.stringify({ op: 'subscribe', topics }));
      await ack;
      return ws;
    };
    const sockets = [
      await open(['ranking'], got.all),
      await open(['ranking:research'], got.research),
      await open(['ranking:translation'], got.translation),
    ];

    // a third research provider with 3 confirmed jobs; indexed but not scored yet (listed with score null → last)
    const star = await mk('research-star', 450_000n, 'research', 3);
    await h.index();
    await h.index();
    await markValid();
    const before = await order();
    expect(before.at(-1)).toBe(star.serviceId);

    await worker.recompute([star.agentId.toString()]); // NOTIFY trust_updates → hub
    const after = await order();
    expect(after).not.toEqual(before);
    const agentOf = new Map(
      (
        (await call(h, 'GET', '/services?category=research')).json.data as Array<{ serviceId: string; agentId: string }>
      ).map((s) => [s.serviceId, s.agentId]),
    );
    const expected = positionChanges('research', before, after, (id) => agentOf.get(id)!);
    expect(expected.length).toBeGreaterThan(0);
    await expect.poll(() => got.all.length, { timeout: 10_000 }).toBe(expected.length);
    expect(got.all).toEqual(expected);
    expect(got.research).toEqual(expected);
    expect(expected.find((e) => e.serviceId === star.serviceId)).toMatchObject({
      oldRank: before.length,
      newRank: after.indexOf(star.serviceId) + 1,
    });
    expect(got.translation).toEqual([]);

    // a trust run that moves nothing (same inputs, same scores) emits nothing
    got.all.length = 0;
    const direct = await h.ws.hub.rankingUpdates({ chainId: h.dc.chainId, agentIds: [star.agentId.toString()] });
    expect(direct).toEqual(expected); // still measured against the previous run: the same moves (stateless)
    await worker.recompute([star.agentId.toString()]);
    expect(await h.ws.hub.rankingUpdates({ chainId: h.dc.chainId, agentIds: [star.agentId.toString()] })).toEqual([]);
    await new Promise((r) => setTimeout(r, 1_000));
    // the direct call above published `expected` once more; the worker's own NOTIFY published nothing
    expect(got.all).toEqual(expected);
    for (const ws of sockets) ws.close();
  });

  it('bad ranking topics are refused; no subscriber → no work', async () => {
    const ws = new WebSocket(h.wsUrl);
    const msgs: Array<{ type: string; data: { code?: string } }> = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString()) as (typeof msgs)[number]));
    await new Promise<void>((r) => ws.on('open', () => r()));
    ws.send(JSON.stringify({ op: 'subscribe', topics: ['ranking:Bad Topic!'] }));
    await expect.poll(() => msgs.find((m) => m.type === 'error')?.data.code).toBe('VALIDATION_ERROR');
    ws.close();
    await expect.poll(() => h.ws.hub.clients.size).toBe(0);
    expect(await h.ws.hub.rankingUpdates({ chainId: h.dc.chainId, agentIds: ['1'] })).toEqual([]);
  });
});
