/**
 * E2E-07 Duplicate and replay (A's EOA, direct EIP-3009):
 *   - the same intent submitted twice to the API → the relayer sends it once (same paymentId, one PaymentSettled, one tx);
 *   - a new salt with the same requestId → `RequestAlreadyPaid` (I-5);
 *   - the token signature replayed on-chain directly → reverts (the authorization nonce is the intent hash: used once).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BaseError, ContractFunctionRevertedError, type Hex } from 'viem';
import { freePort, newActor } from '@chainpe-aevum/devkit';
import {
  chainPePaymentAbi,
  hashIntent,
  randomBytes32,
  receiveAuthorizationFromConfig,
  requireContract,
  toAtomic,
  type Hex32,
} from '@chainpe-aevum/shared';
import { researchMeta, waitFor } from '../lib/fixtures.ts';
import { api, events, tusd8 } from '../lib/io.ts';
import { checkInvariants, setup, type Scenario } from '../lib/scenario.ts';
import { sql } from '../lib/stack.ts';

const PRICE = toAtomic('0.05');
let c: Scenario;
let direct: Hex32;
let key: string;
let quote: Awaited<ReturnType<Scenario['consumerA']['payments']['quote']>>;
let signature: Hex;

/** the custom error a call reverts with (simulation, nothing sent) */
async function revertName(f: () => Promise<unknown>): Promise<string> {
  try {
    await f();
  } catch (e) {
    const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    if (r instanceof ContractFunctionRevertedError) return r.data?.errorName ?? r.reason ?? 'reverted';
    return 'reverted';
  }
  return 'ok';
}

beforeAll(async () => {
  c = await setup({ proxy: false, session: false });
  const port = await freePort();
  direct = (
    await c.providerB.services.publish(
      {
        name: 'research-direct',
        price: PRICE,
        category: 'research',
        modes: ['direct'],
        endpoint: `http://127.0.0.1:${port}/research`,
        metadata: researchMeta('research-direct', PRICE, ['direct']),
      },
      c.agentB,
    )
  ).serviceId;
  await waitFor(async () => !!(await c.consumerA.services.get(direct).catch(() => null)), 60_000, 'service indexed');
  key = await c.s.apiKeyFor(c.f.ownerA);
}, 300_000);

afterAll(async () => c?.stop());

describe('E2E-07 duplicate and replay', () => {
  it('the same intent submitted twice → same paymentId, one tx (relayer idempotency)', async () => {
    quote = await c.consumerA.payments.quote(direct, { mode: 'direct' });
    await c.consumerA.payments.checkQuote(quote, PRICE);
    signature = await c.consumerA.payments.signTokenAuthorization(quote.intent, quote.target);
    const auth = await api(c.s, `/payments/intents/${quote.intentId}/authorize`, {
      key,
      body: { tokenSignature: signature },
    });
    expect(auth.status).toBe(200);
    const s1 = await api<{ status: string }>(c.s, `/payments/intents/${quote.intentId}/submit`, { key, body: {} });
    const s2 = await api<{ status: string }>(c.s, `/payments/intents/${quote.intentId}/submit`, { key, body: {} });
    expect(s1.status).toBe(202);
    expect(s2.status).toBe(202);
    const intent = await api<{ paymentId: string }>(c.s, `/payments/intents/${quote.intentId}`, { key });
    expect(intent.body.paymentId).toBe(quote.paymentId);
    const st = await c.consumerA.payments.wait(quote.paymentId, { intentId: quote.intentId!, timeoutMs: 60_000 });
    expect(st.finality).toMatch(/confirmed|verified/);
    // a third submit after confirmation is still idempotent
    const s3 = await api<{ status: string; txHash: string }>(c.s, `/payments/intents/${quote.intentId}/submit`, {
      key,
      body: {},
    });
    expect(s3.status).toBe(202);
    const pay = requireContract(c.s.dc.cfg, 'chainPePayment');
    const settled = await events(c.s, pay, chainPePaymentAbi, 'PaymentSettled', { paymentId: quote.paymentId });
    expect(settled).toHaveLength(1);
    expect(s3.body.txHash).toBe(settled[0]!.transactionHash);
    const [i] = await c.s.q<{ status: string; submit_attempts: number; tx_hash: string }>(
      sql`SELECT status, submit_attempts, tx_hash FROM payment_intents WHERE id = ${quote.intentId!}`,
    );
    expect(i).toMatchObject({ submit_attempts: 1, tx_hash: settled[0]!.transactionHash });
    expect(await c.s.q(sql`SELECT 1 FROM payments WHERE request_id = ${quote.requestId}`)).toHaveLength(1);
  });

  it('a new salt with the same requestId → RequestAlreadyPaid; nothing moves', async () => {
    const pay = requireContract(c.s.dc.cfg, 'chainPePayment');
    const now = (await c.s.dc.publicClient.getBlock()).timestamp;
    const intent = { ...quote.intent, salt: randomBytes32(), validAfter: now - 60n, validBefore: now + 600n };
    expect(hashIntent(intent, { chainId: c.s.dc.chainId, verifyingContract: pay })).not.toBe(quote.paymentId);
    const sig = await c.f.ownerA.signTypedData(receiveAuthorizationFromConfig(c.s.dc.cfg, intent, pay));
    const relayer = await newActor(c.s.dc);
    const a0 = await tusd8(c.s, c.f.ownerA.address);
    const name = await revertName(() =>
      c.s.dc.publicClient.simulateContract({
        account: relayer.account,
        address: pay,
        abi: chainPePaymentAbi,
        functionName: 'settleWithAuthorization',
        args: [intent, sig],
      }),
    );
    expect(name).toBe('RequestAlreadyPaid');
    expect(await tusd8(c.s, c.f.ownerA.address)).toBe(a0);
  });

  it('the token signature replayed on-chain directly → reverts; a sent replay fails and changes nothing', async () => {
    const pay = requireContract(c.s.dc.cfg, 'chainPePayment');
    const relayer = await newActor(c.s.dc);
    const name = await revertName(() =>
      c.s.dc.publicClient.simulateContract({
        account: relayer.account,
        address: pay,
        abi: chainPePaymentAbi,
        functionName: 'settleWithAuthorization',
        args: [quote.intent, signature],
      }),
    );
    expect(name).not.toBe('ok');
    const a0 = await tusd8(c.s, c.f.ownerA.address);
    const b0 = await tusd8(c.s, c.f.walletB.address);
    // send it anyway (no simulation): the tx reverts on-chain
    const hash = await relayer.wallet.writeContract({
      account: relayer.account,
      chain: relayer.wallet.chain,
      address: pay,
      abi: chainPePaymentAbi,
      functionName: 'settleWithAuthorization',
      args: [quote.intent, signature],
      gas: 500_000n,
    });
    const rc = await c.s.dc.publicClient.waitForTransactionReceipt({ hash });
    expect(rc.status).toBe('reverted');
    expect(await tusd8(c.s, c.f.ownerA.address)).toBe(a0);
    expect(await tusd8(c.s, c.f.walletB.address)).toBe(b0);
    expect(await events(c.s, pay, chainPePaymentAbi, 'PaymentSettled', { paymentId: quote.paymentId })).toHaveLength(1);
    await checkInvariants(c.s, [c.f.ownerA.address]);
  });
});
