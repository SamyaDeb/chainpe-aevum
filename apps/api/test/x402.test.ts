/**
 * the x402 v2 facilitator on the dev chain + Postgres, with the real relayer driven by hand (3 confirmations, like Aevum) so every
 * interleaving is deterministic: replay, parallel settles, wrong terms, front-run, reorg before the confirmations, outages, limits.
 */
import { sql } from 'drizzle-orm';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  fundAccount,
  mine,
  newActor,
  publishService,
  registerAgent,
  revert,
  send,
  snapshot,
  x402Payment,
  type Actor,
  type X402Input,
} from '@chainpe-aevum/devkit';
import { Relayer } from '@chainpe-aevum/relayer';
import { eip3009Abi, paymentToken, requireContract, serviceRegistryAbi, type Hex32 } from '@chainpe-aevum/shared';
import { call, signIn, startHarness, type Harness } from './helpers.ts';

const PRICE = 50_000n;
let h: Harness;
let relayer: Relayer;
let provider: Actor, payer: Actor;
let agentId: bigint;
let direct: Hex32, twin: Hex32, escrowOnly: Hex32;

const settle = (body: unknown) => call(h, 'POST', '/x402/settle', { body });
const verify = (body: unknown) => call(h, 'POST', '/x402/verify', { body });
const pay = (o: Partial<X402Input> = {}, who = payer) => x402Payment(h.dc, who, { serviceId: direct, ...o });
const sent = () => h.dc.publicClient.getTransactionCount({ address: relayer.account.address });
const token = () => paymentToken(h.dc.cfg).address;
const balance = (who: `0x${string}`) =>
  h.dc.publicClient.readContract({ address: token(), abi: eip3009Abi, functionName: 'balanceOf', args: [who] });
const row = async (nonce: string) =>
  (
    await h.t.db.execute(
      sql`SELECT status, tx_hash, last_error_code, submit_attempts FROM x402_settlements WHERE nonce = ${nonce}`,
    )
  ).rows[0] as
    { status: string; tx_hash: string | null; last_error_code: string | null; submit_attempts: number } | undefined;
const submitBy = (who: Actor, p: Awaited<ReturnType<typeof pay>>) => {
  const a = p.authorization;
  return send(h.dc, who, token(), eip3009Abi as never, 'transferWithAuthorization', [
    a.from,
    a.to,
    a.value,
    a.validAfter,
    a.validBefore,
    a.nonce,
    p.signature,
  ]);
};

const queued = async (nonce: string) => {
  for (let i = 0; i < 250 && !(await row(nonce)); i++) await new Promise((r) => setTimeout(r, 20));
  expect(await row(nonce)).toMatchObject({ status: 'signed' });
};

/** run relayer passes (and mine `blocks` before each) until the promise settles */
async function drive<T>(p: Promise<T>, blocks = 1): Promise<T> {
  let done = false;
  void p.finally(() => (done = true)).catch(() => {});
  while (!done) {
    await relayer.processOnce();
    if (blocks) await mine(h.dc.rpcUrl, blocks);
    await new Promise((r) => setTimeout(r, 50));
  }
  return p;
}

beforeAll(async () => {
  h = await startHarness({ X402_ENABLED: '1', X402_SETTLE_WAIT_S: '6', X402_DAILY_PER_PAYEE: '100000' });
  h.dc.cfg.confirmations = 3;
  const account = privateKeyToAccount(generatePrivateKey()); // throwaway, in memory only
  await fundAccount(h.dc, account.address);
  relayer = new Relayer({
    db: h.t.db,
    cfg: h.dc.cfg,
    client: h.dc.publicClient,
    account,
    stuckAfterMs: 60_000,
    x402: true,
  });
  provider = await newActor(h.dc);
  payer = await newActor(h.dc, 100_000_000n);
  agentId = await registerAgent(h.dc, provider);
  direct = await publishService(h.dc, provider, agentId, { name: 'x-direct', price: PRICE, modes: 3 });
  twin = await publishService(h.dc, provider, agentId, { name: 'x-twin', price: PRICE, modes: 1 });
  escrowOnly = await publishService(h.dc, provider, agentId, { name: 'x-escrow', price: PRICE, modes: 2 });
  await h.index();
  await relayer.heartbeat();
});
afterAll(async () => {
  await h?.stop();
});
beforeEach(async () => {
  payer = await newActor(h.dc, 100_000_000n); // a fresh payer per test: own rate-limit bucket, own nonces
  await relayer.heartbeat();
});

describe('GET /x402/supported and /x402/resources', () => {
  it('lists exact on this network and the relayer as the signer', async () => {
    const r = await call(h, 'GET', '/x402/supported');
    expect(r.json).toEqual({
      kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:31337' }],
      extensions: [],
      signers: { 'eip155:*': [relayer.account.address] },
    });
  });

  it('lists direct-mode services with their requirements (escrow-only ones are not payable with x402)', async () => {
    await h.t.db.execute(sql`UPDATE agent_services SET metadata_valid = true`);
    const r = await call(h, 'GET', '/x402/resources?limit=10');
    expect(r.status).toBe(200);
    const ids = r.json.items.map(
      (i: { accepts: Array<{ extra: { serviceId: string } }> }) => i.accepts[0]!.extra.serviceId,
    );
    expect(ids.sort()).toEqual([direct, twin].sort());
    expect(r.json.pagination).toEqual({ limit: 10, offset: 0, total: 2 });
    expect(r.json.items[0].accepts[0]).toMatchObject({
      scheme: 'exact',
      network: 'eip155:31337',
      amount: '50000',
      payTo: provider.address,
      extra: { name: 'tUSD8', version: '2', paymentFlow: 'upfront' },
    });
    expect((await call(h, 'GET', '/x402/resources?network=eip155:8453')).json.items).toEqual([]);
    expect((await call(h, 'GET', `/x402/resources?payTo=${payer.address}`)).json.items).toEqual([]);
    expect((await call(h, 'GET', '/x402/resources?limit=0')).status).toBe(400);
  });
});

describe('refused before anything is queued or sent', () => {
  const now = async () => (await h.dc.publicClient.getBlock()).timestamp;
  const cases: Array<[string, string, () => Promise<Partial<X402Input>>]> = [
    ['underpayment', 'invalid_exact_evm_payload_authorization_value_mismatch', async () => ({ value: PRICE - 1n })],
    [
      'underpayment agreed by both sides (the on-chain price decides)',
      'invalid_exact_evm_payload_authorization_value_mismatch',
      async () => ({ value: 1n, requirements: { amount: '1' } }),
    ],
    [
      'overpayment',
      'invalid_exact_evm_payload_authorization_value_mismatch',
      async () => ({ value: PRICE + 1n, requirements: { amount: (PRICE + 1n).toString() } }),
    ],
    ['wrong network', 'invalid_network', async () => ({ requirements: { network: 'eip155:8453' } })],
    [
      'wrong asset',
      'invalid_payment_requirements',
      async () => ({ requirements: { asset: requireContract(h.dc.cfg, 'serviceRegistry') } }),
    ],
    [
      'payTo substitution in the authorization',
      'invalid_exact_evm_payload_recipient_mismatch',
      async () => ({ to: payer.address }),
    ],
    [
      'payTo substitution on both sides (the on-chain payTo decides)',
      'invalid_exact_evm_payload_recipient_mismatch',
      async () => ({ to: payer.address, requirements: { payTo: payer.address } }),
    ],
    [
      'expired',
      'invalid_exact_evm_payload_authorization_valid_before',
      async () => ({ validBefore: (await now()) - 1n }),
    ],
    [
      'under 30 s left',
      'invalid_exact_evm_payload_authorization_valid_before',
      async () => ({ validBefore: (await now()) + 20n }),
    ],
    [
      'valid for a day',
      'invalid_exact_evm_payload_authorization_valid_before',
      async () => ({ validBefore: (await now()) + 86_400n }),
    ],
    [
      'not valid yet',
      'invalid_exact_evm_payload_authorization_valid_after',
      async () => ({ validAfter: (await now()) + 60n }),
    ],
    ['escrow-only service', 'chainpe_service_unavailable', async () => ({ serviceId: escrowOnly })],
    [
      'unknown service',
      'chainpe_service_unavailable',
      async () => ({
        value: PRICE,
        to: provider.address,
        requirements: {
          amount: PRICE.toString(),
          payTo: provider.address,
          extra: { serviceId: `0x${'ab'.repeat(32)}` },
        },
      }),
    ],
    ['another scheme', 'unsupported_scheme', async () => ({ requirements: { scheme: 'upto' } })],
  ];
  it.each(cases)('%s → %s', async (_name, reason, over) => {
    const p = await pay(await over());
    const before = await sent();
    const v = await verify(p.body);
    expect(v).toMatchObject({ status: 200, json: { isValid: false, invalidReason: reason } });
    const s = await settle(p.body);
    expect(s).toMatchObject({ status: 200, json: { success: false, errorReason: reason, transaction: '' } });
    await relayer.processOnce();
    expect(await row(p.authorization.nonce)).toBeUndefined();
    expect(await sent()).toBe(before);
  });

  it('a signature that is not the payer’s, a changed field, a non-EOA signature', async () => {
    const p = await pay();
    const other = await pay({}, await newActor(h.dc, PRICE));
    const forged = structuredClone(p.body);
    forged.paymentPayload.payload.signature = other.signature;
    expect((await settle(forged)).json.errorReason).toBe('invalid_exact_evm_payload_signature');
    const changed = structuredClone(p.body);
    changed.paymentPayload.payload.authorization.nonce = `0x${'01'.repeat(32)}`;
    expect((await settle(changed)).json.errorReason).toBe('invalid_exact_evm_payload_signature');
    const long = structuredClone(p.body);
    long.paymentPayload.payload.signature = `${p.signature}00`;
    expect((await settle(long)).json.errorReason).toBe('invalid_exact_evm_payload_signature');
  });

  it('insufficient funds, a blacklisted payer (simulation), a malformed body, v1', async () => {
    const poor = await newActor(h.dc, PRICE - 1n);
    expect((await settle((await pay({}, poor)).body)).json.errorReason).toBe('insufficient_funds');
    const listed = await pay();
    const snap = await snapshot(h.dc.rpcUrl);
    const abi = [
      {
        type: 'function',
        name: 'blacklist',
        inputs: [{ type: 'address' }],
        outputs: [],
        stateMutability: 'nonpayable',
      },
    ];
    const { createWalletClient, http } = await import('viem');
    await createWalletClient({ transport: http(h.dc.rpcUrl) }).writeContract({
      account: h.dc.deployer,
      chain: null,
      address: token(),
      abi,
      functionName: 'blacklist',
      args: [payer.address],
    });
    expect((await settle(listed.body)).json.errorReason).toBe('invalid_exact_evm_transaction_simulation_failed');
    await revert(h.dc.rpcUrl, snap);
    expect((await settle({ x402Version: 2 })).status).toBe(400);
    expect((await settle({ ...listed.body, x402Version: 1 })).status).toBe(400);
    expect((await settle({ ...listed.body, paymentPayload: {} })).json.errorReason).toBe('invalid_x402_version');
  });

  it('a paused service', async () => {
    const p = await pay({ serviceId: twin });
    const setActive = (on: boolean) =>
      send(h.dc, provider, requireContract(h.dc.cfg, 'serviceRegistry'), serviceRegistryAbi, 'setServiceActive', [
        twin,
        on,
      ]);
    await setActive(false);
    expect((await settle(p.body)).json.errorReason).toBe('chainpe_service_unavailable');
    await setActive(true);
    expect((await verify(p.body)).json).toEqual({ isValid: true, payer: payer.address });
  });
});

describe('settlement', () => {
  it('success only after 3 confirmations; before that settlement_pending with the hash; a replay returns the same transaction', async () => {
    const p = await pay();
    const b0 = await balance(provider.address);
    const before = await sent();
    const first = settle(p.body);
    const pending = await drive(first, 0); // the block with the transfer is the head: 1 confirmation
    expect(pending.json).toMatchObject({ success: false, errorReason: 'settlement_pending', payer: payer.address });
    expect(pending.json.transaction).toMatch(/^0x[0-9a-f]{64}$/);
    expect((await row(p.authorization.nonce))!.status).toBe('included');
    await mine(h.dc.rpcUrl, 1);
    await relayer.processOnce();
    expect((await row(p.authorization.nonce))!.status).toBe('included'); // 2 confirmations
    await mine(h.dc.rpcUrl, 1);
    await relayer.processOnce();
    const ok = await settle(p.body);
    expect(ok.json).toEqual({
      success: true,
      payer: payer.address,
      transaction: pending.json.transaction,
      network: 'eip155:31337',
      amount: '50000',
    });
    expect((await settle(p.body)).json.transaction).toBe(ok.json.transaction);
    expect((await verify(p.body)).json.invalidReason).toBe('invalid_exact_evm_nonce_already_used');
    expect(await sent()).toBe(before + 1);
    expect(await balance(provider.address)).toBe(b0 + PRICE);
  });

  it('two parallel settles and two relayer instances send one transaction', async () => {
    const p = await pay();
    const before = await sent();
    const second = new Relayer({
      db: h.t.db,
      cfg: h.dc.cfg,
      client: h.dc.publicClient,
      account: relayer.account,
      x402: true,
    });
    const both = Promise.all([settle(p.body), settle(p.body), settle(p.body)]);
    await Promise.all([relayer.processOnce(), second.processOnce()]);
    const results = await drive(both);
    for (const r of results) expect(r.json).toMatchObject({ success: true, transaction: results[0].json.transaction });
    expect(await sent()).toBe(before + 1);
    expect((await row(p.authorization.nonce))!.submit_attempts).toBe(1);
  });

  it('one authorization buys one service, even when another has the same payTo and price', async () => {
    const p = await pay();
    expect((await drive(settle(p.body))).json.success).toBe(true);
    const req = { ...p.body.paymentRequirements, extra: { ...p.body.paymentRequirements.extra, serviceId: twin } };
    const other = { ...p.body, paymentRequirements: req, paymentPayload: { ...p.body.paymentPayload, accepted: req } };
    expect((await settle(other)).json.errorReason).toBe('invalid_exact_evm_nonce_already_used');
    // and a payment accepted for one service cannot be presented as another's
    expect((await settle({ ...p.body, paymentRequirements: req })).json.errorReason).toBe(
      'invalid_payment_requirements',
    );
  });

  it('front-run before settle: the same transfer sent by someone else is reported as settled, with their transaction', async () => {
    const p = await pay();
    const rc = await submitBy(await newActor(h.dc), p);
    const before = await sent();
    const early = settle(p.body);
    await new Promise((r) => setTimeout(r, 300));
    expect((await row(p.authorization.nonce))!.status).toBe('included'); // not a success before the confirmations
    expect((await drive(early)).json).toMatchObject({ success: true, transaction: rc.transactionHash });
    expect(await sent()).toBe(before);
  });

  it('front-run between queueing and sending: no second transaction', async () => {
    const p = await pay();
    const q = settle(p.body);
    await queued(p.authorization.nonce);
    const rc = await submitBy(await newActor(h.dc), p);
    const before = await sent();
    expect((await drive(q)).json).toMatchObject({ success: true, transaction: rc.transactionHash });
    expect(await sent()).toBe(before);
  });

  it('a nonce spent on another transfer is not a payment', async () => {
    const p = await pay();
    const elsewhere = await pay({ nonce: p.authorization.nonce, to: payer.address });
    await submitBy(payer, elsewhere);
    await submitBy(payer, await pay({ value: PRICE })); // an unrelated transfer of the right amount to the right payTo
    expect((await settle(p.body)).status).toBe(502); // 2 confirmations: not final yet, try again
    await mine(h.dc.rpcUrl, 3);
    expect((await settle(p.body)).json).toMatchObject({
      success: false,
      errorReason: 'invalid_exact_evm_nonce_already_used',
      transaction: '',
    });
    expect(await row(p.authorization.nonce)).toBeUndefined();
  });

  it('reorg before the confirmations: never reported as settled, settled again on the new chain', async () => {
    const p = await pay();
    const snap = await snapshot(h.dc.rpcUrl);
    const b0 = await balance(provider.address);
    const pending = await drive(settle(p.body), 0);
    expect(pending.json.errorReason).toBe('settlement_pending');
    // the block with the transfer is replaced by empty ones, the transaction is gone from the mempool
    await revert(h.dc.rpcUrl, snap);
    await mine(h.dc.rpcUrl, 5);
    expect(await balance(provider.address)).toBe(b0);
    const before = await sent();
    const still = settle(p.body);
    expect((await drive(still)).json.success).toBe(true); // the stored transaction is broadcast again: same hash, same nonce
    expect((await row(p.authorization.nonce))!.tx_hash).toBe(pending.json.transaction);
    expect(await sent()).toBe(before + 1);
    expect(await balance(provider.address)).toBe(b0 + PRICE);
  });

  it('reorg of a front-runner’s transaction: the relayer settles it itself', async () => {
    const p = await pay();
    const runner = await newActor(h.dc);
    const snap = await snapshot(h.dc.rpcUrl);
    await submitBy(runner, p);
    const pending = await drive(settle(p.body), 0);
    expect(pending.json.errorReason).toBe('settlement_pending');
    await revert(h.dc.rpcUrl, snap);
    const before = await sent();
    expect((await drive(settle(p.body))).json.success).toBe(true);
    expect(await sent()).toBe(before + 1);
  });

  it('funds gone after queueing: the relayer sends nothing, also when the nonce spells an HTTP error', async () => {
    const p = await pay({
      nonce: `0x${'502503504000'.repeat(5)}${Date.now().toString(16).padStart(4, '0').slice(-4)}`,
    });
    const q = settle(p.body);
    await queued(p.authorization.nonce);
    await submitBy(payer, await pay({ to: h.dc.deployer, value: await balance(payer.address) })); // empties the wallet
    const before = await sent();
    expect((await drive(q)).json).toMatchObject({ success: false, errorReason: 'insufficient_funds', transaction: '' });
    expect(await sent()).toBe(before);
    expect((await row(p.authorization.nonce))!.last_error_code).toBe('INSUFFICIENT_BALANCE');
    // funded again: the same payment can be settled
    await fundAccount(h.dc, payer.address, { tusd8: PRICE });
    expect((await drive(settle(p.body))).json.success).toBe(true);
  });
});

describe('outages and limits', () => {
  it('the broadcast answer is lost: never "not made"; the committed transaction is followed and paid once', async () => {
    const p = await pay();
    const before = await sent();
    const lossy = new Relayer({
      db: h.t.db,
      cfg: h.dc.cfg,
      account: relayer.account,
      x402: true,
      client: new Proxy(h.dc.publicClient, {
        get: (t, k) =>
          k === 'sendRawTransaction'
            ? async (x: { serializedTransaction: `0x${string}` }) => {
                await t.sendRawTransaction(x);
                throw new Error('socket hang up'); // the node has it, we do not know
              }
            : Reflect.get(t, k),
      }) as typeof h.dc.publicClient,
    });
    const q = settle(p.body);
    await queued(p.authorization.nonce);
    await lossy.processOnce();
    const r = await q; // nobody confirms it in time
    expect(r.json).toMatchObject({ success: false, errorReason: 'settlement_pending' });
    expect(r.json.transaction).toMatch(/^0x/);
    expect((await drive(settle(p.body))).json).toMatchObject({ success: true, transaction: r.json.transaction });
    expect(await sent()).toBe(before + 1);
  });

  it('a crash between the commit and the broadcast: the next pass sends the stored transaction', async () => {
    const p = await pay();
    const before = await sent();
    const dead = new Relayer({
      db: h.t.db,
      cfg: h.dc.cfg,
      account: relayer.account,
      x402: true,
      client: new Proxy(h.dc.publicClient, {
        get: (t, k) => (k === 'sendRawTransaction' ? () => new Promise(() => {}) : Reflect.get(t, k)), // dies here
      }) as typeof h.dc.publicClient,
    });
    const q = settle(p.body);
    await queued(p.authorization.nonce);
    void dead.processOnce();
    for (let i = 0; i < 100 && (await row(p.authorization.nonce))!.status !== 'submitted'; i++)
      await new Promise((r) => setTimeout(r, 20));
    expect(await sent()).toBe(before);
    expect((await drive(q)).json.success).toBe(true);
    expect(await sent()).toBe(before + 1);
    expect((await row(p.authorization.nonce))!.submit_attempts).toBe(1);
  });

  it('timed out in the queue while somebody else made the transfer: the answer comes from the chain', async () => {
    const p = await pay();
    const q = settle(p.body);
    await queued(p.authorization.nonce);
    const rc = await submitBy(await newActor(h.dc), p);
    expect((await q).json).toMatchObject({ errorReason: 'settlement_pending', transaction: rc.transactionHash });
    expect((await drive(settle(p.body))).json).toMatchObject({ success: true, transaction: rc.transactionHash });
  });

  it('a paid authorization can be redeemed after its window closed, but not for ever', async () => {
    const p = await pay();
    const late = await pay();
    const rc = await submitBy(await newActor(h.dc), p);
    expect((await drive(settle(late.body))).json.success).toBe(true);
    const snap = await snapshot(h.dc.rpcUrl);
    await h.dc.testClient.increaseTime({ seconds: 600 });
    await mine(h.dc.rpcUrl, 3);
    expect((await drive(settle(p.body))).json).toMatchObject({ success: true, transaction: rc.transactionHash });
    await h.dc.testClient.increaseTime({ seconds: 2 * 86_400 });
    await mine(h.dc.rpcUrl, 1);
    expect((await settle(late.body)).json).toMatchObject({ success: false, errorReason: 'chainpe_redeem_window_over' });
    await revert(h.dc.rpcUrl, snap);
  });

  it('a relayer that never picks it up: the queued transfer is withdrawn, so it cannot move money later', async () => {
    const p = await pay();
    const r = await settle(p.body); // nobody drives the relayer
    expect(r.json).toMatchObject({ success: false, errorReason: 'unexpected_settle_error', transaction: '' });
    expect(r.json.errorMessage).toContain('stays valid'); // honest: the payer's authorization can still be used by anybody
    const before = await sent();
    await relayer.processOnce();
    expect(await sent()).toBe(before);
    expect(await row(p.authorization.nonce)).toMatchObject({ status: 'failed', last_error_code: 'SETTLE_TIMEOUT' });
  });

  it('a stopped or out-of-gas relayer → 503 and no row', async () => {
    const p = await pay();
    await h.t.db.execute(sql`UPDATE relayer_state SET paused = true`);
    expect(await settle(p.body)).toMatchObject({ status: 503, json: { error: { code: 'RELAYER_OUT_OF_GAS' } } });
    await h.t.db.execute(sql`UPDATE relayer_state SET paused = false, heartbeat_at = now() - interval '1 hour'`);
    expect(await settle(p.body)).toMatchObject({ status: 503, json: { error: { code: 'RELAYER_UNAVAILABLE' } } });
    expect(await row(p.authorization.nonce)).toBeUndefined();
  });

  const history = (n: number, from: string, to: string, attempts = 1, status = 'confirmed') =>
    h.t.db.execute(sql`
      INSERT INTO x402_settlements (chain_id, asset, from_address, nonce, service_id, pay_to, value_atomic, valid_after, valid_before, signature, status, submit_attempts)
      SELECT 31337, ${token().toLowerCase()}, ${from.toLowerCase()}, '0x' || lpad(to_hex(i), 64, '0'), ${direct}, ${to.toLowerCase()}, 1, 0, 1, '0x',
        ${status}, ${attempts} FROM generate_series(1, ${n}) i`);
  const forget = () => h.t.db.execute(sql`DELETE FROM x402_settlements WHERE signature = '0x'`);

  it('daily limits count transactions, per payer and in total; open settlements are capped', async () => {
    const stranger = (await newActor(h.dc)).address;
    const refused = async (why: RegExp) => {
      const p = await pay();
      const r = await settle(p.body);
      expect([r.status, r.json.error?.code]).toEqual([429, 'RATE_LIMITED']);
      expect(r.json.error.message).toMatch(why);
      expect(await row(p.authorization.nonce)).toBeUndefined();
      await forget();
    };
    await history(10, payer.address, stranger, 5); // 10 rows, 50 transactions
    await refused(/this payer reached/);
    await history(100, stranger, stranger, 5);
    await refused(/facilitator reached/);
    await history(3, payer.address, stranger, 0, 'included');
    await refused(/this payer has too many/);
    await history(20, stranger, stranger, 0, 'signed');
    await refused(/queue is full/);
  });

  it('a daily limit per seller: one stranger with many wallets cannot use up the day', async () => {
    const strict = await startHarness({ X402_ENABLED: '1', X402_SETTLE_WAIT_S: '1' }, h);
    await history(100, (await newActor(h.dc)).address, provider.address);
    const p = await pay();
    const r = await call(strict, 'POST', '/x402/settle', { body: p.body });
    expect([r.status, r.json.error?.message]).toEqual([429, expect.stringMatching(/this seller/)]);
    await forget();
    await strict.stop();
  });

  it('parallel settlements cannot pass one limit together', async () => {
    const bodies = await Promise.all(Array.from({ length: 8 }, () => pay()));
    const rs = await Promise.all(bodies.map((p) => settle(p.body)));
    expect(rs.filter((r) => r.status === 429)).toHaveLength(5); // 3 open settlements per payer
  });

  it('the address limit holds across accounts, and the API keys of one account share its bucket', async () => {
    const strict = await startHarness({ X402_ENABLED: '1', RATE_LIMIT_PUBLIC_PER_MIN: '10' }, h); // 5 per minute
    const post = async (o: { cookie?: string; key?: string }, ip: string) =>
      (await call(strict, 'POST', '/x402/verify', { ...o, body: {}, headers: { 'x-forwarded-for': ip } })).status;
    const many = async (n: number, f: (i: number) => Promise<number>) => {
      const codes: number[] = [];
      for (let i = 0; i < n; i++) codes.push(await f(i));
      return codes;
    };
    const one = await signIn(strict, payer.account);
    const two = await signIn(strict, (await newActor(h.dc)).account);
    // a new account does not reset the address
    expect(await many(7, (i) => post({ cookie: i % 2 ? one : two }, '198.51.100.1'))).toEqual([
      ...Array(5).fill(400),
      429,
      429,
    ]);
    // one account behind many addresses, with a new key for every call
    const fresh = await signIn(strict, (await newActor(h.dc)).account);
    const keys: string[] = [];
    for (let i = 0; i < 7; i++)
      keys.push(
        (await call(strict, 'POST', '/keys', { cookie: fresh, body: { name: `k${i}`, scopes: ['read'] } })).json.key,
      );
    expect(await many(7, (i) => post({ key: keys[i]! }, `203.0.113.${i + 1}`))).toEqual([
      ...Array(5).fill(400),
      429,
      429,
    ]);
    // one IPv6 customer is one bucket
    expect(await many(6, (i) => post({}, `2001:db8:1:2::${i + 1}`))).toEqual([...Array(5).fill(400), 429]);
    await strict.stop();
  });

  it('switched off (the default): 503 on every route, and the relayer ignores the table', async () => {
    const off = await startHarness({}, h);
    const p = await pay();
    expect((await call(off, 'GET', '/x402/supported')).json.error.code).toBe('X402_DISABLED');
    expect((await call(off, 'GET', '/x402/resources')).status).toBe(503);
    expect((await call(off, 'POST', '/x402/settle', { body: p.body })).status).toBe(503);
    await off.stop();
    await history(1, payer.address, provider.address, 0, 'signed');
    await new Relayer({ db: h.t.db, cfg: h.dc.cfg, client: h.dc.publicClient, account: relayer.account }).processOnce();
    const left = await h.t.db.execute(sql`SELECT status FROM x402_settlements WHERE signature = '0x'`);
    expect(left.rows).toEqual([{ status: 'signed' }]);
    await forget();
  });

  it('per-payer limit', async () => {
    const p = await pay({ value: 1n, requirements: { amount: '1' } }); // correctly signed, refused for its price
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await settle(p.body)).status);
    expect(codes).toEqual([...Array(10).fill(200), 429, 429]);
  });
});
