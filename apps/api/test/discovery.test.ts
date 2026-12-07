/**
 * DIS-01: /services?q=…&maxPriceAtomic=… returns ranked listings from Postgres FTS + filters, ranked by REAL trust scores
 * the providers earn them with confirmed direct jobs on the dev chain and the trust worker computes trust_scores.
 */
import { sql } from 'drizzle-orm';
import { keccak256, toBytes } from 'viem';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { newActor, payDirect, paymentCall, publishService, registerAgent, type Actor } from '@chainpe-aevum/devkit';
import { MODEL_V1 } from '@chainpe-aevum/trust-engine';
import { TrustWorker } from '@chainpe-aevum/trust-scoring';
import { call, startHarness, type Harness } from './helpers.ts';

let h: Harness;
const ids: Record<string, `0x${string}`> = {};
const agents: Record<string, bigint> = {};
beforeAll(async () => {
  h = await startHarness();
  const relayer = await newActor(h.dc);
  const payers: Actor[] = [];
  for (let i = 0; i < 3; i++) payers.push(await newActor(h.dc, 5_000_000n));
  const payerAgents = await Promise.all(payers.map((p) => registerAgent(h.dc, p)));
  const mk = async (name: string, price: bigint, category: string, jobs: number) => {
    const a = await newActor(h.dc);
    const agentId = await registerAgent(h.dc, a);
    agents[name] = agentId;
    ids[name] = await publishService(h.dc, a, agentId, { name, price, category, modes: 3 });
    for (let i = 0; i < jobs; i++) {
      const d = await payDirect(h.dc, relayer, payers[i]!, {
        serviceId: ids[name]!,
        payeeAgentId: agentId,
        payerAgentId: payerAgents[i]!,
        payTo: a.address,
        amount: price,
      });
      await paymentCall(h.dc, payers[i]!, 'confirmService', [d.paymentId, 1]);
    }
    return agentId;
  };
  await mk('research-pro', 500_000n, 'research', 3);
  await mk('research-new', 400_000n, 'research', 0);
  await mk('research-pricey', 1_500_000n, 'research', 2);
  const flagged = await mk('research-ring', 100_000n, 'research', 3);
  await mk('translate', 100_000n, 'translation', 1);
  await h.index();
  await h.index();
  // metadata: mark valid with a title (the fetch worker does this in production)
  await h.t.db
    .execute(sql`UPDATE agent_services SET metadata_valid = true, category_slug = CASE WHEN category_hash = ${keccak256(toBytes('research'))} THEN 'research' ELSE 'translation' END,
    metadata = jsonb_build_object('title', name || ' brief', 'description', 'a paid agent service')`);
  // real trust scores from the M4 worker (no fixture rows)
  const worker = new TrustWorker({
    db: h.t.db,
    chainId: h.dc.chainId,
    spec: MODEL_V1,
    trust: { neutralFunders: [], sharedHostSuffixes: [], chainpeValidators: [] },
  });
  await worker.recompute();
  // a CRITICAL flag on one provider: a real ring needs a payment cycle (covered by TE-07 and the graph fixtures); here the
  // flag row stands for the graph job's output so that the route's "CRITICAL hidden" filter is exercised on real rows
  await h.t.db.execute(sql`
    INSERT INTO trust_risk_flags (chain_id, agent_id, code, severity, evidence) VALUES (31337, ${flagged.toString()}, 'COLLUSION_RING', 'critical', '{"key":"t"}')`);
});
afterAll(async () => h?.stop());

it('DIS-01: q + maxPriceAtomic filter, ranked by trust; CRITICAL hidden; deterministic', async () => {
  const r = await call(h, 'GET', '/services?q=research&maxPriceAtomic=1000000');
  expect(r.status).toBe(200);
  expect(r.json.data.map((x: { name: string }) => x.name)).toEqual(['research-pro', 'research-new']);
  const pro = (
    await h.t.db.execute(sql`SELECT score FROM trust_scores WHERE agent_id = ${agents['research-pro']!.toString()}`)
  ).rows[0] as { score: number };
  expect(pro.score).toBeGreaterThan(43); // earned with 3 confirmed jobs; the new provider stays at the cold-start 43
  expect(r.json.data[0]).toMatchObject({
    priceAtomic: '500000',
    modes: ['escrow', 'direct'],
    provider: { score: pro.score },
  });
  expect(r.json.data[1]).toMatchObject({ provider: { score: 43 } });
  expect(r.json.data[0].rank).toBeGreaterThan(r.json.data[1].rank);
  const again = await call(h, 'GET', '/services?q=research&maxPriceAtomic=1000000');
  expect(again.json).toEqual(r.json);
  const all = await call(h, 'GET', '/services?category=research&includeCritical=true');
  expect(all.json.data.map((x: { name: string }) => x.name)).toContain('research-ring');
  const def = await call(h, 'GET', '/services?category=research');
  expect(def.json.data.map((x: { name: string }) => x.name)).not.toContain('research-ring');
  const cat = await call(h, 'GET', '/services?category=translation');
  expect(cat.json.data.map((x: { name: string }) => x.name)).toEqual(['translate']);
  const page = await call(h, 'GET', '/services?category=research&limit=1');
  expect(page.json.nextCursor).not.toBeNull();
  const p2 = await call(h, 'GET', `/services?category=research&limit=1&cursor=${page.json.nextCursor}`);
  expect(p2.json.data[0].name).not.toBe(page.json.data[0].name);
  expect(ids['research-pro']).toBeDefined();
});
