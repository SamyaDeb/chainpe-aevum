/**
 * E2E-10 Reorg: A's escrow funding is included (1 of 3 confirmations) while the miner is held; the proxy refuses to serve it
 * (PAYMENT_NOT_CONFIRMED). The chain is then reverted to a snapshot taken before the funding (anvil `evm_revert`) and new blocks are
 * mined at the same heights: the indexer rolls the payment back, and the same signed intent is submitted again — it lands with the
 * same paymentId, confirms, and only then does the proxy serve.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rawRpc } from '@chainpe-aevum/devkit';
import { agentPaymentEscrowAbi, requireContract, type Hex32 } from '@chainpe-aevum/shared';
import { PRICE, waitFor } from '../lib/fixtures.ts';
import { api, events, read } from '../lib/io.ts';
import { checkInvariants, setup, type Scenario } from '../lib/scenario.ts';
import { sql } from '../lib/stack.ts';

let c: Scenario;
let key: string;
let quote: Awaited<ReturnType<Scenario['consumerA']['payments']['quote']>>;
let firstTx: Hex32;

const callProxy = () =>
  fetch(c.endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-chainpe-request-id': quote.requestId,
      'x-chainpe-payment-id': quote.paymentId,
    },
    body: JSON.stringify({ question: 'reorg' }),
  });

beforeAll(async () => {
  c = await setup({ session: false });
  key = await c.s.apiKeyFor(c.f.ownerA);
}, 300_000);

afterAll(async () => c?.stop());

describe('E2E-10 reorg', () => {
  it('funding included but not confirmed: the proxy does not serve', async () => {
    c.s.pause('miner');
    await new Promise((r) => setTimeout(r, 700)); // let an in-flight empty block land
    const snap = (await rawRpc(c.s.dc.rpcUrl, 'evm_snapshot')) as string;
    quote = await c.consumerA.payments.quote(c.research, { mode: 'escrow' });
    await c.consumerA.payments.checkQuote(quote, PRICE);
    const sig = await c.consumerA.payments.signTokenAuthorization(quote.intent, quote.target);
    expect(
      (await api(c.s, `/payments/intents/${quote.intentId}/authorize`, { key, body: { tokenSignature: sig } })).status,
    ).toBe(200);
    expect((await api(c.s, `/payments/intents/${quote.intentId}/submit`, { key, body: {} })).status).toBe(202);
    await waitFor(
      async () => (await api<{ finality: string }>(c.s, `/payments/${quote.paymentId}`)).body.finality === 'included',
      30_000,
      'included',
    );
    const p = await api<{ txHash: Hex32; confirmations: number }>(c.s, `/payments/${quote.paymentId}`);
    firstTx = p.body.txHash;
    expect(p.body.confirmations).toBeLessThan(3);
    const esc = requireContract(c.s.dc.cfg, 'agentPaymentEscrow');
    expect(
      (await read<{ status: number }>(c.s, esc, agentPaymentEscrowAbi, 'getEscrow', [quote.paymentId])).status,
    ).toBe(1);
    const r = await callProxy();
    expect(r.status).toBe(402);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('PAYMENT_NOT_CONFIRMED');
    expect(c.backend.hits).toBe(0);
    (globalThis as { __snap?: string }).__snap = snap;
  });

  it('revert before 3 confirmations: the chain loses the funding, the DB rolls back', async () => {
    const esc = requireContract(c.s.dc.cfg, 'agentPaymentEscrow');
    // hold the relayer so the rollback is observed before anything is resent
    await c.s.drain('relayer', 'keeper');
    expect(await rawRpc(c.s.dc.rpcUrl, 'evm_revert', [(globalThis as { __snap?: string }).__snap])).toBe(true);
    expect(
      (await read<{ status: number }>(c.s, esc, agentPaymentEscrowAbi, 'getEscrow', [quote.paymentId])).status,
    ).toBe(0);
    expect(await c.s.dc.publicClient.getTransactionReceipt({ hash: firstTx }).catch(() => null)).toBeNull();
    c.s.resume('miner'); // new blocks at the same heights, different hashes → the indexer sees the reorg
    await waitFor(
      async () => (await c.s.q(sql`SELECT 1 FROM payments WHERE payment_id = ${quote.paymentId}`)).length === 0,
      60_000,
      'payment rolled back',
    ).catch(async (e: Error) => {
      const rows = await c.s.q(sql`SELECT finality, tx_hash FROM payments WHERE payment_id = ${quote.paymentId}`);
      const cursors = await c.s.q(sql`SELECT stream, last_block, last_block_hash, halted_reason FROM indexer_cursors`);
      const headers = await c.s.q(sql`SELECT number::text, hash FROM block_headers ORDER BY number DESC LIMIT 4`);
      const head = await c.s.dc.publicClient.getBlock();
      throw new Error(
        `${e.message}: ${JSON.stringify(rows)}; cursors ${JSON.stringify(cursors)}; headers ${JSON.stringify(headers)}; head ${head.number} ${head.hash}; metrics ${JSON.stringify(c.s.indexer.metrics)}; loop errors: ${c.s.errors.slice(-5).join(' | ')}`,
      );
    });
    expect((await api(c.s, `/payments/${quote.paymentId}`)).status).toBe(404);
    expect(c.backend.hits).toBe(0);
  });

  it('the same intent is resubmitted: same paymentId, confirmed, and only then served', async () => {
    c.s.resume('relayer', 'keeper');
    await api(c.s, `/payments/intents/${quote.intentId}/submit`, { key, body: {} });
    const st = await c.consumerA.payments.wait(quote.paymentId, { intentId: quote.intentId!, timeoutMs: 90_000 });
    expect(st.finality).toMatch(/confirmed|verified/);
    const esc = requireContract(c.s.dc.cfg, 'agentPaymentEscrow');
    const funded = await events(c.s, esc, agentPaymentEscrowAbi, 'EscrowFunded', { paymentId: quote.paymentId });
    expect(funded).toHaveLength(1); // canonical chain only
    const [i] = await c.s.q<{ status: string }>(sql`SELECT status FROM payment_intents WHERE id = ${quote.intentId!}`);
    expect(['included', 'confirmed']).toContain(i!.status);
    const r = await callProxy();
    expect(r.status).toBe(200);
    expect(c.backend.hits).toBe(1);
    await checkInvariants(c.s, [c.f.ownerA.address]);
  });
});
