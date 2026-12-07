/**
 * E2E-08 Feedback without eligibility: a stranger (never paid B) rates B 100 with a fake `tag2` (`cp:<random requestId>`) on the
 * real ReputationRegistry. The indexer stores it with `counted = false (NO_ELIGIBILITY)`, the API shows it as not counted, and the
 * trust worker's recompute leaves B's score, confidence and F unchanged.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { giveFeedback, newActor } from '@chainpe-aevum/devkit';
import { randomBytes32, requireContract, reputationRegistryAbi } from '@chainpe-aevum/shared';
import { waitFor } from '../lib/fixtures.ts';
import { api, events } from '../lib/io.ts';
import { setup, type Scenario } from '../lib/scenario.ts';
import { sql } from '../lib/stack.ts';

let c: Scenario;
type Row = { score: number; confidence: number; components: Record<string, string> };
let before: Row;
let rows0: number;

beforeAll(async () => {
  c = await setup({ proxy: false, session: false });
  before = (
    await c.s.q<Row>(
      sql`SELECT score, confidence, components FROM trust_scores WHERE agent_id = ${c.agentB.toString()}`,
    )
  )[0]!;
  rows0 = (await c.s.q(sql`SELECT 1 FROM trust_score_history WHERE agent_id = ${c.agentB.toString()}`)).length;
}, 300_000);

afterAll(async () => c?.stop());

describe('E2E-08 feedback without eligibility', () => {
  it('a stranger rates B with a fake tag2 → indexed with counted = false (NO_ELIGIBILITY)', async () => {
    const stranger = await newActor(c.s.dc);
    const fake = randomBytes32();
    const rc = await giveFeedback(c.s.dc, stranger, c.agentB, 100n, fake);
    // chain: the registry accepted it (ERC-8004 lets anyone rate)
    const rep = requireContract(c.s.dc.cfg, 'reputationRegistry');
    const fb = (
      await events<{ agentId: bigint; clientAddress: string }>(c.s, rep, reputationRegistryAbi, 'NewFeedback')
    ).filter((e) => e.transactionHash === rc.transactionHash);
    expect(fb).toHaveLength(1);
    // DB
    await waitFor(
      async () =>
        (await c.s.q(sql`SELECT 1 FROM reputation_feedback WHERE client = ${stranger.address.toLowerCase()}`))
          .length === 1,
    );
    const [row] = await c.s.q<{ counted: boolean; rejection_reason: string; tag2: string }>(
      sql`SELECT counted, rejection_reason, tag2 FROM reputation_feedback WHERE client = ${stranger.address.toLowerCase()}`,
    );
    expect(row).toMatchObject({ counted: false, rejection_reason: 'NO_ELIGIBILITY', tag2: `cp:${fake}` });
    // API
    const list = await api<{ data: Array<{ client: string; counted: boolean; rejectionReason: string }> }>(
      c.s,
      `/agents/${c.agentB}/feedback`,
    );
    expect(list.body.data.find((x) => x.client.toLowerCase() === stranger.address.toLowerCase())).toMatchObject({
      counted: false,
      rejectionReason: 'NO_ELIGIBILITY',
    });
    expect((await api<{ counted: number }>(c.s, `/agents/${c.agentB}/reputation`)).body.counted).toBe(0);
  });

  it('the trust worker recomputes B: score, confidence and F unchanged', async () => {
    await waitFor(
      async () =>
        (await c.s.q(sql`SELECT 1 FROM trust_score_history WHERE agent_id = ${c.agentB.toString()}`)).length > rows0,
      60_000,
      'B recomputed after the feedback',
    );
    const [after] = (await c.s.q(
      sql`SELECT score, confidence, components FROM trust_scores WHERE agent_id = ${c.agentB.toString()}`,
    )) as Array<typeof before>;
    expect(after!.score).toBe(before.score);
    expect(after!.confidence).toBe(before.confidence);
    expect(after!.components.F).toBe(before.components.F);
    expect((await api<{ score: number }>(c.s, `/trust/${c.agentB}`)).body.score).toBe(43);
  });
});
