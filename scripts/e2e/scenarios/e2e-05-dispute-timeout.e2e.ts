/**
 * E2E-05 Dispute timeout: a disputed escrow (auto-dispute on a hash mismatch, through the vault), the arbiter stays silent; 7 days
 * later the keeper calls `resolveDisputeTimeout` → 50/50 (I-7: toPayer + toPayTo == amount); the payer half lands in the vault and
 * the keeper's `claimRefund` credits it to ownerA; walletB receives the other half.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort } from '@chainpe-aevum/devkit';
import { agentPaymentEscrowAbi, paymentPolicyAbi, requireContract, toAtomic, type Hex32 } from '@chainpe-aevum/shared';
import { PRICE, waitFor } from '../lib/fixtures.ts';
import { events, read, startProviderProxy, tusd8, type ProviderProxy } from '../lib/io.ts';
import { checkInvariants, setup, type Scenario } from '../lib/scenario.ts';
import { sql } from '../lib/stack.ts';
import { startTamperingEdge } from '../lib/tamper.ts';

let c: Scenario;
let proxy: ProviderProxy;
let edge: { close(): Promise<void> };
let paymentId: Hex32, requestId: Hex32;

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
}, 300_000);

afterAll(async () => {
  await edge?.close();
  await proxy?.close();
  await c?.stop();
});

describe('E2E-05 dispute timeout', () => {
  it('a disputed escrow, the arbiter silent for 7 days → resolveDisputeTimeout 50/50 by the keeper (I-7) → claimRefund of the payer half', async () => {
    const agent = await c.s.sdk(undefined, { agentId: c.agentA, apiKeyFrom: c.f.ownerA });
    const r = await agent.request(c.research, {
      body: { question: 'q' },
      maxAmount: PRICE,
      viaPolicy: { sessionKey: c.f.sessionA, owner: c.f.ownerA },
      timeoutMs: 60_000,
    });
    paymentId = r.paymentId;
    requestId = r.requestId;
    expect(r.disputed).toMatch(/^0x/);
    const esc = requireContract(c.s.dc.cfg, 'agentPaymentEscrow');
    const pol = requireContract(c.s.dc.cfg, 'paymentPolicy');
    const e = await read<{ disputeDeadline: bigint; status: number }>(c.s, esc, agentPaymentEscrowAbi, 'getEscrow', [
      paymentId,
    ]);
    expect(e.status).toBe(5);
    const b0 = await tusd8(c.s, c.f.walletB.address);
    // 6 days: still disputed (the keeper must not act early)
    await c.s.clock.warp(6 * 86_400);
    await new Promise((x) => setTimeout(x, 2500));
    expect((await read<{ status: number }>(c.s, esc, agentPaymentEscrowAbi, 'getEscrow', [paymentId])).status).toBe(5);
    // past the 7-day dispute deadline
    await c.s.clock.setTime(parseInt(e.disputeDeadline.toString(), 10) + 1);
    await waitFor(
      async () => (await events(c.s, pol, paymentPolicyAbi, 'RefundCredited', { paymentId })).length === 1,
      60_000,
      'claimRefund',
    );
    const [res] = await events<{ payerShareBps: number; toPayer: bigint; toPayTo: bigint; byTimeout: boolean }>(
      c.s,
      esc,
      agentPaymentEscrowAbi,
      'DisputeResolved',
      { paymentId },
    );
    expect(res!.args).toMatchObject({ payerShareBps: 5000, byTimeout: true });
    expect(res!.args.toPayer + res!.args.toPayTo).toBe(PRICE); // I-7
    expect((await c.s.dc.publicClient.getTransaction({ hash: res!.transactionHash })).from.toLowerCase()).toBe(
      c.s.relayerAddress.toLowerCase(),
    );
    expect(await tusd8(c.s, c.f.walletB.address)).toBe(b0 + res!.args.toPayTo);
    expect(await read<bigint>(c.s, pol, paymentPolicyAbi, 'balanceOf', [c.f.ownerA.address])).toBe(
      toAtomic('4.5') + res!.args.toPayer,
    );
    // DB + API
    await waitFor(async () => (await c.consumerA.requests.status(requestId)).status === 'resolved');
    const st = await c.consumerA.requests.status(requestId);
    expect(st).toMatchObject({ status: 'resolved' });
    await waitFor(
      async () =>
        (await c.s.q<{ status: string }>(sql`SELECT status FROM disputes WHERE payment_id = ${paymentId}`))[0]
          ?.status === 'resolved_timeout',
    );
    await checkInvariants(c.s, [c.f.ownerA.address]);
  });
});
