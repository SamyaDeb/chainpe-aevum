/**
 * against the dev chain + Postgres + the real indexer:
 * health, envelope, rate limits, redaction; SIWE (replay, expired nonce, wrong domain/chain), sessions, API keys (scopes, revoke),
 * owner checks, INDEXER_LAGGING; request → quote → sign → pay → index → status → verify; confirm / dispute / feedback shapes.
 */
import { sql } from 'drizzle-orm';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  escrowCall,
  mine,
  newActor,
  publishService,
  registerAgent,
  send,
  submitCompletion,
  type Actor,
} from '@chainpe-aevum/devkit';
import { agentPaymentEscrowAbi, chainPePaymentAbi, randomBytes32 } from '@chainpe-aevum/shared';
import { createLogger, truncateSignatures } from '../src/logger.ts';
import { call, createSiweMessage, signIn, startHarness, type Harness } from './helpers.ts';
import { Writable } from 'node:stream';

let h: Harness;
let provider: Actor, payer: Actor, relayer: Actor;
let agentId: bigint, serviceId: `0x${string}`;

beforeAll(async () => {
  h = await startHarness();
  provider = await newActor(h.dc);
  payer = await newActor(h.dc, 5_000_000n);
  relayer = await newActor(h.dc);
  agentId = await registerAgent(h.dc, provider);
  serviceId = await publishService(h.dc, provider, agentId, {
    price: 500_000n,
    modes: 3,
    completionWindow: 60,
    reviewWindow: 60,
  });
  await h.index();
});
afterAll(async () => h?.stop());

describe('skeleton', () => {
  it('/health reports db, rpc and indexer lag', async () => {
    const r = await call(h, 'GET', '/health');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, db: true, rpc: { chainId: 31337 }, indexer: { lagBlocks: 0 } });
    expect(r.json.trust).toEqual({ lastRun: null }); // the trust worker has not run in this harness yet
  });

  it('/stats serves the public landing numbers as strings', async () => {
    const r = await call(h, 'GET', '/stats');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      chainId: 31337,
      payments: { confirmed: expect.stringMatching(/^\d+$/), volumeAtomic: expect.stringMatching(/^\d+$/) },
      agents: expect.stringMatching(/^[1-9]\d*$/),
      activeServices: '0', // the fixture service has no metadata document, so the market does not list it either
      head: { indexerLagBlocks: 0 },
    });
    expect(Array.isArray(r.json.latestPayments)).toBe(true);
  });

  it('on a shared identity registry strangers are left out of /agents, but found by owner and by id', async () => {
    const stranger = await newActor(h.dc);
    const id = (await registerAgent(h.dc, stranger, 'https://stranger.example/a.json')).toString();
    await h.index();
    const ids = async (q = '') =>
      ((await call(h, 'GET', `/agents?limit=100${q}`)).json.data as Array<{ agentId: string }>).map((a) => a.agentId);
    expect(await ids()).toContain(id);
    h.dc.cfg.contracts.identityShared = true;
    try {
      const listed = await ids();
      expect(listed).not.toContain(id);
      expect(listed).toContain(agentId.toString());
      expect(await ids(`&owner=${stranger.address}`)).toEqual([id]);
      expect((await call(h, 'GET', `/agents/${id}`)).status).toBe(200);
    } finally {
      delete h.dc.cfg.contracts.identityShared;
    }
  });

  it('/network serves the active NetworkConfig from packages/shared', async () => {
    const r = await call(h, 'GET', '/network');
    expect(r.json).toMatchObject({ chainId: 31337, token: { symbol: 'tUSD8', decimals: 6 }, erc8004Canonical: false });
    expect(r.json.contracts.agentPaymentEscrow).toBe(h.dc.cfg.contracts.agentPaymentEscrow);
  });

  it('errors use the envelope with the requestId; unknown fields are rejected', async () => {
    const r = await call(h, 'GET', '/nope', { headers: { 'x-request-id': 'req-12345678' } });
    expect(r.status).toBe(404);
    expect(r.json).toEqual({ error: { code: 'NOT_FOUND', message: 'no route GET /nope', requestId: 'req-12345678' } });
    const v = await call(h, 'POST', '/auth/nonce', { body: { address: payer.address, extra: 1 } });
    expect(v.status).toBe(400);
    expect(v.json.error.code).toBe('VALIDATION_ERROR');
    expect(v.json.error.details.issues.length).toBeGreaterThan(0);
  });

  it('public rate limit → 429 RATE_LIMITED with RateLimit headers', async () => {
    const small = await startHarness({ RATE_LIMIT_PUBLIC_PER_MIN: '3' });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) codes.push((await call(small, 'GET', '/network')).status);
      expect(codes).toEqual([200, 200, 200, 429]);
      const r = await call(small, 'GET', '/network');
      expect(r.json.error.code).toBe('RATE_LIMITED');
      expect(r.headers.get('ratelimit-limit')).toBe('3');
    } finally {
      await small.stop();
    }
  });

  it('logs redact authorization/cookies/secrets and truncate signatures to 10 chars', async () => {
    const out: string[] = [];
    const log = createLogger('info', new Writable({ write: (c, _e, cb) => (out.push(c.toString()), cb()) }));
    const sig = '0x' + 'ab'.repeat(65);
    log.info(
      {
        req: { headers: { authorization: 'Bearer cpk_secret', cookie: 'cp_session=x' } },
        tokenSignature: sig,
        nested: { ownerSignature: sig, privateKey: '0x' + '11'.repeat(32) },
      },
      'x',
    );
    const line = out.join('');
    expect(line).not.toContain('cpk_secret');
    expect(line).not.toContain('cp_session=x');
    expect(line).not.toContain(sig);
    expect(line).not.toContain('11'.repeat(32));
    expect(line).toContain(`"tokenSignature":"${sig.slice(0, 10)}…"`);
    expect(truncateSignatures({ a: { signature: '0x1234' } })).toEqual({ a: { signature: '0x1234' } });
    // the request logs of this test run never contain a full signature either
    expect(h.logs.join('')).not.toMatch(/0x[0-9a-f]{130}/);
  });
});

describe('auth', () => {
  it('SIWE sign-in → session cookie → /me lists owned agents; logout revokes at once', async () => {
    const cookie = await signIn(h, provider.account);
    const me = await call(h, 'GET', '/me', { cookie });
    expect(me.status).toBe(200);
    expect(me.json.agents).toEqual([{ agentId: agentId.toString(), name: null }]);
    expect((await call(h, 'POST', '/auth/logout', { cookie })).status).toBe(204);
    expect((await call(h, 'GET', '/me', { cookie })).json.error.code).toBe('UNAUTHENTICATED');
  });

  it('a signed SIWE message cannot be replayed (single-use nonce)', async () => {
    const acct = privateKeyToAccount(generatePrivateKey());
    const n = await call(h, 'POST', '/auth/nonce', { body: { address: acct.address } });
    const signature = await acct.signMessage({ message: n.json.message });
    expect((await call(h, 'POST', '/auth/verify', { body: { message: n.json.message, signature } })).status).toBe(200);
    const again = await call(h, 'POST', '/auth/verify', { body: { message: n.json.message, signature } });
    expect(again.status).toBe(401);
    expect(again.json.error.message).toContain('nonce');
  });

  it('an expired nonce (> 10 min) is refused', async () => {
    const acct = privateKeyToAccount(generatePrivateKey());
    const n = await call(h, 'POST', '/auth/nonce', { body: { address: acct.address } });
    const signature = await acct.signMessage({ message: n.json.message });
    h.now.offsetMs = 11 * 60_000;
    try {
      const r = await call(h, 'POST', '/auth/verify', { body: { message: n.json.message, signature } });
      expect(r.status).toBe(401);
    } finally {
      h.now.offsetMs = 0;
    }
  });

  it.each([
    ['wrong domain', { domain: 'evil.test' }, 'domain'],
    ['wrong chain', { chainId: 44003 }, 'chainId'],
    ['wrong uri', { uri: 'https://evil.test' }, 'uri'],
  ])('%s is refused', async (_n, override, word) => {
    const acct = privateKeyToAccount(generatePrivateKey());
    const n = await call(h, 'POST', '/auth/nonce', { body: { address: acct.address } });
    const message = createSiweMessage({
      domain: 'dashboard.test',
      address: acct.address,
      uri: 'http://127.0.0.1:0',
      version: '1',
      chainId: 31337,
      nonce: n.json.nonce,
      issuedAt: new Date(),
      ...override,
    });
    const r = await call(h, 'POST', '/auth/verify', {
      body: { message, signature: await acct.signMessage({ message }) },
    });
    expect(r.status).toBe(401);
    expect(r.json.error.message).toContain(word);
  });

  it('a signature from another key is refused', async () => {
    const acct = privateKeyToAccount(generatePrivateKey());
    const other = privateKeyToAccount(generatePrivateKey());
    const n = await call(h, 'POST', '/auth/nonce', { body: { address: acct.address } });
    const r = await call(h, 'POST', '/auth/verify', {
      body: { message: n.json.message, signature: await other.signMessage({ message: n.json.message }) },
    });
    expect(r.status).toBe(401);
  });

  it('API keys: shown once, stored as sha256, scoped, revocation immediate', async () => {
    const cookie = await signIn(h, payer.account);
    const k = await call(h, 'POST', '/keys', { cookie, body: { name: 'ci', scopes: ['read'] } });
    expect(k.status).toBe(201);
    expect(k.json.key).toMatch(/^cpk_[A-Za-z0-9]{8}_/);
    const stored = (await h.t.db.execute(sql`SELECT key_hash FROM api_keys WHERE id = ${k.json.id}`)).rows[0] as {
      key_hash: string;
    };
    expect(stored.key_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(await call(h, 'GET', '/keys', { cookie }))).not.toContain(k.json.key);
    const scoped = await call(h, 'POST', '/evidence', { key: k.json.key, body: { a: 1 } });
    expect([scoped.status, scoped.json.error.code]).toEqual([403, 'SCOPE_MISSING']);
    const w = await call(h, 'POST', '/keys', { cookie, body: { name: 'w', scopes: ['evidence:write'] } });
    expect((await call(h, 'POST', '/evidence', { key: w.json.key, body: { a: 1 } })).status).toBe(201);
    expect((await call(h, 'DELETE', `/keys/${w.json.id}`, { cookie })).status).toBe(204);
    expect((await call(h, 'POST', '/evidence', { key: w.json.key, body: { a: 2 } })).json.error.code).toBe(
      'UNAUTHENTICATED',
    );
    expect((await call(h, 'POST', '/evidence', { key: 'cpk_AAAAAAAA_notarealkeyatall1234', body: {} })).status).toBe(
      401,
    );
  });

  it('owner checks: claiming another owner’s agent → 403 NOT_AGENT_OWNER; owner can claim', async () => {
    const cookie = await signIn(h, payer.account);
    const r = await call(h, 'POST', `/agents/${agentId}/claim`, { cookie });
    expect([r.status, r.json.error.code]).toEqual([403, 'NOT_AGENT_OWNER']);
    const own = await call(h, 'POST', `/agents/${agentId}/claim`, { cookie: await signIn(h, provider.account) });
    expect(own.status).toBe(200);
  });

  it('write routes refuse when the index is more than 3 blocks behind (503 INDEXER_LAGGING)', async () => {
    const cookie = await signIn(h, provider.account);
    await mine(h.dc.rpcUrl, 5);
    const r = await call(h, 'POST', `/agents/${agentId}/claim`, { cookie });
    expect([r.status, r.json.error.code]).toEqual([503, 'INDEXER_LAGGING']);
    await h.idx.tick();
    expect((await call(h, 'POST', `/agents/${agentId}/claim`, { cookie })).status).toBe(200);
  });
});

describe('routes', () => {
  let key: string;
  beforeAll(async () => {
    const cookie = await signIn(h, payer.account);
    key = (
      await call(h, 'POST', '/keys', {
        cookie,
        body: { name: 'agent', scopes: ['read', 'intents:write', 'evidence:write', 'services:write'] },
      })
    ).json.key;
  });

  async function quoteAndPay(mode: 'direct' | 'escrow') {
    const q = await call(h, 'POST', `/services/${serviceId}/requests`, {
      key,
      body: { payer: payer.address, inputHash: randomBytes32(), clientNonce: randomBytes32(), mode },
    });
    expect(q.status).toBe(201);
    const td = q.json.typedData;
    const signature = await payer.account.signTypedData({
      domain: td.domain,
      types: { ReceiveWithAuthorization: td.types.ReceiveWithAuthorization },
      primaryType: td.primaryType,
      message: td.message,
    });
    const a = await call(h, 'POST', `/payments/intents/${q.json.intentId}/authorize`, {
      key,
      body: { tokenSignature: signature },
    });
    expect(a.json.status).toBe('signed');
    // self-submit (no relayer in this test): the exact intent the API built, the payer's signature
    const i = q.json.intent;
    const intent = {
      ...i,
      payerAgentId: BigInt(i.payerAgentId),
      payeeAgentId: BigInt(i.payeeAgentId),
      amount: BigInt(i.amount),
      validAfter: BigInt(i.validAfter),
      validBefore: BigInt(i.validBefore),
    };
    if (mode === 'direct')
      await send(h.dc, relayer, q.json.target, chainPePaymentAbi, 'settleWithAuthorization', [intent, signature]);
    else await send(h.dc, relayer, q.json.target, agentPaymentEscrowAbi, 'fundWithAuthorization', [intent, signature]);
    await h.index();
    return q.json;
  }

  it('services/{id}/requests → quote + unsigned intent + EIP-712 typed data (escrow by default)', async () => {
    const q = await call(h, 'POST', `/services/${serviceId}/requests`, {
      key,
      body: { payer: payer.address, inputHash: randomBytes32(), clientNonce: randomBytes32() },
    });
    expect(q.json.quote).toMatchObject({ amountAtomic: '500000', mode: 'escrow', payTo: provider.address });
    expect(q.json.typedData.primaryType).toBe('ReceiveWithAuthorization');
    expect(q.json.typedData.message.nonce).toBe(q.json.paymentId);
    expect(q.json.typedData.domain).toMatchObject({ name: 'tUSD8', version: '2', chainId: 31337 });
    const bad = await call(h, 'POST', `/payments/intents/${q.json.intentId}/authorize`, {
      key,
      body: { tokenSignature: await provider.account.signMessage({ message: 'x' }) },
    });
    expect(bad.json.error.code).toBe('INVALID_SIGNATURE');
  });

  it('Idempotency-Key: same body → same response; different body → 409', async () => {
    const body = { payer: payer.address, inputHash: randomBytes32(), clientNonce: randomBytes32() };
    const a = await call(h, 'POST', `/services/${serviceId}/requests`, {
      key,
      body,
      headers: { 'idempotency-key': 'k-1' },
    });
    await new Promise((r) => setTimeout(r, 100));
    const b = await call(h, 'POST', `/services/${serviceId}/requests`, {
      key,
      body,
      headers: { 'idempotency-key': 'k-1' },
    });
    expect(b.json).toEqual(a.json);
    expect(b.headers.get('idempotent-replayed')).toBe('true');
    const c = await call(h, 'POST', `/services/${serviceId}/requests`, {
      key,
      body: { ...body, clientNonce: randomBytes32() },
      headers: { 'idempotency-key': 'k-1' },
    });
    expect(c.json.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('direct: pay → /payments/{id} → /verify match → confirm tx → feedback prepare', async () => {
    const q = await quoteAndPay('direct');
    const p = await call(h, 'GET', `/payments/${q.paymentId}`);
    expect(p.json).toMatchObject({
      mode: 'direct',
      amountAtomic: '500000',
      receiptStatus: 'settled',
      finality: 'confirmed',
      payTo: provider.address,
    });
    const v = await call(h, 'GET', `/payments/${q.paymentId}/verify`);
    expect(v.json.match).toBe(true);
    const intentStatus = await call(h, 'GET', `/payments/intents/${q.intentId}`, { key });
    expect(intentStatus.json.status).toBe('confirmed');
    const r = await call(h, 'GET', `/requests/${q.requestId}`);
    expect(r.json).toMatchObject({ status: 'paid', mode: 'direct', paymentId: q.paymentId });
    const ne = await call(h, 'POST', '/reputation/feedback/prepare', {
      key,
      body: { requestId: q.requestId, value: 90 },
    });
    expect([ne.status, ne.json.error.code]).toEqual([409, 'NOT_ELIGIBLE']);
    const c = await call(h, 'POST', `/requests/${q.requestId}/confirm`, { key, body: {} });
    expect(c.json.tx.to).toBe(h.dc.cfg.contracts.chainPePayment);
    await payer.wallet.sendTransaction({ account: payer.account, chain: null, to: c.json.tx.to, data: c.json.tx.data });
    await h.index();
    const f = await call(h, 'POST', '/reputation/feedback/prepare', {
      key,
      body: { requestId: q.requestId, value: 90, comment: 'good' },
    });
    expect(f.status).toBe(200);
    expect(f.json).toMatchObject({
      schemaValid: true,
      client: payer.address,
      call: { to: h.dc.cfg.contracts.reputationRegistry },
    });
    const file = await fetch(f.json.feedbackUri.replace('http://127.0.0.1:0/v1', h.base));
    expect(file.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('escrow: dispute returns the reason file + unsigned dispute tx; verify detects a DB mismatch', async () => {
    const q = await quoteAndPay('escrow');
    await submitCompletion(h.dc, provider, q.paymentId);
    await h.index();
    const d = await call(h, 'POST', `/requests/${q.requestId}/dispute`, {
      key,
      body: { reasonCode: 'WRONG_OUTPUT', reasonText: 'missing sources' },
    });
    expect(d.json).toMatchObject({ kind: 'tx', tx: { to: h.dc.cfg.contracts.agentPaymentEscrow } });
    expect(d.json.reasonHash).toMatch(/^0x[0-9a-f]{64}$/);
    await h.t.db.execute(sql`UPDATE payments SET amount_atomic = 1 WHERE payment_id = ${q.paymentId}`);
    const v = await call(h, 'GET', `/payments/${q.paymentId}/verify`);
    expect(v.json.match).toBe(false);
    expect(v.json.fields.amount).toEqual({ db: '1', chain: '500000', ok: false });
    await escrowCall(h.dc, payer, 'confirmCompletion', [q.paymentId]);
    await h.index(); // the projection recomputes the row from events: the tampered amount is gone
    expect((await call(h, 'GET', `/payments/${q.paymentId}/verify`)).json.match).toBe(true);
  });

  it('submit: 503 RELAYER_UNAVAILABLE without a relayer heartbeat, 503 RELAYER_OUT_OF_GAS when it is paused, 202 otherwise', async () => {
    const q = await call(h, 'POST', `/services/${serviceId}/requests`, {
      key,
      body: { payer: payer.address, inputHash: randomBytes32(), clientNonce: randomBytes32(), mode: 'direct' },
    });
    const td = q.json.typedData;
    const signature = await payer.account.signTypedData({
      domain: td.domain,
      types: { ReceiveWithAuthorization: td.types.ReceiveWithAuthorization },
      primaryType: td.primaryType,
      message: td.message,
    });
    await call(h, 'POST', `/payments/intents/${q.json.intentId}/authorize`, {
      key,
      body: { tokenSignature: signature },
    });
    const none = await call(h, 'POST', `/payments/intents/${q.json.intentId}/submit`, { key });
    expect([none.status, none.json.error.code]).toEqual([503, 'RELAYER_UNAVAILABLE']);
    const rel = '0x' + '77'.repeat(20);
    await h.t.db.execute(sql`
      INSERT INTO relayer_state (chain_id, address, paused, pause_reason, gas_balance) VALUES (31337, ${rel}, true, 'RELAYER_OUT_OF_GAS: top up', 0)`);
    const paused = await call(h, 'POST', `/payments/intents/${q.json.intentId}/submit`, { key });
    expect([paused.status, paused.json.error.code]).toEqual([503, 'RELAYER_OUT_OF_GAS']);
    await h.t.db.execute(sql`UPDATE relayer_state SET paused = false, heartbeat_at = now() WHERE address = ${rel}`);
    const ok = await call(h, 'POST', `/payments/intents/${q.json.intentId}/submit`, { key });
    expect([ok.status, ok.json.status]).toEqual([202, 'submitted']);
    await h.t.db.execute(sql`DELETE FROM relayer_state`);
  });

  it('agents / services reads and registration-file / metadata uploads', async () => {
    const a = await call(h, 'GET', `/agents/${agentId}`);
    expect(a.json).toMatchObject({
      agentId: agentId.toString(),
      owner: provider.address,
      checks: { registered: true, walletVerified: true },
    });
    const i = await call(h, 'GET', `/agents/${agentId}/inspect`);
    expect(i.json.services[0].serviceId).toBe(serviceId);
    const s = await call(h, 'GET', `/services/${serviceId}`);
    expect(s.json).toMatchObject({ priceAtomic: '500000', modes: ['escrow', 'direct'], payTo: provider.address });
    const bad = await call(h, 'POST', '/services/metadata', { key, body: { schema: 'nope' } });
    expect(bad.json.error.code).toBe('VALIDATION_ERROR');
    const hist = await call(h, 'GET', `/payments?agentId=${agentId}&role=payee`);
    expect(hist.json.data.length).toBeGreaterThanOrEqual(2);
  });
});
