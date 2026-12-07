/**
 * on the dev chain: policies routes (prepare, update, sessions, evaluate, approvals), the WS `approval.requested` flow,
 * vault requests (Spend typed data → authorize → awaiting_approval → OwnerApproval → signed), session-signed consumer actions
 * (confirm / dispute typed data → relayed queue), feedback from the paying session key, /trust/{id}/evaluate policyDecision,
 * /agents/{id}/counterparties and the reputation reads.
 * AC "parity test vs previewPay": for a matrix of sessions × intents, POST /policies/evaluate returns previewPay's ok/reason and its
 * off-chain explanation names the same first failing check (parity = true).
 */
import { sql } from 'drizzle-orm';
import { createWalletClient, http, keccak256, toBytes, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createSession,
  depositToPolicy,
  fundAccount,
  giveFeedback,
  newActor,
  payViaPolicy,
  policyAddress,
  policyCall,
  policyIntent,
  publishService,
  registerAgent,
  sessionConfig,
  submitCompletion,
  type Actor,
} from '@chainpe-aevum/devkit';
import {
  categoryHash,
  paymentPolicyAbi,
  policyErrorName,
  presetConfig,
  randomBytes32,
  requireContract,
  riskMask,
  sessionConfigToJson,
  toViemChain,
  trustScoreRegistryAbi,
  type Hex32,
  type PaymentIntent,
  type SessionConfig,
} from '@chainpe-aevum/shared';
import { call, signIn, startHarness, type Harness } from './helpers.ts';

let h: Harness;
let provider: Actor, owner: Actor, stranger: Actor, relayer: Actor;
let providerAgent: bigint, ownerAgent: bigint, lowAgent: bigint;
let serviceId: Hex32, directOnly: Hex32, otherCategory: Hex32, lowService: Hex32;
let cookie: string, strangerCookie: string;
const keys: Record<string, PrivateKeyAccount> = {};

const json = (i: PaymentIntent) =>
  Object.fromEntries(Object.entries(i).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]));

/** commitScore from the dev scorer (SCORER_ROLE), computedAt = now − age. */
async function commit(agentId: bigint, score: number, confidence: number, flags = 0, age = 0n) {
  const w = createWalletClient({ chain: toViemChain(h.dc.cfg), transport: http(h.dc.rpcUrl) });
  const now = (await h.dc.publicClient.getBlock()).timestamp;
  const hash = await w.writeContract({
    account: h.dc.scorer,
    address: requireContract(h.dc.cfg, 'trustScoreRegistry'),
    abi: trustScoreRegistryAbi,
    functionName: 'commitScore',
    args: [
      agentId,
      {
        score,
        confidence,
        riskFlags: flags,
        modelVersion: 1,
        computedAt: now - age,
        committedAt: 0n,
        evidenceRoot: randomBytes32(),
      },
    ],
  });
  await h.dc.publicClient.waitForTransactionReceipt({ hash });
}

async function newSession(
  name: string,
  over: Partial<SessionConfig> & { preset?: 'standard' | 'strict' | 'custom' } = {},
) {
  keys[name] = privateKeyToAccount(generatePrivateKey());
  await createSession(h.dc, owner, keys[name]!.address, await sessionConfig(h.dc, ownerAgent, over));
  return keys[name]!;
}

async function previewOnChain(i: PaymentIntent, key: string) {
  const [ok, sel] = (await h.dc.publicClient.readContract({
    address: policyAddress(h.dc),
    abi: paymentPolicyAbi,
    functionName: 'previewPay',
    args: [i, key],
  })) as [boolean, Hex];
  return { ok, reason: policyErrorName(sel) };
}

const sendTx = async (who: Actor, tx: { to: `0x${string}`; data: Hex }) => {
  const hash = await who.wallet.sendTransaction({
    account: who.account,
    chain: toViemChain(h.dc.cfg),
    to: tx.to,
    data: tx.data,
  });
  const rc = await h.dc.publicClient.waitForTransactionReceipt({ hash });
  expect(rc.status).toBe('success');
};

beforeAll(async () => {
  h = await startHarness();
  provider = await newActor(h.dc);
  owner = await newActor(h.dc, 20_000_000n);
  stranger = await newActor(h.dc);
  relayer = await newActor(h.dc);
  providerAgent = await registerAgent(h.dc, provider);
  ownerAgent = await registerAgent(h.dc, owner);
  const lowOwner = await newActor(h.dc);
  lowAgent = await registerAgent(h.dc, lowOwner);
  serviceId = await publishService(h.dc, provider, providerAgent, { name: 'research', price: 500_000n });
  directOnly = await publishService(h.dc, provider, providerAgent, { name: 'direct', price: 500_000n, modes: 1 });
  otherCategory = await publishService(h.dc, provider, providerAgent, {
    name: 'art',
    price: 500_000n,
    category: 'art',
  });
  lowService = await publishService(h.dc, lowOwner, lowAgent, { name: 'cheap', price: 200_000n });
  await depositToPolicy(h.dc, owner, 10_000_000n);
  // trust on chain: the provider moderate (70, confidence 30), the low agent 35
  await commit(providerAgent, 70, 30, 0);
  await commit(lowAgent, 35, 80, riskMask(['NEW_AGENT']));
  await h.index();
  cookie = await signIn(h, owner.account);
  strangerCookie = await signIn(h, stranger.account);
}, 600_000);

afterAll(async () => {
  await h?.stop();
});

describe('POST /policies/sessions/prepare and …/update/prepare', () => {
  it('standard preset → the config + createSession and allowlist txs; the owner sends them', async () => {
    const key = privateKeyToAccount(generatePrivateKey());
    keys.prepared = key;
    const now = (await h.dc.publicClient.getBlock()).timestamp;
    const expiry = (now + 7n * 86_400n).toString();
    const r = await call(h, 'POST', '/policies/sessions/prepare', {
      cookie,
      body: {
        agentId: ownerAgent.toString(),
        sessionKey: key.address,
        preset: 'standard',
        config: { maxPerTx: '1000000', dailyCap: '3000000', totalCap: '5000000', expiry },
        recipients: [providerAgent.toString()],
        categories: ['research'],
      },
    });
    expect(r.status).toBe(200);
    const want = presetConfig('standard', {
      agentId: ownerAgent,
      maxPerTx: 1_000_000n,
      dailyCap: 3_000_000n,
      totalCap: 5_000_000n,
      expiry: BigInt(expiry),
      recipientAllowlistOnly: true,
      categoryAllowlistOnly: true,
    });
    expect(r.json.config).toEqual(sessionConfigToJson(want));
    expect(r.json.txs.map((t: { description: string }) => t.description.split('(')[0])).toEqual([
      'createSession',
      'setRecipients',
      'setCategories',
    ]);
    for (const tx of r.json.txs) await sendTx(owner, tx);
    await h.index();
    const s = await call(h, 'GET', `/policies/sessions/${key.address}`, { cookie });
    expect(s.status).toBe(200);
    expect(s.json).toMatchObject({
      agentId: ownerAgent.toString(),
      active: true,
      frozen: false,
      recipients: [providerAgent.toString()],
      categories: [categoryHash('research')],
      remaining: { dailyAtomic: '3000000', totalAtomic: '5000000' },
      ownerBalanceAtomic: '10000000',
    });
    expect(s.json.config.minTrustScore).toBe('40');
  });

  it('refuses a non-owner (NOT_AGENT_OWNER), a used key (SessionExists), a bad config (field named)', async () => {
    const now = (await h.dc.publicClient.getBlock()).timestamp;
    const base = { maxPerTx: '1000000', dailyCap: '3000000', totalCap: '5000000', expiry: (now + 86_400n).toString() };
    const fresh = privateKeyToAccount(generatePrivateKey()).address;
    const notOwner = await call(h, 'POST', '/policies/sessions/prepare', {
      cookie: strangerCookie,
      body: { agentId: ownerAgent.toString(), sessionKey: fresh, config: base },
    });
    expect([notOwner.status, notOwner.json.error.code]).toEqual([403, 'NOT_AGENT_OWNER']);
    const used = await call(h, 'POST', '/policies/sessions/prepare', {
      cookie,
      body: { agentId: ownerAgent.toString(), sessionKey: keys.prepared!.address, config: base },
    });
    expect(used.json.error.details.reason).toBe('SessionExists');
    const bad = await call(h, 'POST', '/policies/sessions/prepare', {
      cookie,
      body: { agentId: ownerAgent.toString(), sessionKey: fresh, preset: 'custom', config: { ...base, totalCap: '1' } },
    });
    expect([bad.status, bad.json.error.details.field]).toEqual([400, 'totalCap']);
    const noKey = await call(h, 'POST', '/policies/sessions/prepare', {
      body: { agentId: '1', sessionKey: fresh, config: base },
    });
    expect(noKey.status).toBe(401);
  });

  it("update/prepare builds updateSession + allowlist txs for the owner only; GET /policies/sessions lists the owner's", async () => {
    const key = keys.prepared!.address;
    const r = await call(h, 'POST', `/policies/sessions/${key}/update/prepare`, {
      cookie,
      body: { config: { dailyCap: '4000000' }, recipients: { agentIds: [lowAgent.toString()], allowed: true } },
    });
    expect(r.status).toBe(200);
    expect(r.json.config.dailyCap).toBe('4000000');
    expect(r.json.txs).toHaveLength(2);
    for (const tx of r.json.txs) await sendTx(owner, tx);
    const other = await call(h, 'POST', `/policies/sessions/${key}/update/prepare`, {
      cookie: strangerCookie,
      body: { config: { dailyCap: '1' } },
    });
    expect([other.status, other.json.error.details.reason]).toEqual([403, 'NotSessionOwner']);
    await h.index();
    const list = await call(h, 'GET', '/policies/sessions', { cookie });
    const mine = list.json.data.find((s: { sessionKey: string }) => s.sessionKey === key);
    expect(mine.config.dailyCap).toBe('4000000');
    expect(mine.recipients.sort()).toEqual([providerAgent.toString(), lowAgent.toString()].sort());
    expect(list.json.balanceAtomic).toBe('10000000');
    expect((await call(h, 'GET', '/policies/sessions', { cookie: strangerCookie })).json.data).toEqual([]);
  });
});

describe('POST /policies/evaluate: parity with on-chain previewPay', () => {
  it('a matrix of sessions × intents: same ok/reason as previewPay, and the off-chain checks name the same first failure', async () => {
    const sessions = {
      open: await newSession('open'),
      tight: await newSession('tight', { maxPerTx: 300_000n, dailyCap: 300_000n, totalCap: 900_000n }),
      approval: await newSession('approval', { approvalThreshold: 100_000n }),
      escrowOnly: await newSession('escrowOnly', { escrowOnly: true }),
      allow: await newSession('allow', { recipientAllowlistOnly: true, categoryAllowlistOnly: true }),
      standard: await newSession('standard', { preset: 'standard' }),
      strict: await newSession('strict', { preset: 'strict' }),
      staleGate: await newSession('staleGate', {
        minTrustScore: 10,
        fullTrustScore: 10,
        maxScoreAge: 1,
        reducedMaxPerTx: 0n,
      }),
      flags: await newSession('flags', {
        minTrustScore: 10,
        fullTrustScore: 10,
        maxScoreAge: 86_400,
        blockedRiskFlags: riskMask(['NEW_AGENT']),
      }),
      conf: await newSession('conf', { minTrustScore: 10, minConfidence: 50, fullTrustScore: 10, maxScoreAge: 86_400 }),
      revoked: await newSession('revoked'),
      notYet: await newSession('notYet', {
        validAfter: (await h.dc.publicClient.getBlock()).timestamp + 3600n,
      }),
    };
    await policyCall(h.dc, owner, 'setRecipients', [sessions.allow.address, [providerAgent], true]);
    await policyCall(h.dc, owner, 'setCategories', [sessions.allow.address, [categoryHash('research')], true]);
    await policyCall(h.dc, owner, 'revokeSession', [sessions.revoked.address]);
    // spend part of the tight session's day so OverDailyCap appears
    await payViaPolicy(h.dc, relayer, sessions.tight, {
      serviceId: lowService,
      payeeAgentId: lowAgent,
      payerAgentId: ownerAgent,
      payTo: (
        (await h.dc.publicClient.readContract({
          address: requireContract(h.dc.cfg, 'serviceRegistry'),
          abi: (await import('@chainpe-aevum/shared')).serviceRegistryAbi,
          functionName: 'getService',
          args: [lowService],
        })) as { payTo: `0x${string}` }
      ).payTo,
      amount: 200_000n,
      mode: 'direct',
    });
    await h.dc.testClient.increaseTime({ seconds: 10 }); // the scores are now 10 s old: older than staleGate's 1 s
    await h.index();
    const lowPayTo = (await call(h, 'GET', `/services/${lowService}`)).json.payTo;
    type Case = {
      svc: Hex32;
      payee: bigint;
      payTo: string;
      amount: bigint;
      mode: 'direct' | 'escrow';
      payerAgent?: bigint;
    };
    const cases: Case[] = [
      { svc: serviceId, payee: providerAgent, payTo: provider.address, amount: 500_000n, mode: 'escrow' },
      { svc: serviceId, payee: providerAgent, payTo: provider.address, amount: 500_000n, mode: 'direct' },
      { svc: directOnly, payee: providerAgent, payTo: provider.address, amount: 500_000n, mode: 'direct' },
      { svc: otherCategory, payee: providerAgent, payTo: provider.address, amount: 500_000n, mode: 'escrow' },
      { svc: lowService, payee: lowAgent, payTo: lowPayTo, amount: 200_000n, mode: 'escrow' },
      { svc: lowService, payee: lowAgent, payTo: lowPayTo, amount: 200_000n, mode: 'direct' },
      {
        svc: serviceId,
        payee: providerAgent,
        payTo: provider.address,
        amount: 500_000n,
        mode: 'escrow',
        payerAgent: 999n,
      },
    ];
    const seen = new Set<string>();
    let n = 0;
    for (const [name, key] of Object.entries({ ...sessions, unknown: privateKeyToAccount(generatePrivateKey()) })) {
      for (const c of cases) {
        const p = await policyIntent(h.dc, {
          serviceId: c.svc,
          payeeAgentId: c.payee,
          payerAgentId: c.payerAgent ?? ownerAgent,
          payTo: c.payTo as `0x${string}`,
          amount: c.amount,
          mode: c.mode,
        });
        const chain = await previewOnChain(p.intent, key.address);
        const r = await call(h, 'POST', '/policies/evaluate', {
          cookie,
          body: { sessionKey: key.address, intent: json(p.intent) },
        });
        expect(r.status, `${name}`).toBe(200);
        expect(
          r.json.parity,
          `${name} ${JSON.stringify(c, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))} → ${JSON.stringify(r.json.checks)}`,
        ).toBe(true);
        expect(r.json.ok).toBe(chain.ok);
        if (!chain.ok) expect(r.json.reason).toBe(chain.reason);
        else expect(r.json.reason).toBe(chain.reason === 'OwnerApprovalRequired' ? 'OwnerApprovalRequired' : null);
        seen.add(r.json.reason ?? 'ok');
        n++;
      }
    }
    // the matrix exercises every reason class it was built for
    for (const want of [
      'ok',
      'OwnerApprovalRequired',
      'OverPerTxCap',
      'OverDailyCap',
      'EscrowRequired',
      'RecipientNotAllowed',
      'CategoryNotAllowed',
      'TrustScoreTooLow',
      'TrustConfidenceTooLow',
      'TrustScoreStale',
      'RiskFlagBlocked',
      'ReducedTrustRequiresEscrow',
      'SessionInactive',
      'SessionNotYetValid',
      'SessionNotFound',
      'AgentMismatch',
    ])
      expect(seen, `missing ${want}`).toContain(want);
    expect(n).toBeGreaterThan(80);
  });

  it('frozen owner and paused vault: OwnerFrozen from previewPay; EnforcedPause added for a pause (pay reverts, previewPay does not)', async () => {
    const key = keys.open!;
    const p = await policyIntent(h.dc, {
      serviceId,
      payeeAgentId: providerAgent,
      payerAgentId: ownerAgent,
      payTo: provider.address,
      amount: 500_000n,
      mode: 'escrow',
    });
    await policyCall(h.dc, owner, 'freeze', []);
    const f = await call(h, 'POST', '/policies/evaluate', {
      cookie,
      body: { sessionKey: key.address, intent: json(p.intent) },
    });
    expect(f.json).toMatchObject({ ok: false, reason: 'OwnerFrozen', tier: 'blocked', parity: true });
    expect(f.json.reasonText).toMatch(/\[OwnerFrozen\]$/);
    await policyCall(h.dc, owner, 'unfreeze', []);
    const w = createWalletClient({ chain: toViemChain(h.dc.cfg), transport: http(h.dc.rpcUrl) });
    const pause = async (fn: 'pause' | 'unpause') =>
      h.dc.publicClient.waitForTransactionReceipt({
        hash: await w.writeContract({
          account: h.dc.deployer,
          address: policyAddress(h.dc),
          abi: paymentPolicyAbi,
          functionName: fn,
        }),
      });
    await pause('pause');
    const pz = await call(h, 'POST', '/policies/evaluate', {
      cookie,
      body: { sessionKey: key.address, intent: json(p.intent) },
    });
    expect(pz.json).toMatchObject({ ok: false, reason: 'EnforcedPause', paused: true, parity: true });
    await pause('unpause');
  });

  it('a plain-English sentence per reason (CLI §6 style), e.g. OverPerTxCap with the limit', async () => {
    const p = await policyIntent(h.dc, {
      serviceId,
      payeeAgentId: providerAgent,
      payerAgentId: ownerAgent,
      payTo: provider.address,
      amount: 500_000n,
      mode: 'escrow',
    });
    const r = await call(h, 'POST', '/policies/evaluate', {
      cookie,
      body: { sessionKey: keys.tight!.address, intent: json(p.intent) },
    });
    expect(r.json.reasonText).toBe(
      'Payment blocked by your policy: 0.50 tUSD8 is above the per-payment limit (0.30 tUSD8). [OverPerTxCap]',
    );
  });
});

describe('vault requests: Spend → authorize → awaiting_approval → WS approval.requested → OwnerApproval → signed', () => {
  it('the full approval flow, with the owner notified over /v1/ws', async () => {
    const key = keys.standard!; // standard preset: provider score 70 < 80 → reduced tier; confidence 30 < 40 → approval
    // the owner's dashboard listens
    const ws = new WebSocket(h.wsUrl, { headers: { cookie } });
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ws.on('message', (d) => events.push(JSON.parse(d.toString()) as (typeof events)[number]));
    await new Promise<void>((r) => ws.on('open', () => r()));
    ws.send(JSON.stringify({ op: 'subscribe', topics: ['approvals'] }));
    await waitFor(() => events.some((e) => e.type === 'subscribed'));
    // a stranger's socket may not subscribe to approvals
    const anon = new WebSocket(h.wsUrl);
    const anonEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
    anon.on('message', (d) => anonEvents.push(JSON.parse(d.toString()) as (typeof anonEvents)[number]));
    await new Promise<void>((r) => anon.on('open', () => r()));
    anon.send(JSON.stringify({ op: 'subscribe', topics: ['approvals'] }));
    await waitFor(() => anonEvents.some((e) => e.type === 'error'));
    expect(anonEvents.find((e) => e.type === 'error')!.data.code).toBe('UNAUTHENTICATED');
    anon.close();

    await h.index();
    const q = await call(h, 'POST', `/services/${serviceId}/requests`, {
      cookie,
      body: {
        payer: policyAddress(h.dc),
        sessionKey: key.address,
        inputHash: keccak256(toBytes('q')),
        clientNonce: randomBytes32(),
        mode: 'escrow',
      },
    });
    expect(q.status).toBe(201);
    expect(q.json.viaPolicy).toBe(true);
    expect(q.json.intent.payerAgentId).toBe(ownerAgent.toString()); // the session's payer agent
    expect(q.json.typedData.primaryType).toBe('Spend');
    const spendSig = await key.signTypedData(q.json.typedData);
    // a signature from another key is refused at once
    const bad = await call(h, 'POST', `/payments/intents/${q.json.intentId}/authorize`, {
      cookie,
      body: { sessionSignature: await privateKeyToAccount(generatePrivateKey()).signTypedData(q.json.typedData) },
    });
    expect([bad.status, bad.json.error.code]).toEqual([422, 'INVALID_SIGNATURE']);
    const a = await call(h, 'POST', `/payments/intents/${q.json.intentId}/authorize`, {
      cookie,
      body: { sessionSignature: spendSig },
    });
    expect(a.status).toBe(200);
    expect(a.json).toMatchObject({ status: 'awaiting_approval', reason: 'OwnerApprovalRequired', tier: 'reduced' });
    expect(a.json.reasonText).toMatch(/needs owner approval \(0\.50 tUSD8 to a payee with confidence 30\)/);
    await waitFor(() => events.some((e) => e.type === 'approval.requested'));
    const ev = events.find((e) => e.type === 'approval.requested')!;
    expect(ev.data).toMatchObject({
      intentId: q.json.intentId,
      amountAtomic: '500000',
      payeeAgentId: providerAgent.toString(),
      sessionKey: key.address,
    });
    // submit refuses while the owner has not approved
    const early = await call(h, 'POST', `/payments/intents/${q.json.intentId}/submit`, { cookie });
    expect(early.json.error.details.reason).toBe('OwnerApprovalRequired');
    // the owner's pending approvals
    const list = await call(h, 'GET', '/policies/approvals', { cookie });
    const item = list.json.data.find((x: { intentId: string }) => x.intentId === q.json.intentId);
    expect(item).toMatchObject({ amountAtomic: '500000', mode: 'escrow', trust: { score: null } });
    expect((await call(h, 'GET', '/policies/approvals', { cookie: strangerCookie })).json.data).toEqual([]);
    // the owner signs the OwnerApproval it fetched (GET intent carries the typed data)
    const g = await call(h, 'GET', `/payments/intents/${q.json.intentId}`, { cookie });
    expect(g.json.status).toBe('awaiting_approval');
    expect(g.json.typedData.owner).toBe(owner.address);
    const notOwner = await call(h, 'POST', `/payments/intents/${q.json.intentId}/authorize`, {
      cookie,
      body: { ownerSignature: await stranger.account.signTypedData(g.json.typedData.ownerApproval) },
    });
    expect(notOwner.json.error.code).toBe('INVALID_SIGNATURE');
    const ok = await call(h, 'POST', `/payments/intents/${q.json.intentId}/authorize`, {
      cookie,
      body: { ownerSignature: await owner.account.signTypedData(g.json.typedData.ownerApproval) },
    });
    expect(ok.json.status).toBe('signed');
    // the relayer can now run PaymentPolicy.pay with exactly what was signed: an eth_call of it succeeds
    const row = (
      await h.t.db.execute(
        (await import('drizzle-orm'))
          .sql`SELECT session_signature, owner_signature, spend_deadline::text FROM payment_intents WHERE id = ${q.json.intentId}`,
      )
    ).rows[0] as { session_signature: Hex; owner_signature: Hex; spend_deadline: string };
    const { encodeFunctionData } = await import('viem');
    const intent = q.json.intent;
    await h.dc.publicClient.call({
      account: relayer.account,
      to: policyAddress(h.dc),
      data: encodeFunctionData({
        abi: paymentPolicyAbi,
        functionName: 'pay',
        args: [
          {
            ...intent,
            payerAgentId: BigInt(intent.payerAgentId),
            payeeAgentId: BigInt(intent.payeeAgentId),
            amount: BigInt(intent.amount),
            validAfter: BigInt(intent.validAfter),
            validBefore: BigInt(intent.validBefore),
          },
          key.address,
          BigInt(row.spend_deadline),
          row.session_signature,
          row.owner_signature,
        ],
      }),
    });
    ws.close();
  });

  it('a payment the policy blocks is refused at authorize with the named reason; nothing is queued', async () => {
    await h.index();
    const q = await call(h, 'POST', `/services/${serviceId}/requests`, {
      cookie,
      body: {
        payer: policyAddress(h.dc),
        sessionKey: keys.tight!.address,
        inputHash: keccak256(toBytes('q2')),
        clientNonce: randomBytes32(),
      },
    });
    const a = await call(h, 'POST', `/payments/intents/${q.json.intentId}/authorize`, {
      cookie,
      body: { sessionSignature: await keys.tight!.signTypedData(q.json.typedData) },
    });
    expect([a.status, a.json.error.code, a.json.error.details.reason]).toEqual([
      422,
      'POLICY_REJECTED',
      'OverPerTxCap',
    ]);
    const g = await call(h, 'GET', `/payments/intents/${q.json.intentId}`, { cookie });
    expect(g.json.status).toBe('created');
  });

  it('sessionKey / payer mismatches are validation errors; POST /payments/intents re-quotes a vault request', async () => {
    await h.index();
    const eoa = await call(h, 'POST', `/services/${serviceId}/requests`, {
      cookie,
      body: {
        payer: owner.address,
        sessionKey: keys.open!.address,
        inputHash: keccak256(toBytes('x')),
        clientNonce: randomBytes32(),
      },
    });
    expect(eoa.status).toBe(400);
    const noKey = await call(h, 'POST', `/services/${serviceId}/requests`, {
      cookie,
      body: { payer: policyAddress(h.dc), inputHash: keccak256(toBytes('x')), clientNonce: randomBytes32() },
    });
    expect(noKey.status).toBe(400);
    const q = await call(h, 'POST', `/services/${serviceId}/requests`, {
      cookie,
      body: {
        payer: policyAddress(h.dc),
        sessionKey: keys.open!.address,
        inputHash: keccak256(toBytes('y')),
        clientNonce: randomBytes32(),
      },
    });
    // the relayer sends it between the route's read and its write: it is not reported (or stored) as cancelled
    let racing!: Promise<{ status: number }>;
    await h.t.db.transaction(async (tx) => {
      await tx.execute(sql`UPDATE payment_intents SET status = 'submitted' WHERE id = ${q.json.intentId}`);
      racing = call(h, 'DELETE', `/payments/intents/${q.json.intentId}`, { cookie });
      await new Promise((r) => setTimeout(r, 300));
    });
    expect((await racing).status).toBe(400);
    const raced = await h.t.db.execute(sql`SELECT status FROM payment_intents WHERE id = ${q.json.intentId}`);
    expect(raced.rows[0]).toEqual({ status: 'submitted' });
    await h.t.db.execute(sql`UPDATE payment_intents SET status = 'created' WHERE id = ${q.json.intentId}`);
    await call(h, 'DELETE', `/payments/intents/${q.json.intentId}`, { cookie });
    const re = await call(h, 'POST', '/payments/intents', {
      cookie,
      body: { requestId: q.json.requestId, viaPolicy: true, sessionKey: keys.open!.address },
    });
    expect(re.status).toBe(201);
    expect(re.json.viaPolicy).toBe(true);
    expect(re.json.typedData.spend.primaryType).toBe('Spend');
    // the live intent of the request comes back unchanged (idempotent), still the vault one
    const same = await call(h, 'POST', '/payments/intents', {
      cookie,
      body: { requestId: q.json.requestId, viaPolicy: false },
    });
    expect([same.status, same.json.intentId, same.json.viaPolicy]).toEqual([200, re.json.intentId, true]);
  });
});

describe('vault consumer actions, feedback, trust evaluate, counterparties, reputation', () => {
  let paid: { paymentId: Hex32; requestId: Hex32 };

  beforeAll(async () => {
    const p = await payViaPolicy(h.dc, relayer, keys.open!, {
      serviceId,
      payeeAgentId: providerAgent,
      payerAgentId: ownerAgent,
      payTo: provider.address,
      amount: 500_000n,
      mode: 'escrow',
    });
    paid = { paymentId: p.paymentId, requestId: p.intent.requestId };
    await submitCompletion(h.dc, provider, p.paymentId);
    await h.index();
  });

  it('confirm: typed data for the paying session key, then the signed action is queued for the relayer (idempotent)', async () => {
    const t1 = await call(h, 'POST', `/requests/${paid.requestId}/confirm`, { cookie, body: {} });
    expect(t1.status).toBe(200);
    expect(t1.json).toMatchObject({ kind: 'consumerAction', action: 'confirmEscrow', sessionKey: keys.open!.address });
    const sig = await keys.open!.signTypedData(t1.json.typedData);
    const badSig = await call(h, 'POST', `/requests/${paid.requestId}/confirm`, {
      cookie,
      body: { sessionSignature: await keys.tight!.signTypedData(t1.json.typedData), deadline: t1.json.deadline },
    });
    expect(badSig.json.error.details.reason).toBe('BadSessionSignature');
    const t2 = await call(h, 'POST', `/requests/${paid.requestId}/confirm`, {
      cookie,
      body: { sessionSignature: sig, deadline: t1.json.deadline },
    });
    expect(t2.status).toBe(202);
    expect(t2.json).toMatchObject({ kind: 'relayed', action: 'confirmEscrow', status: 'signed' });
    const again = await call(h, 'POST', `/requests/${paid.requestId}/confirm`, {
      cookie,
      body: { sessionSignature: sig, deadline: t1.json.deadline },
    });
    expect(again.json.actionId).toBe(t2.json.actionId);
    const acts = await call(h, 'GET', `/requests/${paid.requestId}/actions`);
    expect(acts.json.data).toHaveLength(1);
    // the queued signature is exactly what PaymentPolicy.confirmEscrow accepts
    await policyCall(h.dc, relayer, 'confirmEscrow', [paid.paymentId, BigInt(t1.json.deadline), sig]);
    await h.index();
    expect((await call(h, 'GET', `/requests/${paid.requestId}`)).json).toMatchObject({
      status: 'released',
      viaPolicy: true,
      sessionKey: keys.open!.address,
    });
  });

  it('dispute: the reason file is stored and the ConsumerAction dataHash covers it', async () => {
    const p = await payViaPolicy(h.dc, relayer, keys.open!, {
      serviceId,
      payeeAgentId: providerAgent,
      payerAgentId: ownerAgent,
      payTo: provider.address,
      amount: 500_000n,
      mode: 'escrow',
    });
    await submitCompletion(h.dc, provider, p.paymentId);
    await h.index();
    const body = { reasonCode: 'WRONG_OUTPUT', reasonText: 'not what was asked' };
    const t1 = await call(h, 'POST', `/requests/${p.intent.requestId}/dispute`, { cookie, body });
    expect(t1.json).toMatchObject({ kind: 'consumerAction', action: 'disputeEscrow' });
    expect(t1.json.reasonHash).toMatch(/^0x[0-9a-f]{64}$/);
    const sig = await keys.open!.signTypedData(t1.json.typedData);
    const t2 = await call(h, 'POST', `/requests/${p.intent.requestId}/dispute`, {
      cookie,
      body: { ...body, sessionSignature: sig, deadline: t1.json.deadline },
    });
    expect(t2.status).toBe(202);
    expect(t2.json.reasonHash).toBe(t1.json.reasonHash);
    await policyCall(h.dc, relayer, 'disputeEscrow', [
      p.paymentId,
      t1.json.reasonHash,
      t1.json.reasonUri,
      BigInt(t1.json.deadline),
      sig,
    ]);
    await h.index();
    expect((await call(h, 'GET', `/requests/${p.intent.requestId}`)).json.status).toBe('disputed');
  });

  it('feedback prepare names the paying session key as the client; the session key sends it and it counts', async () => {
    const r = await call(h, 'POST', '/reputation/feedback/prepare', {
      cookie,
      body: { requestId: paid.requestId, value: 88, comment: 'good' },
    });
    expect(r.status).toBe(200);
    expect(r.json.client).toBe(keys.open!.address);
    expect(r.json.schemaValid).toBe(true);
    await fundAccount(h.dc, keys.open!.address, { native: 10n ** 17n });
    const w = createWalletClient({ account: keys.open!, chain: toViemChain(h.dc.cfg), transport: http(h.dc.rpcUrl) });
    await h.dc.publicClient.waitForTransactionReceipt({
      hash: await w.sendTransaction({ to: r.json.call.to, data: r.json.call.data }),
    });
    // a stranger rates too (no eligibility)
    await giveFeedback(h.dc, stranger, providerAgent, 100n, paid.requestId);
    await h.index();
    const fb = await call(h, 'GET', `/agents/${providerAgent}/feedback`);
    const byClient = Object.fromEntries(fb.json.data.map((f: { client: string; counted: boolean }) => [f.client, f]));
    expect(byClient[keys.open!.address]).toMatchObject({ counted: true, value: '88' });
    expect(byClient[stranger.address]).toMatchObject({ counted: false, rejectionReason: 'CLIENT_MISMATCH' });
    const counted = await call(h, 'GET', `/agents/${providerAgent}/feedback?counted=true`);
    expect(counted.json.data).toHaveLength(1);
    const rep = await call(h, 'GET', `/agents/${providerAgent}/reputation`);
    expect(rep.json).toMatchObject({ total: 2, counted: 1, meanValue: 88, histogram: [0, 0, 0, 0, 1] });
    expect(rep.json.rejected).toEqual({ CLIENT_MISMATCH: 1 });
    expect(rep.json.onchain).toMatchObject({ count: '1', summaryValue: '88', match: true });
  });

  it('/trust/{id}/evaluate with a session key: the policy decision (reduced tier + owner approval for the standard preset)', async () => {
    const { TrustWorker } = await import('@chainpe-aevum/trust-scoring');
    const { MODEL_V1 } = await import('@chainpe-aevum/trust-engine');
    await new TrustWorker({
      db: h.t.db,
      chainId: h.dc.chainId,
      spec: MODEL_V1,
      trust: { neutralFunders: [], sharedHostSuffixes: [], chainpeValidators: [] },
    }).recompute();
    // the decision uses the on-chain commitment (70 / confidence 30), as PaymentPolicy does
    await commit(providerAgent, 70, 30, 0);
    const r = await call(h, 'POST', `/trust/${providerAgent}/evaluate`, {
      cookie,
      body: { forPayment: { amountAtomic: '500000', sessionKey: keys.standard!.address, serviceId } },
    });
    expect(r.status).toBe(200);
    expect(r.json.policyDecision).toMatchObject({
      available: true,
      ok: true,
      tier: 'reduced',
      needsOwnerApproval: true,
      serviceId,
      mode: 'escrow',
    });
    expect(r.json.policyDecision.reasonText).toMatch(/\[OWNER_APPROVAL_REQUIRED\]$/);
    const blocked = await call(h, 'POST', `/trust/${lowAgent}/evaluate`, {
      cookie,
      body: { forPayment: { amountAtomic: '200000', sessionKey: keys.standard!.address } },
    });
    expect(blocked.json.policyDecision).toMatchObject({ ok: false, tier: 'blocked', reason: 'TrustScoreTooLow' });
    expect(blocked.json.policyDecision.reasonText).toMatch(
      /^Agent #\d+ has trust 35\/100\. Your policy blocks payees under 40/,
    );
  });

  it('/agents/{id}/counterparties: pair stats per counterparty and role', async () => {
    const r = await call(h, 'GET', `/agents/${providerAgent}/counterparties`);
    expect(r.status).toBe(200);
    const pair = r.json.data.find(
      (x: { counterpartyAgentId: string }) => x.counterpartyAgentId === ownerAgent.toString(),
    );
    expect(pair).toMatchObject({
      role: 'provider',
      jobsTotal: 2,
      jobsSuccess: 1,
      jobsFailed: 0,
      amountTotalAtomic: '1000000',
      sameCluster: false,
    });
    expect(pair.feedbackGivenAvg).not.toBeNull();
    const asConsumer = await call(h, 'GET', `/agents/${ownerAgent}/counterparties?role=consumer`);
    expect(asConsumer.json.data.map((x: { counterpartyAgentId: string }) => x.counterpartyAgentId).sort()).toEqual(
      [providerAgent.toString(), lowAgent.toString()].sort(),
    );
    // each counterparty carries its current trust score + band (risk graph colours)
    for (const c of asConsumer.json.data as Array<{
      counterpartyAgentId: string;
      score: number | null;
      band: string | null;
    }>) {
      const ts = (
        await h.t.db.execute(
          sql`SELECT score FROM trust_scores WHERE agent_id = ${c.counterpartyAgentId} ORDER BY model_version DESC LIMIT 1`,
        )
      ).rows[0] as { score: number } | undefined;
      expect(c.score).toBe(ts?.score ?? null);
      const s = c.score;
      expect(c.band).toBe(
        s === null ? null : s >= 80 ? 'normal' : s >= 60 ? 'moderate' : s >= 40 ? 'low' : 'restricted',
      );
    }
    expect(
      (asConsumer.json.data as Array<{ counterpartyAgentId: string; score: number | null }>).find(
        (c) => c.counterpartyAgentId === lowAgent.toString(),
      )?.score,
    ).toEqual(expect.any(Number)); // scored by the trust worker earlier in this file
    expect((await call(h, 'GET', '/agents/abc/counterparties')).status).toBe(400);
  });
});

async function waitFor(f: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}
