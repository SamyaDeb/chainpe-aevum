/**
 * One nonce that is reserved but never mined freezes every later transaction of the relayer, ChainPe payments included. No path may leave one:
 * a refused or unaffordable send rolls its reservation back, a given-up transaction is replaced, and an unowned hole is found and filled.
 * Plus the x402 queue rules: final failures only with confirmations, and x402 never in front of ChainPe work.
 */
import { sql } from 'drizzle-orm';
import { InsufficientFundsError, createWalletClient, http } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestDb,
  fundAccount,
  mine,
  newActor,
  publishService,
  rawRpc,
  registerAgent,
  signedIntent,
  startDevChain,
  x402Payment,
  type Actor,
  type DevChain,
  type TestDb,
} from '@chainpe-aevum/devkit';
import { fiatTokenAbi, paymentToken, transferWithAuthorizationData, type Hex32 } from '@chainpe-aevum/shared';
import { Relayer, X402_ROWS_PER_PASS, processX402, submitX402, trackX402 } from '../src/index.ts';

let dc: DevChain;
let t: TestDb;
let provider: Actor, payer: Actor;
let agentId: bigint, serviceId: Hex32;
const account = privateKeyToAccount(generatePrivateKey()); // throwaway, in memory only

const mk = (o: Partial<ConstructorParameters<typeof Relayer>[0]> = {}) =>
  new Relayer({ db: t.db, cfg: dc.cfg, client: dc.publicClient, account, x402: true, stuckAfterMs: 60_000, ...o });
const count = (blockTag: 'latest' | 'pending' = 'latest') =>
  dc.publicClient.getTransactionCount({ address: account.address, blockTag });
const next = async () =>
  parseInt(String((await t.db.execute(sql`SELECT next_nonce::text AS n FROM relayer_nonces`)).rows[0]?.n), 10);

async function intent() {
  const s = await signedIntent(dc, payer, {
    serviceId,
    payeeAgentId: agentId,
    payTo: provider.address,
    amount: 5_000n,
    mode: 'direct',
  });
  const j = Object.fromEntries(Object.entries(s.intent).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]));
  const r = await t.db.execute(sql`
    INSERT INTO payment_intents (chain_id, intent_hash, request_id, target, intent, amount_atomic, status, token_signature, valid_before)
    VALUES (31337, ${s.paymentId}, ${s.intent.requestId}, ${s.target.toLowerCase()}, ${JSON.stringify(j)}::jsonb, 5000, 'signed',
      ${s.signature}, now() + interval '10 minutes') RETURNING id`);
  return (r.rows[0] as { id: string }).id;
}
async function x402(o: { validBefore?: bigint } = {}) {
  const p = await x402Payment(dc, payer, { serviceId, ...o });
  const a = p.authorization;
  const r = await t.db.execute(sql`
    INSERT INTO x402_settlements (chain_id, asset, from_address, nonce, service_id, pay_to, value_atomic, valid_after, valid_before, signature)
    VALUES (31337, ${paymentToken(dc.cfg).address.toLowerCase()}, ${a.from.toLowerCase()}, ${a.nonce}, ${serviceId}, ${a.to.toLowerCase()},
      ${a.value.toString()}::numeric, ${a.validAfter.toString()}::numeric, ${a.validBefore.toString()}::numeric, ${p.signature}) RETURNING id`);
  return { id: (r.rows[0] as { id: string }).id, ...p };
}
const status = async (table: 'payment_intents' | 'x402_settlements', id: string) =>
  (
    await t.db.execute(
      sql`SELECT status, last_error_code AS code, tx_hash, tx_nonce::int AS nonce FROM ${sql.identifier(table)} WHERE id = ${id}`,
    )
  ).rows[0] as { status: string; code: string | null; tx_hash: string | null; nonce: number | null };
const automine = (on: boolean) => rawRpc(dc.rpcUrl, 'evm_setAutomine', [on]);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  [dc, t] = await Promise.all([startDevChain(), createTestDb()]);
  dc.cfg = { ...dc.cfg, confirmations: 3 };
  provider = await newActor(dc);
  payer = await newActor(dc, 20_000_000n);
  await fundAccount(dc, account.address);
  agentId = await registerAgent(dc, provider);
  serviceId = await publishService(dc, provider, agentId, { price: 5_000n, modes: 3 });
  expect(await mk().submitIntent(await intent())).toBe('sent'); // creates the nonce row
});
afterEach(async () => {
  await automine(true);
  await mine(dc.rpcUrl, 4);
  await t.db.execute(sql`DELETE FROM x402_settlements`);
  await t.db.execute(sql`DELETE FROM payment_intents WHERE status IN ('signed','submitted')`);
});
afterAll(async () => {
  await t?.drop();
  await dc?.stop();
});

describe('a send that did not happen reserves nothing', () => {
  it.each([
    ['out of gas', new InsufficientFundsError(), 'paused', 'signed'],
    ['out of gas, another client wording', new Error('insufficient funds for gas * price + value'), 'paused', 'signed'],
    ['refused by the node', new Error('intrinsic gas too low'), 'failed', 'failed'],
  ])('ChainPe payment, %s', async (_n, error, result, left) => {
    const id = await intent();
    const before = await next();
    const r = mk();
    Object.assign(r.wallet, { sendTransaction: async () => Promise.reject(error) });
    expect(await r.submitIntent(id)).toBe(result);
    expect(await next()).toBe(before);
    expect((await status('payment_intents', id)).status).toBe(left);
    // the next payment uses that nonce and is mined
    const other = await intent();
    expect(await mk().submitIntent(other)).toBe('sent');
    expect(await count()).toBe(before + 1);
  });

  it('consumer action: out of gas and refusal', async () => {
    const row = async () =>
      (
        (
          await t.db.execute(sql`
            INSERT INTO consumer_actions (chain_id, payment_id, request_id, kind, session_key, deadline, data, signature)
            VALUES (31337, ${`0x${'0a'.repeat(32)}`}, ${`0x${'0b'.repeat(32)}`}, 'confirmEscrow', ${payer.address.toLowerCase()}, 99999999999, '{}', '0x00')
            RETURNING id`)
        ).rows[0] as { id: string }
      ).id;
    const client = new Proxy(dc.publicClient, {
      get: (c, k) =>
        k === 'call' ? async () => ({}) : k === 'estimateGas' ? async () => 50_000n : (Reflect.get(c, k) as unknown),
    }) as typeof dc.publicClient;
    for (const [error, result] of [
      [new InsufficientFundsError(), 'paused'],
      [new Error('intrinsic gas too low'), 'failed'],
    ] as const) {
      const before = await next();
      const r = mk({ client });
      Object.assign(r.wallet, { sendTransaction: async () => Promise.reject(error) });
      expect(await r.submitAction(await row())).toBe(result);
      expect(await next()).toBe(before);
      await t.db.execute(sql`DELETE FROM consumer_actions`);
    }
  });

  it('an unreachable node leaves the payment queued instead of failing it', async () => {
    const id = await intent();
    const client = new Proxy(dc.publicClient, {
      get: (c, k) =>
        k === 'call'
          ? async () => Promise.reject(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))
          : (Reflect.get(c, k) as unknown),
    }) as typeof dc.publicClient;
    await expect(mk({ client }).submitIntent(id)).rejects.toThrow();
    expect((await status('payment_intents', id)).status).toBe('signed');
  });
});

describe('a given-up transaction does not block the ones behind it', () => {
  it('x402: dropped from the mempool, then expired → replaced; the ChainPe payment behind it is mined', async () => {
    const now = (await dc.publicClient.getBlock()).timestamp;
    const x = await x402({ validBefore: now + 60n });
    await automine(false);
    const r = mk();
    expect(await submitX402(r, x.id)).toBe('sent');
    const tx = await status('x402_settlements', x.id);
    await rawRpc(dc.rpcUrl, 'anvil_dropTransaction', [tx.tx_hash]);
    const id = await intent();
    expect(await r.submitIntent(id)).toBe('sent');
    const mined = await count();
    expect(tx.nonce).toBe(mined);
    await dc.testClient.increaseTime({ seconds: 120 });
    await mine(dc.rpcUrl, 1);
    expect(await count()).toBe(mined); // frozen: the payment waits behind the hole
    // expired, but with 1 confirmation that is not final
    expect(await trackX402(r, x.id)).toBe('submitted');
    await mine(dc.rpcUrl, 2);
    expect(await trackX402(r, x.id)).toBe('failed');
    expect((await status('x402_settlements', x.id)).code).toBe('INTENT_EXPIRED');
    await mine(dc.rpcUrl, 1);
    expect(await count()).toBe(mined + 2);
    expect(await r.track(id)).toBe('included');
  });

  it('x402: somebody else made the transfer while ours was lost → settled with theirs, our nonce is filled', async () => {
    const x = await x402();
    await automine(false);
    const r = mk();
    expect(await submitX402(r, x.id)).toBe('sent');
    const tx = await status('x402_settlements', x.id);
    await rawRpc(dc.rpcUrl, 'anvil_dropTransaction', [tx.tx_hash]);
    await automine(true);
    const runner = await newActor(dc);
    const a = x.authorization;
    const theirs = await runner.wallet.sendTransaction({
      account: runner.account,
      chain: runner.wallet.chain!,
      to: paymentToken(dc.cfg).address,
      data: transferWithAuthorizationData(a, x.signature),
    });
    expect(await trackX402(r, x.id)).toBe('included');
    expect(await status('x402_settlements', x.id)).toMatchObject({ tx_hash: theirs, nonce: null });
    expect(await count()).toBe(tx.nonce! + 1);
  });

  it('a ChainPe payment that was bumped three times and expired frees its nonce too', async () => {
    const id = await intent();
    await automine(false);
    const r = mk({ stuckAfterMs: 1 });
    expect(await r.submitIntent(id)).toBe('sent');
    const mined = await count();
    for (let i = 0; i < 4; i++) {
      await wait(5);
      await r.track(id);
    }
    await rawRpc(dc.rpcUrl, 'anvil_dropTransaction', [(await status('payment_intents', id)).tx_hash]);
    await dc.testClient.increaseTime({ seconds: 3600 });
    await mine(dc.rpcUrl, 4);
    expect(await r.track(id)).toBe('failed');
    expect(await status('payment_intents', id)).toMatchObject({ status: 'expired', code: 'INTENT_EXPIRED' });
    await mine(dc.rpcUrl, 1);
    expect(await count()).toBe(mined + 1);
  });

  it('a payment whose nonce was spent without paying fails instead of being re-sent forever', async () => {
    const id = await intent();
    await automine(false);
    const r = mk({ stuckAfterMs: 1 });
    expect(await r.submitIntent(id)).toBe('sent');
    const { tx_hash, nonce } = await status('payment_intents', id);
    await rawRpc(dc.rpcUrl, 'anvil_dropTransaction', [tx_hash]);
    const wallet = createWalletClient({ account, transport: http(dc.rpcUrl) });
    await wallet.sendTransaction({ chain: null, to: account.address, value: 0n, gas: 21_000n, nonce: nonce! });
    await mine(dc.rpcUrl, 1);
    await wait(5);
    expect(await r.track(id).catch(() => 'threw')).not.toBe('failed'); // spent, but not deep enough to be final
    expect((await status('payment_intents', id)).status).toBe('submitted');
    await mine(dc.rpcUrl, 4);
    await wait(5);
    expect(await r.track(id)).toBe('failed');
    expect(await status('payment_intents', id)).toMatchObject({ status: 'failed', code: 'REVERTED' });
  });

  it('one payment that always throws stops neither the others nor the tracking', async () => {
    const bad = await intent();
    await t.db.execute(sql`UPDATE payment_intents SET intent = '{}'::jsonb WHERE id = ${bad}`);
    const good = await intent();
    const stuck = await intent();
    expect(await mk().submitIntent(stuck)).toBe('sent');
    const r = mk();
    await r.processOnce();
    await mine(dc.rpcUrl, 4);
    await r.processOnce();
    for (const id of [good, stuck])
      expect(['included', 'confirmed']).toContain((await status('payment_intents', id)).status);
    expect((await status('payment_intents', bad)).status).not.toBe('confirmed');
  });

  it('a hole nobody owns (lost transaction, crash) is found and filled; owned nonces are left alone', async () => {
    const mined = await count();
    await t.db.execute(sql`UPDATE relayer_nonces SET next_nonce = ${mined + 2}`);
    const r = mk({ stuckAfterMs: 30 });
    const id = await intent();
    expect(await r.submitIntent(id)).toBe('sent'); // waits at mined + 2
    await r.healNonces(); // sees the hole
    expect(await count()).toBe(mined);
    await wait(40);
    await r.healNonces();
    await mine(dc.rpcUrl, 1);
    expect(await count()).toBe(mined + 3);
    expect(await r.track(id)).toBe('included');
    await r.healNonces();
    expect(await count('pending')).toBe(mined + 3);
  });
});

describe('x402 behind ChainPe', () => {
  it('at most two rows per pass, oldest first, and none while a ChainPe payment waits', async () => {
    const rows = [await x402(), await x402(), await x402(), await x402(), await x402()];
    const states = async () => Promise.all(rows.map(async (x) => (await status('x402_settlements', x.id)).status));
    const id = await intent();
    await processX402(mk());
    expect(await states()).toEqual(Array(5).fill('signed'));
    await mk().submitIntent(id);
    await processX402(mk());
    expect(X402_ROWS_PER_PASS).toBe(2);
    expect(await states()).toEqual(['submitted', 'submitted', 'signed', 'signed', 'signed']);
    for (let i = 0; i < 15; i++) {
      await processX402(mk());
      await mine(dc.rpcUrl, 1);
    }
    expect(await states()).toEqual(Array(5).fill('confirmed')); // a fair share for everybody
  });

  it('a row that always throws does not stop the others', async () => {
    const bad = await x402();
    await t.db.execute(sql`UPDATE x402_settlements SET signature = '0xzz' WHERE id = ${bad.id}`);
    const good = [await x402(), await x402()];
    for (let i = 0; i < 12; i++) {
      await processX402(mk());
      await mine(dc.rpcUrl, 1);
    }
    for (const g of good) expect((await status('x402_settlements', g.id)).status).toBe('confirmed');
  });

  it('a revert is final only with the confirmations', async () => {
    const x = await x402();
    await automine(false);
    const r = mk();
    expect(await submitX402(r, x.id)).toBe('sent');
    // the token blacklists the payer in the same block, before our transfer
    const admin = createWalletClient({ account: dc.deployer, transport: http(dc.rpcUrl) });
    const token = (functionName: 'blacklist' | 'unBlacklist') =>
      admin.writeContract({
        chain: null,
        address: paymentToken(dc.cfg).address,
        abi: fiatTokenAbi,
        functionName,
        args: [payer.address],
        gas: 100_000n,
        maxFeePerGas: 10n ** 12n,
        maxPriorityFeePerGas: 10n ** 11n,
      });
    await token('blacklist');
    await mine(dc.rpcUrl, 1);
    const hash = (await status('x402_settlements', x.id)).tx_hash as Hex32;
    expect((await dc.publicClient.getTransactionReceipt({ hash })).status).toBe('reverted');
    expect(await trackX402(r, x.id)).toBe('submitted');
    await token('unBlacklist');
    await mine(dc.rpcUrl, 2);
    expect(await trackX402(r, x.id)).toBe('failed');
    expect((await status('x402_settlements', x.id)).code).toBe('REVERTED');
  });
});
