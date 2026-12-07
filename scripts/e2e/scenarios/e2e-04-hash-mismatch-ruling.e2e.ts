/**
 * E2E-04 Output hash mismatch → dispute → ruling: B's edge returns a different body than the evidence its proxy committed; A's SDK
 * detects `keccak256(body) != evidence.outputHash` and auto-disputes (session-signed `disputeEscrow`, relayed); the arbiter rules
 * 10000 through the dispute desk (`chainpe admin dispute resolve`) → full refund to the vault → the keeper's `claimRefund` credits
 * ownerA; B's dispute (X) and service-success (S) components fall.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort } from '@chainpe-aevum/devkit';
import { agentPaymentEscrowAbi, paymentPolicyAbi, requireContract, toAtomic, type Hex32 } from '@chainpe-aevum/shared';
import { PRICE, waitFor } from '../lib/fixtures.ts';
import { api, cli, events, read, startProviderProxy, type ProviderProxy } from '../lib/io.ts';
import { checkInvariants, setup, type Scenario } from '../lib/scenario.ts';
import { sql } from '../lib/stack.ts';
import { startTamperingEdge } from '../lib/tamper.ts';

let c: Scenario;
let proxy: ProviderProxy;
let edge: { close(): Promise<void> };
let paymentId: Hex32, requestId: Hex32;
let before: Record<string, string>;

const components = async () =>
  (
    await c.s.q<{ components: Record<string, string> }>(
      sql`SELECT components FROM trust_scores WHERE agent_id = ${c.agentB.toString()}`,
    )
  )[0]?.components ?? {};

beforeAll(async () => {
  c = await setup({ proxy: false });
  const proxyPort = await freePort();
  proxy = await startProviderProxy(c.s, {
    key: c.f.ownerBKey,
    apiKey: await c.s.apiKeyFor(c.f.ownerB),
    serviceId: c.research,
    target: c.backend.url,
    port: proxyPort,
  });
  edge = await startTamperingEdge(parseInt(new URL(c.endpoint).port, 10), proxy.url);
  await waitFor(async () => (await components()).S !== undefined, 60_000, 'B scored');
  before = await components();
}, 300_000);

afterAll(async () => {
  await edge?.close();
  await proxy?.close();
  await c?.stop();
});

describe('E2E-04 output hash mismatch → dispute → ruling', () => {
  it('the SDK detects the mismatch and auto-disputes through the vault (session-signed, relayed)', async () => {
    const agent = await c.s.sdk(undefined, { agentId: c.agentA, apiKeyFrom: c.f.ownerA });
    const r = await agent.request(c.research, {
      body: { question: 'q' },
      maxAmount: PRICE,
      viaPolicy: { sessionKey: c.f.sessionA, owner: c.f.ownerA },
      timeoutMs: 60_000,
    });
    paymentId = r.paymentId;
    requestId = r.requestId;
    expect(r.evidence).toMatchObject({ matched: false });
    expect(r.confirmed).toBeUndefined();
    expect(r.disputed).toMatch(/^0x[0-9a-f]{64}$/);
    expect(c.backend.hits).toBe(1);
    // chain: DisputeOpened by the vault (the escrow's payer), relayed for the session key
    const esc = requireContract(c.s.dc.cfg, 'agentPaymentEscrow');
    const pol = requireContract(c.s.dc.cfg, 'paymentPolicy');
    const [d] = await events<{ opener: string }>(c.s, esc, agentPaymentEscrowAbi, 'DisputeOpened', { paymentId });
    expect(d!.args.opener).toBe(pol);
    expect(d!.transactionHash).toBe(r.disputed);
    expect((await read<{ status: number }>(c.s, esc, agentPaymentEscrowAbi, 'getEscrow', [paymentId])).status).toBe(5);
    // DB + API
    await waitFor(async () => (await agent.requests.status(requestId)).status === 'disputed');
    await waitFor(async () => (await c.s.q(sql`SELECT 1 FROM disputes WHERE payment_id = ${paymentId}`)).length === 1);
    const list = await api<{ data: Array<{ paymentId: string }> }>(c.s, '/disputes', {
      key: await c.s.apiKeyFor(c.f.arbiter.account as never),
    });
    expect(list.body.data.map((x) => x.paymentId.toLowerCase())).toContain(paymentId.toLowerCase());
  });

  it('the arbiter rules 10000 (`chainpe admin dispute resolve`) → full refund to the vault → claimRefund credits ownerA', async () => {
    const pol = requireContract(c.s.dc.cfg, 'paymentPolicy');
    const esc = requireContract(c.s.dc.cfg, 'agentPaymentEscrow');
    const r = await cli(
      c.s,
      { key: c.f.arbiterKey, apiKey: await c.s.apiKeyFor(c.f.arbiter.account as never) },
      '--yes',
      'admin',
      'dispute',
      'resolve',
      paymentId,
      '--payer-share-bps',
      '10000',
      '--note',
      'served output does not match the committed evidence hash',
      '--delivered',
      'no',
      '--matches',
      'no',
      '--validator',
      'none',
    );
    expect(r.code, r.output).toBe(0);
    expect(r.json!.data).toMatchObject({
      sent: true,
      payerShareBps: 10000,
      toPayerAtomic: '500000',
      toPayToAtomic: '0',
    });
    expect(r.output).not.toContain(c.f.arbiterKey.slice(2));
    const [res] = await events<{ payerShareBps: number; toPayer: bigint; toPayTo: bigint; byTimeout: boolean }>(
      c.s,
      esc,
      agentPaymentEscrowAbi,
      'DisputeResolved',
      { paymentId },
    );
    expect(res!.args).toMatchObject({ payerShareBps: 10000, toPayer: PRICE, toPayTo: 0n, byTimeout: false });
    await waitFor(
      async () => (await events(c.s, pol, paymentPolicyAbi, 'RefundCredited', { paymentId })).length === 1,
      60_000,
      'claimRefund',
    );
    expect(await read<bigint>(c.s, pol, paymentPolicyAbi, 'balanceOf', [c.f.ownerA.address])).toBe(toAtomic('5'));
    await waitFor(async () => (await c.consumerA.requests.status(requestId)).status === 'resolved');
    const [dr] = await c.s.q<{ status: string; payer_share_bps: number }>(
      sql`SELECT status, payer_share_bps FROM disputes WHERE payment_id = ${paymentId}`,
    );
    expect(dr).toMatchObject({ status: 'resolved', payer_share_bps: 10000 });
    await checkInvariants(c.s, [c.f.ownerA.address]);
  });

  it("B's dispute (X) and service-success (S) components fall", async () => {
    await waitFor(
      async () => {
        const now = await components();
        return parseFloat(now.X!) < parseFloat(before.X!) && parseFloat(now.S!) < parseFloat(before.S!); // eslint-disable-line no-restricted-globals -- 0..1 score components, not money
      },
      60_000,
      'X and S recomputed',
    );
  });
});
