/**
 * E2E-09 Sybil ring. Two groups of three agents, each group funded by ONE wallet, paying each other around a cycle (equal amounts,
 * closing within the hour, 4 rounds) and rating every job 100 (lib/ring.ts):
 *   - the "fleet" registers within minutes (common funder + same-time registration = two weak signals → one cluster): SYBIL_CLUSTER
 *     (HIGH) + CIRCULAR_FLOW; their mutual ratings are same-cluster and do not lift them;
 *   - the "ring" registers a day apart (only the funder links them, so they stay separate nodes): COLLUSION_RING (CRITICAL) +
 *     CIRCULAR_FLOW, capped at 39 and hidden from the default marketplace.
 * Every member scores ≤ 39 despite 100-point ratings; an honest new agent (B) keeps the 43 prior and stays listed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api } from '../lib/io.ts';
import { seedRing, type RingMember } from '../lib/ring.ts';
import { settleAndScore } from '../lib/fixtures.ts';
import { setup, type Scenario } from '../lib/scenario.ts';
import { sql } from '../lib/stack.ts';

let c: Scenario;
let fleet: RingMember[], ring: RingMember[];

const flags = async (agentId: bigint) =>
  (
    await c.s.q<{ code: string }>(
      sql`SELECT code FROM trust_risk_flags WHERE agent_id = ${agentId.toString()} AND active ORDER BY code`,
    )
  ).map((r) => r.code);

beforeAll(async () => {
  c = await setup({ proxy: false, session: false });
  c.s.pause('validator');
  const a = await seedRing(c.s, { size: 3, rounds: 4, registerTogether: true, host: 'fleet' });
  const b = await seedRing(c.s, { size: 3, rounds: 4, registerTogether: false, host: 'ring' });
  fleet = a.members;
  ring = b.members;
  await settleAndScore(c.s, b.lastEventBlock);
}, 300_000);

afterAll(async () => c?.stop());

describe('E2E-09 sybil ring', () => {
  it('chain + DB: one wallet funded every member (first_funder), every job confirmed and rated 100', async () => {
    for (const g of [fleet, ring]) {
      const rows = await c.s.q<{ first_funder: string | null }>(
        sql`SELECT DISTINCT first_funder FROM agent_wallets WHERE agent_id IN (${sql.join(
          g.map((m) => sql`${m.agentId.toString()}`),
          sql`, `,
        )}) AND role = 'owner'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.first_funder).toMatch(/^0x[0-9a-f]{40}$/);
    }
    const [fb] = await c.s.q<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM reputation_feedback WHERE value = 100 AND agent_id IN (${sql.join(
        [...fleet, ...ring].map((m) => sql`${m.agentId.toString()}`),
        sql`, `,
      )})`,
    );
    expect(fb!.n).toBe('24'); // 2 groups × 3 hops × 4 rounds
  });

  it('the fleet is one cluster: SYBIL_CLUSTER + CIRCULAR_FLOW, score capped (≤ 39)', async () => {
    for (const m of fleet) {
      expect(await flags(m.agentId)).toEqual(expect.arrayContaining(['SYBIL_CLUSTER', 'CIRCULAR_FLOW']));
      const t = await api<{ score: number; flags: Array<{ code: string }> }>(c.s, `/trust/${m.agentId}`);
      expect(t.body.score).toBeLessThanOrEqual(39);
    }
    const [cl] = await c.s.q<{ n: string }>(
      sql`SELECT count(DISTINCT cluster_id)::text AS n FROM agent_clusters WHERE agent_id IN (${sql.join(
        fleet.map((m) => sql`${m.agentId.toString()}`),
        sql`, `,
      )})`,
    );
    expect(cl!.n).toBe('1');
  });

  it('the ring: COLLUSION_RING (CRITICAL) + CIRCULAR_FLOW, capped at 39, committed on-chain with the risk flags', async () => {
    for (const m of ring) {
      expect(await flags(m.agentId)).toEqual(expect.arrayContaining(['COLLUSION_RING', 'CIRCULAR_FLOW']));
      const [t] = await c.s.q<{ score: number; risk_flags_mask: number }>(
        sql`SELECT score, risk_flags_mask FROM trust_scores WHERE agent_id = ${m.agentId.toString()}`,
      );
      expect(t!.score).toBeLessThanOrEqual(39);
      expect(t!.risk_flags_mask & (1 << 3)).not.toBe(0); // COLLUSION_RING bit
      const onchain = await c.consumerA.trust.onchain(m.agentId);
      expect(onchain?.score).toBe(t!.score);
    }
  });

  it('the ring is hidden from the default marketplace (CRITICAL); the fleet and the honest B stay listed', async () => {
    const r = await api<{ data: Array<{ agentId: string; provider: { score: number } }> }>(
      c.s,
      '/services?category=research&includeUnverified=true',
    );
    const listed = new Set(r.body.data.map((x) => x.agentId));
    for (const m of ring) expect(listed.has(m.agentId.toString())).toBe(false);
    for (const m of fleet) expect(listed.has(m.agentId.toString())).toBe(true);
    expect(listed.has(c.agentB.toString())).toBe(true);
    expect(r.body.data.find((x) => x.agentId === c.agentB.toString())!.provider.score).toBeGreaterThanOrEqual(43); // no cap: B is not linked to either group
  });
});
