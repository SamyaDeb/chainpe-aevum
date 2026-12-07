/**
 * on the full local stack (dev chain + API + WS hub + indexer + relayer + keeper; trust worker + commit publisher run by the test):
 * E2E-01 via the SDK only (steps 1–12; step 8's validator response and step 13's dashboard are not part
 * of this test: the validator service is and the dashboard +);
 *   SDK-01 policy paths: previewPay refusals before signing (OverPerTxCap, ReducedTrustRequiresEscrow), a custom (no-gate) session paying
 *   direct with self-submit and confirming through the vault, the auto-dispute on an evidence mismatch (relayed disputeEscrow), the
 *   policy module reads and owner txs (deposit, remaining, freeze, revoke, withdraw).
 * Every key is generated at runtime and kept in memory.
 */
import { createServer, type Server } from 'node:http';
import { createWalletClient, http, keccak256, toBytes } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, fundAccount } from '@chainpe-aevum/devkit';
import { ChainPeError, fiatTokenAbi, requireContract, toAtomic, toViemChain, type Hex32 } from '@chainpe-aevum/shared';
import { MODEL_V1 } from '@chainpe-aevum/trust-engine';
import { CommitPublisher, TrustWorker } from '@chainpe-aevum/trust-scoring';
import { ChainPe } from '../src/index.ts';
import { startStack, type Stack } from './stack.ts';

let s: Stack;
let provider: ChainPe, owner: ChainPe, agent: ChainPe;
let ownerAcct: PrivateKeyAccount, session: PrivateKeyAccount, customSession: PrivateKeyAccount;
let server: Server;
let endpoint: string;
let research: Hex32, directSvc: Hex32, pricey: Hex32;
let providerAgent: bigint, ownerAgent: bigint;
let cookie: string;
let worker: TrustWorker, publisher: CommitPublisher;
const served = new Set<string>();
let mismatch = false;

const wait = async (f: () => Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 250));
  }
};
const usd = (a: `0x${string}`) =>
  s.dc.publicClient.readContract({
    address: s.dc.cfg.paymentTokens[0]!.address,
    abi: fiatTokenAbi,
    functionName: 'balanceOf',
    args: [a],
  }) as Promise<bigint>;

/** trust worker recompute + one commit batch, then wait until the indexer has the ScoreCommitted */
async function scoreAndCommit() {
  await new Promise((r) => setTimeout(r, 1500)); // let the indexer confirm the latest events
  await worker.recompute();
  await publisher.publishOnce();
  await wait(async () => {
    const t = (await provider.trust.get(providerAgent).catch(() => null)) as { onchain: unknown } | null;
    return !!t?.onchain;
  });
}

beforeAll(async () => {
  s = await startStack({ keeper: true });
  const pAcct = privateKeyToAccount(generatePrivateKey());
  ownerAcct = privateKeyToAccount(generatePrivateKey());
  session = privateKeyToAccount(generatePrivateKey());
  customSession = privateKeyToAccount(generatePrivateKey());
  await fundAccount(s.dc, pAcct.address, {});
  await fundAccount(s.dc, ownerAcct.address, { tusd8: 5_000_000n }); // E2E fixture: ownerA 5 tUSD8
  const opts = { network: s.dc.cfg, rpcUrl: s.dc.rpcUrl };
  provider = await new ChainPe({ ...opts, account: pAcct, apiUrl: s.apiUrl, apiKey: await s.apiKeyFor(pAcct) }).init();
  const ownerKey = await s.apiKeyFor(ownerAcct);
  owner = await new ChainPe({ ...opts, account: ownerAcct, apiUrl: s.apiUrl, apiKey: ownerKey }).init();
  cookie = await s.sessionCookie(ownerAcct);
  worker = new TrustWorker({
    db: s.t.db,
    chainId: s.dc.chainId,
    spec: MODEL_V1,
    trust: { neutralFunders: [], sharedHostSuffixes: [], chainpeValidators: [] },
  });
  publisher = new CommitPublisher({
    db: s.t.db,
    chainId: s.dc.chainId,
    registry: requireContract(s.dc.cfg, 'trustScoreRegistry'),
    publicClient: s.dc.publicClient,
    wallet: createWalletClient({ account: s.dc.scorer, chain: toViemChain(s.dc.cfg), transport: http(s.dc.rpcUrl) }),
    minTxIntervalMs: 0, // the test commits twice within a minute (production: ≤ 1 tx per 60 s)
  });

  // the provider's backend behind its paid endpoint (what `chainpe start` does, inlined): serve once after a confirmed payment
  const port = await freePort();
  endpoint = `http://127.0.0.1:${port}/research`;
  server = createServer(async (req, res) => {
    const rid = req.headers['x-chainpe-request-id'] as Hex32;
    const pid = req.headers['x-chainpe-payment-id'] as Hex32;
    try {
      const p = await provider.payments.get(pid);
      const ok =
        p.finality !== 'included' &&
        (p.mode === 'direct' ? p.receiptStatus === 'settled' : p.escrowStatus === 'funded');
      if (!ok || served.has(rid)) return void res.writeHead(402).end(JSON.stringify({ error: 'payment required' }));
      served.add(rid);
      const out = JSON.stringify({ answer: 'ERC-8004 adoption is growing', sources: 4 });
      if (p.mode === 'escrow') {
        const ev = provider.requests.buildEvidence({
          requestId: rid,
          paymentId: pid,
          serviceId: research,
          providerAgentId: providerAgent,
          output: out,
          startedAt: new Date(),
          finishedAt: new Date(),
        });
        await provider.requests.submitCompletion(pid, ev);
        res.setHeader('x-chainpe-evidence-hash', ev.hash);
      }
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(mismatch ? JSON.stringify({ answer: 'something else' }) : out);
    } catch (e) {
      res.writeHead(500).end(String(e));
    }
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
}, 600_000);

afterAll(async () => {
  await new Promise((r) => server?.close(r));
  await s?.stop();
});

const meta = (name: string, modes: Array<'direct' | 'escrow'>, price: string) => ({
  schema: 'chainpe.service.v1',
  name,
  category: 'research',
  title: 'Cited research brief',
  description: 'cited research brief',
  pricing: { token: 'tUSD8', amountAtomic: price },
  paymentModes: modes,
});

describe('E2E-01 via the SDK (happy path, the demo)', () => {
  let requestId: Hex32;
  let rank0: number;
  let score0: number;

  it('1–2: A and B registered (inspect shows checks); B publishes research (0.5 tUSD8, escrow, 10 m / 2 m)', async () => {
    providerAgent = (
      await provider.agents.register({
        name: 'Atlas',
        description: 'research',
        capabilities: ['research.summarize'],
        endpoint,
      })
    ).agentId;
    ownerAgent = (
      await owner.agents.register({ name: 'Consumer A', description: 'buys research', endpoint: 'https://a.example' })
    ).agentId;
    research = (
      await provider.services.publish({
        name: 'research',
        price: toAtomic('0.5'),
        category: 'research',
        modes: ['escrow'],
        endpoint,
        completionWindowS: 600,
        reviewWindowS: 120,
        metadata: meta('research', ['escrow'], '500000'),
      })
    ).serviceId;
    directSvc = (
      await provider.services.publish({
        name: 'research-direct',
        price: toAtomic('0.5'),
        category: 'research',
        modes: ['direct'],
        endpoint,
        metadata: meta('research-direct', ['direct'], '500000'),
      })
    ).serviceId;
    pricey = (
      await provider.services.publish({
        name: 'research-deep',
        price: toAtomic('1.5'),
        category: 'research',
        modes: ['escrow'],
        endpoint,
        metadata: meta('research-deep', ['escrow'], '1500000'),
      })
    ).serviceId;
    await wait(async () => !!(await provider.services.get(pricey).catch(() => null)));
    const ins = (await provider.agents.inspect(providerAgent)) as {
      checks: Record<string, boolean>;
      services: unknown[];
    };
    expect(ins.checks.registered).toBe(true);
    expect(ins.services).toHaveLength(3);
    // the agent process: no wallet of its own (the session key signs), the owner's scoped API key
    agent = await new ChainPe({
      network: s.dc.cfg,
      rpcUrl: s.dc.rpcUrl,
      apiUrl: s.apiUrl,
      apiKey: await s.apiKeyFor(ownerAcct),
      agentId: ownerAgent,
    }).init();
  });

  it('A funds the vault (EIP-3009 deposit) and creates a standard session (maxPerTx 1, daily 3, total 5, 7 d)', async () => {
    await owner.policy.deposit(toAtomic('5'));
    expect(await owner.policy.balance()).toBe(5_000_000n);
    const c = await owner.policy.createSession({
      sessionKey: session.address,
      agentId: ownerAgent,
      preset: 'standard',
      maxPerTx: toAtomic('1'),
      dailyCap: toAtomic('3'),
      totalCap: toAtomic('5'),
    });
    expect(c.config).toMatchObject({
      minTrustScore: 40,
      fullTrustScore: 80,
      reducedMaxPerTx: 500_000n,
      approvalBelowScore: 60,
    });
    const onchain = await owner.policy.getSession(session.address);
    expect(onchain).toMatchObject({ owner: ownerAcct.address, active: true });
    expect(onchain!.config).toEqual(c.config);
    expect(await owner.policy.remaining(session.address)).toEqual({ daily: 3_000_000n, total: 5_000_000n });
  });

  it('3: discovery returns B with score 43, confidence 0, band low (after the first commit)', async () => {
    await scoreAndCommit();
    const [hit] = (await agent.services.discover({ q: 'research', includeUnverified: true, mode: 'escrow' })).filter(
      (x) => x.serviceId === research,
    );
    expect(hit).toBeDefined();
    const provider_ = (hit as unknown as { provider: { score: number; confidence: number; band: string } }).provider;
    expect(provider_).toMatchObject({ score: 43, confidence: 0, band: 'low' });
    rank0 = hit!.rank;
    score0 = provider_.score;
    expect((await agent.trust.onchain(providerAgent))?.score).toBe(43);
  });

  it('4: trust.evaluate(B, 0.5, session) → reduced tier + owner approval', async () => {
    const e = await agent.trust.evaluate(providerAgent, {
      amount: toAtomic('0.5'),
      sessionKey: session.address,
      serviceId: research,
    });
    expect(e.report.score).toBe(43);
    expect(e.decision).toMatchObject({ ok: true, tier: 'reduced', needsOwnerApproval: true });
    expect(e.decision!.reasonText).toMatch(/needs owner approval \(0\.50 tUSD8 to a payee with confidence 0\)/);
  });

  it('5–9: request via the vault: Spend signed, awaiting_approval + WS approval.requested, owner approves, pay, served, evidence matched, relayed confirmEscrow releases', async () => {
    const ws = new WebSocket(s.wsUrl, { headers: { cookie } });
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ws.on('message', (d) => events.push(JSON.parse(d.toString()) as (typeof events)[number]));
    await new Promise<void>((r) => ws.on('open', () => r()));
    ws.send(JSON.stringify({ op: 'subscribe', topics: ['approvals'] }));
    await wait(async () => events.some((e) => e.type === 'subscribed'));
    const before = await usd(provider.account!.address);
    const approvals: string[] = [];
    const r = await agent.request<{ answer: string }>(research, {
      body: { question: 'State of ERC-8004 adoption in 2026?' },
      maxAmount: toAtomic('0.5'),
      viaPolicy: {
        sessionKey: session,
        // the owner approves from its own machine (here: the owner's SDK, as `chainpe policy approve` does)
        onApprovalRequired: async ({ intentId }) => {
          approvals.push(intentId);
          await wait(async () => events.some((e) => e.type === 'approval.requested'));
          const list = await owner.policy.approvals();
          expect(list.data.map((x) => x.intentId)).toContain(intentId);
          await owner.policy.approve(intentId);
        },
      },
      autoConfirm: 'on-match',
      timeoutMs: 60_000,
    });
    requestId = r.requestId;
    expect(approvals).toHaveLength(1);
    const ev = events.find((e) => e.type === 'approval.requested')!;
    expect(ev.data).toMatchObject({
      intentId: approvals[0],
      amountAtomic: '500000',
      payeeAgentId: providerAgent.toString(),
    });
    expect(r.response.status).toBe(200);
    expect(r.body.answer).toContain('ERC-8004');
    expect(r.mode).toBe('escrow');
    expect(r.evidence).toEqual({ hash: expect.stringMatching(/^0x/), matched: true });
    expect(r.confirmed).toMatch(/^0x[0-9a-f]{64}$/);
    await wait(async () => (await agent.requests.status(r.requestId)).status === 'released');
    const st = await agent.requests.status(r.requestId);
    expect(st).toMatchObject({ status: 'released', outcome: 'confirmed', feedbackEligible: true, viaPolicy: true });
    expect(await usd(provider.account!.address)).toBe(before + 500_000n);
    expect((await agent.payments.verify(r.paymentId)).match).toBe(true);
    // the session key never paid gas, never held tUSD8
    expect(await s.dc.publicClient.getBalance({ address: session.address })).toBe(0n);
    expect(await owner.policy.remaining(session.address)).toEqual({ daily: 2_500_000n, total: 4_500_000n });
    ws.close();
  });

  it('10: A gives feedback 90 from its session key → counted', async () => {
    await fundAccount(s.dc, session.address, { native: 5n * 10n ** 16n }); // what --feedback-gas (0.05 tQDAY) sends
    await agent.reputation.give(requestId, 90, 'Accurate with 4 sources', { from: session });
    await wait(async () => (await agent.reputation.list(providerAgent, { counted: true })).data.length === 1);
    const fb = (await agent.reputation.list(providerAgent)).data[0]!;
    expect(fb).toMatchObject({ client: session.address, counted: true, value: '90' });
    expect(await agent.reputation.summary(providerAgent)).toMatchObject({ counted: 1, meanValue: 90 });
  });

  it('11–12: the trust worker recomputes B (score up), ScoreCommitted, onchain.fresh = true; B ranks higher', async () => {
    // the worker scores the confirmed world (3 confirmations): recompute until the release and the feedback are in it
    await wait(async () => {
      await worker.recompute();
      return (await agent.trust.get(providerAgent)).score > score0;
    }, 60_000);
    await publisher.publishOnce();
    const t = await agent.trust.get(providerAgent);
    expect(t.score).toBeGreaterThan(score0);
    // TE-13 without the validator's response (not built yet): score 47, confidence 5
    expect([t.score, t.confidence]).toEqual([47, 5]);
    await wait(async () => ((await agent.trust.onchain(providerAgent))?.score ?? 0) === t.score);
    expect((t.onchain ?? (await agent.trust.get(providerAgent)).onchain) as unknown).not.toBeNull();
    expect((await agent.trust.onchain(providerAgent))?.fresh).toBe(true);
    const [hit] = (await agent.services.discover({ q: 'research', includeUnverified: true, mode: 'escrow' })).filter(
      (x) => x.serviceId === research,
    );
    expect(hit!.rank).toBeGreaterThan(rank0);
  });
});

describe('SDK-01 policy paths', () => {
  it('previewPay refuses before anything is signed: OverPerTxCap (1.5 > 1) and ReducedTrustRequiresEscrow (direct to a reduced-tier payee)', async () => {
    const e1 = await agent
      .request(pricey, { maxAmount: toAtomic('2'), viaPolicy: { sessionKey: session } })
      .catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(ChainPeError);
    expect(e1).toMatchObject({ code: 'OverPerTxCap' });
    expect((e1 as Error).message).toMatch(/above the per-payment limit \(1\.00 tUSD8\)\. \[OverPerTxCap\]$/);
    const e2 = await agent
      .request(directSvc, { maxAmount: toAtomic('0.5'), viaPolicy: { sessionKey: session } })
      .catch((e: unknown) => e);
    expect(e2).toMatchObject({ code: 'ReducedTrustRequiresEscrow' });
    const d = await agent.policy.preview(
      (await agent.payments.quote(directSvc, { viaPolicy: { sessionKey: session } })).intent,
      session.address,
    );
    expect(d).toMatchObject({ ok: false, tier: 'blocked', reason: 'ReducedTrustRequiresEscrow', parity: true });
  });

  it('a custom session (no trust gate): direct payment self-submitted by the owner, confirmService relayed through the vault', async () => {
    await owner.policy.createSession({
      sessionKey: customSession.address,
      agentId: ownerAgent,
      preset: 'custom',
      maxPerTx: toAtomic('1'),
      dailyCap: toAtomic('2'),
      totalCap: toAtomic('2'),
    });
    const paid = await owner.payments.pay(directSvc, {
      maxAmount: toAtomic('0.5'),
      viaPolicy: { sessionKey: customSession },
      submit: 'self',
    });
    expect(paid.status).toMatchObject({ mode: 'direct', finality: 'confirmed' });
    const tx = await agent.requests.confirm(paid.paymentId, 'direct', {
      viaPolicy: { sessionKey: customSession },
      requestId: paid.requestId,
    });
    expect(tx).toMatch(/^0x/);
    await wait(async () => (await agent.requests.status(paid.requestId)).status === 'confirmed');
    expect((await agent.requests.status(paid.requestId)).outcome).toBe('satisfied');
  });

  it('auto-dispute on an evidence mismatch: the session key signs disputeEscrow, the relayer submits it (E2E-04 first half)', async () => {
    mismatch = true;
    try {
      const r = await agent.request(research, {
        body: { question: 'again' },
        maxAmount: toAtomic('0.5'),
        viaPolicy: { sessionKey: customSession },
        timeoutMs: 60_000,
      });
      expect(r.evidence).toMatchObject({ matched: false });
      expect(r.disputed).toMatch(/^0x/);
      await wait(async () => (await agent.requests.status(r.requestId)).status === 'disputed');
    } finally {
      mismatch = false;
    }
  });

  it('owner controls: freeze blocks (OwnerFrozen before signing), unfreeze, revoke (SessionInactive), withdraw the rest', async () => {
    await owner.policy.freeze();
    await expect(
      agent.request(research, { maxAmount: toAtomic('0.5'), viaPolicy: { sessionKey: customSession } }),
    ).rejects.toMatchObject({ code: 'OwnerFrozen' });
    await owner.policy.unfreeze();
    await owner.policy.revoke(customSession.address);
    await expect(
      agent.request(research, { maxAmount: toAtomic('0.5'), viaPolicy: { sessionKey: customSession } }),
    ).rejects.toMatchObject({ code: 'SessionInactive' });
    const bal = await owner.policy.balance();
    const before = await usd(ownerAcct.address);
    await owner.policy.withdraw(bal);
    expect(await owner.policy.balance()).toBe(0n);
    expect(await usd(ownerAcct.address)).toBe(before + bal);
    // presets are pure
    expect(owner.policy.presets.strict(1_000_000n, 2_000_000n, 3_000_000n, { agentId: 1n })).toMatchObject({
      minTrustScore: 60,
      minConfidence: 20,
      reducedMaxPerTx: 250_000n,
    });
    void keccak256(toBytes(''));
  });
});
