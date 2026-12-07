/**
 * on the dev chain: an attacker pays the victim's requestId first (1 unit, on the attacker's own service). On chain the victim's
 * payment still settles (key = payer + payerAgentId + requestId); off chain the indexer keeps two requests under one requestId, the API
 * asks for the payer to disambiguate, and the attacker's copied requestId does not take the victim's feedback slot.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Actor,
  giveFeedback,
  newActor,
  payDirect,
  paymentCall,
  publishService,
  registerAgent,
  signedIntent,
} from '@chainpe-aevum/devkit';
import { chainPePaymentAbi, requireContract, type Hex32 } from '@chainpe-aevum/shared';
import { call, startHarness, type Harness } from './helpers.ts';

let h: Harness;
let victim: Actor;
let attacker: Actor;
let victimAgent: bigint;
let attackerAgent: bigint;
let provider: bigint;
let rid: Hex32;
let victimPid: Hex32;
let attackerPid: Hex32;

beforeAll(async () => {
  h = await startHarness();
  const relayer = await newActor(h.dc);
  const p = await newActor(h.dc);
  provider = await registerAgent(h.dc, p);
  const serviceId = await publishService(h.dc, p, provider, { name: 'research', price: 500_000n, modes: 3 });
  victim = await newActor(h.dc, 1_000_000n);
  victimAgent = await registerAgent(h.dc, victim);
  attacker = await newActor(h.dc, 1_000n);
  attackerAgent = await registerAgent(h.dc, attacker);
  const cheap = await publishService(h.dc, attacker, attackerAgent, { name: 'cheap', price: 1n, modes: 3 });

  // the victim's quoted request (not sent yet): its requestId leaks
  const quoted = await signedIntent(h.dc, victim, {
    serviceId,
    payeeAgentId: provider,
    payerAgentId: victimAgent,
    payTo: p.address,
    amount: 500_000n,
    mode: 'direct',
  });
  rid = quoted.intent.requestId;
  const a = await payDirect(h.dc, relayer, attacker, {
    serviceId: cheap,
    payeeAgentId: attackerAgent,
    payerAgentId: attackerAgent,
    payTo: attacker.address,
    amount: 1n,
    requestId: rid,
  });
  attackerPid = a.paymentId;
  const v = await payDirect(h.dc, relayer, victim, {
    serviceId,
    payeeAgentId: provider,
    payerAgentId: victimAgent,
    payTo: p.address,
    amount: 500_000n,
    requestId: rid,
  });
  victimPid = v.paymentId;
  await paymentCall(h.dc, attacker, 'confirmService', [attackerPid, 1]);
  await paymentCall(h.dc, victim, 'confirmService', [victimPid, 1]);
  await giveFeedback(h.dc, attacker, provider, 0n, rid); // tries to use the victim's slot on the provider
  await giveFeedback(h.dc, victim, provider, 95n, rid);
  await h.index();
  await h.index();
}, 600_000);
afterAll(async () => h?.stop());

describe('request key = (payer, payerAgentId, requestId)', () => {
  it('on chain: both payments exist under their own key', async () => {
    const paymentOf = (payer: Actor, agent: bigint) =>
      h.dc.publicClient.readContract({
        address: requireContract(h.dc.cfg, 'chainPePayment'),
        abi: chainPePaymentAbi,
        functionName: 'paymentOf',
        args: [payer.address, agent, rid],
      });
    expect(await paymentOf(attacker, attackerAgent)).toBe(attackerPid);
    expect(await paymentOf(victim, victimAgent)).toBe(victimPid);
    expect(attackerPid).not.toBe(victimPid);
  });

  it('indexer: two requests and two payments under one requestId, each bound to its own payment', async () => {
    const rows = (
      await h.t.db
        .execute(sql`SELECT payer::text, payer_agent_id::text, payment_id, provider_agent_id::text FROM service_requests
        WHERE chain_id = ${h.dc.chainId} AND request_id = ${rid} ORDER BY payer_agent_id`)
    ).rows as Array<{ payer: string; payer_agent_id: string; payment_id: string; provider_agent_id: string }>;
    const byAgent = new Map(rows.map((r) => [r.payer_agent_id, r]));
    expect(rows).toHaveLength(2);
    expect(byAgent.get(victimAgent.toString())).toMatchObject({
      payer: victim.address.toLowerCase(),
      payment_id: victimPid,
      provider_agent_id: provider.toString(),
    });
    expect(byAgent.get(attackerAgent.toString())).toMatchObject({
      payer: attacker.address.toLowerCase(),
      payment_id: attackerPid,
    });
    const pays = await h.t.db.execute(
      sql`SELECT count(*)::int AS n FROM payments WHERE chain_id = ${h.dc.chainId} AND request_id = ${rid}`,
    );
    expect((pays.rows[0] as { n: number }).n).toBe(2);
  });

  it('API: a bare requestId is ambiguous; payer + payerAgentId pick the request', async () => {
    const amb = await call(h, 'GET', `/requests/${rid}`);
    expect(amb.status).toBe(409);
    expect(amb.json.error.code).toBe('REQUEST_AMBIGUOUS');
    expect(amb.json.error.details.candidates).toHaveLength(2);
    const r = await call(h, 'GET', `/requests/${rid}?payer=${victim.address}&payerAgentId=${victimAgent}`);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      requestId: rid,
      paymentId: victimPid,
      providerAgentId: provider.toString(),
      payerAgentId: victimAgent.toString(),
      status: 'confirmed',
    });
    const none = await call(h, 'GET', `/requests/${rid}?payer=${victim.address}&payerAgentId=999`);
    expect(none.status).toBe(404);
  });

  it('feedback: the victim counts; the attacker cannot take the slot with the copied requestId', async () => {
    const fb = (
      await h.t.db.execute(sql`SELECT client::text, counted, rejection_reason FROM reputation_feedback
        WHERE chain_id = ${h.dc.chainId} AND request_id = ${rid} AND agent_id = ${provider.toString()}::numeric`)
    ).rows as Array<{ client: string; counted: boolean; rejection_reason: string | null }>;
    const by = new Map(fb.map((r) => [r.client, r]));
    expect(by.get(victim.address.toLowerCase())).toMatchObject({ counted: true, rejection_reason: null });
    expect(by.get(attacker.address.toLowerCase())).toMatchObject({
      counted: false,
      rejection_reason: 'CLIENT_MISMATCH',
    });
  });
});
