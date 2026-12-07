/**
 * E2E-01 ★ Happy path (the demo, automated): steps 1–13 on one isolated local stack.
 * Every step asserts on-chain state, DB state and API output. B is served by the real provider proxy (`chainpe start`) in front of an
 * ordinary backend; A pays through its PaymentPolicy session (standard preset) with the owner's approval; the ChainPe validator
 * answers; the trust worker (event-driven, 20 s debounce so one job's events land in one recompute) rescores B and commits it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from '@playwright/test';
import { fundAccount } from '@chainpe-aevum/devkit';
import {
  agentPaymentEscrowAbi,
  identityRegistryAbi,
  paymentPolicyAbi,
  requireContract,
  serviceRegistryAbi,
  toAtomic,
  trustScoreRegistryAbi,
  validationRegistryAbi,
  type Hex32,
} from '@chainpe-aevum/shared';
import type { ChainPe } from '@chainpe-aevum/sdk';
import { startBackend, type Backend } from '../lib/backend.ts';
import { serveDashboard } from '../lib/dashboard.ts';
import {
  createWallets,
  openSessionA,
  PRICE,
  registerAB,
  seedMarket,
  settleAndScore,
  waitFor,
  type Fixtures,
  type MarketAgent,
  type MarketName,
} from '../lib/fixtures.ts';
import {
  api,
  events,
  read,
  startProviderProxy,
  tusd8,
  wsClient,
  type ProviderProxy,
  type WsClient,
} from '../lib/io.ts';
import { sql, startStack, type Stack } from '../lib/stack.ts';
import { freePort } from '@chainpe-aevum/devkit';

/** cold-start scores of the pinned market history (lib/fixtures.ts MARKET_HISTORY) */
const PINNED_MARKET: Record<MarketName, [number, number]> = {
  C: [64, 48],
  D: [61, 39],
  E: [54, 14],
  F: [55, 14],
  G: [44, 7],
  H: [43, 7],
};
/** B's 1-based position in `/services?q=research` before (43 / 0) and after the job (TE-13: 50 / 10) */
const P0 = 7;
const P1 = 5;

let s: Stack;
let f: Omit<Fixtures, 'market'>;
let market: Record<MarketName, MarketAgent>;
let backend: Backend;
let proxy: ProviderProxy;
let ws: WsClient;
let consumerA: ChainPe, agentSdk: ChainPe;
let agentA: bigint, agentB: bigint, research: Hex32;
let cookieA: string;
const out: {
  requestId?: Hex32;
  paymentId?: Hex32;
  intentId?: string;
  fundTx?: Hex32;
  confirmTx?: Hex32;
  feedbackTx?: Hex32;
  evidenceHash?: Hex32;
  walletB0?: bigint;
} = {};

const position = async (q = 'research') => {
  const r = await api<{
    data: Array<{ serviceId: string; provider: { score: number; confidence: number; band: string } }>;
  }>(s, `/services?q=${q}&includeUnverified=true`);
  return { list: r.body.data, pos: r.body.data.findIndex((x) => x.serviceId === research) + 1 };
};

beforeAll(async () => {
  s = await startStack({ trustDebounceMs: 20_000 });
  f = await createWallets(s);
  const seeded = await seedMarket(s, f);
  market = seeded.market;
  await settleAndScore(s, seeded.lastEventBlock);
  backend = await startBackend();
  cookieA = await s.sessionCookie(f.ownerA);
  ws = await wsClient(s, cookieA);
  await ws.subscribe(['approvals', 'ranking']);
}, 300_000);

afterAll(async () => {
  ws?.close();
  await proxy?.close();
  await backend?.close();
  await s?.stop();
});

describe('E2E-01 happy path', () => {
  it('fixture: the market agents C–H carry their pinned cold-start scores', async () => {
    const rows = await s.q<{ agent_id: string; score: number; confidence: number }>(
      sql`SELECT agent_id, score, confidence FROM trust_scores`,
    );
    for (const [name, [score, confidence]] of Object.entries(PINNED_MARKET)) {
      const id = market[name as MarketName].agentId.toString();
      expect(
        rows.find((r) => r.agent_id === id),
        name,
      ).toMatchObject({ score, confidence });
    }
  });

  it('1–2: A and B registered (identity events indexed, inspect shows checks); B publishes research (ServicePublished, metadata valid)', async () => {
    const proxyPort = await freePort();
    const endpoint = `http://127.0.0.1:${proxyPort}/research`;
    ({ consumerA, agentA, agentB, research } = await registerAB(s, f, { endpoint }));
    // chain
    const idr = requireContract(s.dc.cfg, 'identityRegistry');
    expect(await read(s, idr, identityRegistryAbi, 'ownerOf', [agentB])).toBe(f.ownerB.address);
    expect(await read(s, idr, identityRegistryAbi, 'getAgentWallet', [agentB])).toBe(f.walletB.address);
    expect(await read(s, idr, identityRegistryAbi, 'ownerOf', [agentA])).toBe(f.ownerA.address);
    const svc = await read<{
      price: bigint;
      modes: number;
      payTo: string;
      requiredValidator: string;
      completionWindow: number;
      reviewWindow: number;
      active: boolean;
    }>(s, requireContract(s.dc.cfg, 'serviceRegistry'), serviceRegistryAbi, 'getService', [research]);
    expect(svc).toMatchObject({
      price: PRICE,
      modes: 2,
      payTo: f.walletB.address,
      requiredValidator: s.validatorAccount.address,
      completionWindow: 600,
      reviewWindow: 120,
      active: true,
    });
    expect(
      await events(s, requireContract(s.dc.cfg, 'serviceRegistry'), serviceRegistryAbi, 'ServicePublished', {
        serviceId: research,
      }),
    ).toHaveLength(1);
    // DB
    await waitFor(async () => {
      const [a] = await s.q<{ name: string }>(sql`SELECT name FROM agents WHERE agent_id = ${agentB.toString()}`);
      const [w] = await s.q<{ n: string }>(
        sql`SELECT count(*)::text AS n FROM agent_wallets WHERE agent_id = ${agentB.toString()}`,
      );
      return a?.name === 'Atlas Research' && w?.n !== '0';
    });
    // the metadata document is checked by the indexer's fetch worker, asynchronously
    await waitFor(
      async () =>
        (
          await s.q<{ v: boolean }>(sql`SELECT metadata_valid AS v FROM agent_services WHERE service_id = ${research}`)
        )[0]?.v === true,
      60_000,
      'metadata validated',
    );
    const [row] = await s.q<{ metadata_valid: boolean; price_atomic: string; pay_to: string }>(
      sql`SELECT metadata_valid, price_atomic::text, pay_to FROM agent_services WHERE service_id = ${research}`,
    );
    expect(row).toMatchObject({
      metadata_valid: true,
      price_atomic: '500000',
      pay_to: f.walletB.address.toLowerCase(),
    });
    // API
    const ins = await api<{ checks: Record<string, boolean>; services: unknown[] }>(s, `/agents/${agentB}/inspect`);
    expect(ins.status).toBe(200);
    expect(ins.body.checks).toMatchObject({ registered: true, walletVerified: true });
    expect(ins.body.services).toHaveLength(1);
    expect((await api<{ metadataValid: boolean }>(s, `/services/${research}`)).body.metadataValid).toBe(true);

    // B's provider proxy in front of the backend: unpaid calls get a 402 with the quote
    proxy = await startProviderProxy(s, {
      key: f.ownerBKey,
      apiKey: await s.apiKeyFor(f.ownerB),
      serviceId: research,
      target: backend.url,
      port: proxyPort,
    });
    const unpaid = await fetch(endpoint, { method: 'POST', body: '{}' });
    expect(unpaid.status).toBe(402);
    expect(((await unpaid.json()) as { chainpe: { amountAtomic: string } }).chainpe.amountAtomic).toBe('500000');
    expect(backend.hits).toBe(0);
  });

  it('3: /services?q=research returns B with score 43, confidence 0, band low at position P0', async () => {
    await waitFor(
      async () => (await s.q(sql`SELECT 1 FROM trust_scores WHERE agent_id = ${agentB.toString()}`)).length === 1,
      90_000,
      'B scored',
    );
    const { list, pos } = await position();
    expect(list.find((x) => x.serviceId === research)!.provider).toMatchObject({
      score: 43,
      confidence: 0,
      band: 'low',
    });
    expect(pos).toBe(P0);
    // committed on-chain by the publisher (the vault's trust gate reads this)
    const tsr = requireContract(s.dc.cfg, 'trustScoreRegistry');
    await waitFor(
      async () =>
        (await read<{ score: number; computedAt: bigint }>(s, tsr, trustScoreRegistryAbi, 'getScore', [agentB]))
          .computedAt > 0n,
      60_000,
      'B committed',
    );
    expect((await read<{ score: number }>(s, tsr, trustScoreRegistryAbi, 'getScore', [agentB])).score).toBe(43);
    const hist = await s.q(sql`SELECT score FROM trust_score_history WHERE agent_id = ${agentB.toString()}`);
    expect(hist).toEqual([{ score: 43 }]);
  });

  it('4: /trust/B/evaluate {amount 0.5, sessionKey} → reduced tier + owner approval', async () => {
    const c = await openSessionA(consumerA, f, agentA);
    expect(c.config).toMatchObject({
      minTrustScore: 40,
      fullTrustScore: 80,
      reducedMaxPerTx: 500_000n,
      approvalBelowScore: 60,
    });
    // chain: the session as configured (§1 policy fixture)
    const pol = requireContract(s.dc.cfg, 'paymentPolicy');
    expect(await read<bigint>(s, pol, paymentPolicyAbi, 'balanceOf', [f.ownerA.address])).toBe(toAtomic('5'));
    expect((await consumerA.policy.getSession(f.sessionA.address))?.config).toEqual(c.config);
    // DB: the indexer projected the session
    await waitFor(
      async () =>
        (await s.q(sql`SELECT 1 FROM spending_policies WHERE session_key = ${f.sessionA.address.toLowerCase()}`))
          .length === 1,
    );
    // API
    const r = await api<{
      score: number;
      policyDecision: { ok: boolean; tier: string; needsOwnerApproval: boolean; reasonText: string };
    }>(s, `/trust/${agentB}/evaluate`, {
      key: await s.apiKeyFor(f.ownerA),
      body: { forPayment: { amountAtomic: '500000', sessionKey: f.sessionA.address, serviceId: research } },
    });
    expect(r.status).toBe(200);
    expect(r.body.score).toBe(43);
    expect(r.body.policyDecision).toMatchObject({ ok: true, tier: 'reduced', needsOwnerApproval: true });
    expect(r.body.policyDecision.reasonText).toMatch(/needs owner approval/);
  });

  it('5–9: request + intent → Spend signed → awaiting_approval + WS approval.requested → OwnerApproval → pay (PolicySpend + EscrowFunded, confirmed at 3) → proxy serves → completion + validator 90+ → hash verified → relayed confirmEscrow → EscrowReleased(1), FeedbackEligible(2)', async () => {
    out.walletB0 = await tusd8(s, f.walletB.address);
    // the agent process: the session key signs, the owner's scoped API key reads
    agentSdk = await s.sdk(undefined, { agentId: agentA, apiKeyFrom: f.ownerA });
    const r = await agentSdk.request<{ answer: string; sources: string[] }>(research, {
      body: { question: 'State of ERC-8004 adoption in 2026?' },
      maxAmount: toAtomic('0.5'),
      viaPolicy: {
        sessionKey: f.sessionA,
        onApprovalRequired: async ({ intentId }) => {
          out.intentId = intentId;
          // 5: DB + API + WS all say awaiting_approval
          const [row] = await s.q<{ status: string; via_policy: boolean; session_signature: string | null }>(
            sql`SELECT status, via_policy, session_signature FROM payment_intents WHERE id = ${intentId}`,
          );
          expect(row).toMatchObject({ status: 'awaiting_approval', via_policy: true });
          expect(row!.session_signature).toMatch(/^0x[0-9a-f]+$/);
          expect(
            (await api<{ status: string }>(s, `/payments/intents/${intentId}`, { cookie: cookieA })).body.status,
          ).toBe('awaiting_approval');
          const ev = await ws.waitFor((x) => x.type === 'approval.requested' && x.data.intentId === intentId, 20_000);
          expect(ev.data).toMatchObject({ amountAtomic: '500000', payeeAgentId: agentB.toString() });
          // nothing was sent yet
          expect(
            await read<bigint>(s, requireContract(s.dc.cfg, 'paymentPolicy'), paymentPolicyAbi, 'balanceOf', [
              f.ownerA.address,
            ]),
          ).toBe(toAtomic('5'));
          // 6: the human owner approves (OwnerApproval, as the dashboard / `chainpe policy approve` do)
          await consumerA.policy.approve(intentId);
        },
      },
      autoConfirm: 'on-match',
      timeoutMs: 90_000,
    });
    out.requestId = r.requestId;
    out.paymentId = r.paymentId;
    out.fundTx = r.txHash;
    out.confirmTx = r.confirmed;
    expect(out.intentId).toBeDefined();

    // 6: chain — PolicySpend (owner approved) + EscrowFunded in the relayer's pay tx; API finality confirmed after 3 blocks
    const pol = requireContract(s.dc.cfg, 'paymentPolicy');
    const esc = requireContract(s.dc.cfg, 'agentPaymentEscrow');
    const [spend] = await events<{ ownerApproved: boolean; amount: bigint; sessionKey: string }>(
      s,
      pol,
      paymentPolicyAbi,
      'PolicySpend',
      { paymentId: r.paymentId },
    );
    expect(spend!.args).toMatchObject({ ownerApproved: true, amount: PRICE, sessionKey: f.sessionA.address });
    const [funded] = await events<{ amount: bigint; payTo: string }>(s, esc, agentPaymentEscrowAbi, 'EscrowFunded', {
      paymentId: r.paymentId,
    });
    expect(funded!.transactionHash).toBe(spend!.transactionHash);
    expect(funded!.args).toMatchObject({ amount: PRICE, payTo: f.walletB.address });
    const pay = await api<{ finality: string; confirmations: number; txHash: string; viaPolicy?: boolean }>(
      s,
      `/payments/${r.paymentId}`,
    );
    expect(pay.body.finality).toMatch(/confirmed|verified/);
    expect(pay.body.confirmations).toBeGreaterThanOrEqual(3);
    expect(pay.body.txHash).toBe(funded!.transactionHash);
    const [prow] = await s.q<{ session_key: string; relayer: string }>(
      sql`SELECT session_key, relayer FROM payments WHERE payment_id = ${r.paymentId}`,
    );
    // the vault is the escrow's caller (EscrowFunded.relayer); the relayer key sent the tx and paid the gas
    expect(prow).toMatchObject({ session_key: f.sessionA.address.toLowerCase(), relayer: pol.toLowerCase() });
    expect((await s.dc.publicClient.getTransaction({ hash: funded!.transactionHash })).from.toLowerCase()).toBe(
      s.relayerAddress.toLowerCase(),
    );
    const [irow] = await s.q<{ status: string; tx_hash: string }>(
      sql`SELECT status, tx_hash FROM payment_intents WHERE id = ${out.intentId!}`,
    );
    expect(irow!.tx_hash).toBe(funded!.transactionHash);

    // 7: the proxy verified and forwarded exactly once; the backend's brief came back
    expect(r.response.status).toBe(200);
    expect(r.body.answer).toContain('ERC-8004');
    expect(r.body.sources).toHaveLength(4);
    expect(backend.hits).toBe(1);
    expect(proxy.stats).toMatchObject({ served: 1, completions: 1 });

    // 8: completion on-chain with the evidence hash the proxy returned; validation request bound to it; the validator answers 90+
    out.evidenceHash = r.evidence!.hash;
    const [sub] = await events<{ evidenceHash: string; validationRequestHash: Hex32 }>(
      s,
      esc,
      agentPaymentEscrowAbi,
      'CompletionSubmitted',
      { paymentId: r.paymentId },
    );
    expect(sub!.args.evidenceHash).toBe(out.evidenceHash);
    const vrh = sub!.args.validationRequestHash;
    expect(vrh).not.toBe(`0x${'00'.repeat(32)}`);
    const vreg = requireContract(s.dc.cfg, 'validationRegistry');
    await waitFor(
      async () => {
        const st = await read<readonly [string, bigint, number]>(
          s,
          vreg,
          validationRegistryAbi,
          'getValidationStatus',
          [vrh],
        );
        return st[2] >= 90;
      },
      60_000,
      'validator response',
    ).catch(async (e: Error) => {
      // the report says which check failed (it is in the store under the response URI)
      const [v] = await s.q<{ response: number | null; response_uri: string | null }>(
        sql`SELECT response, response_uri FROM validation_records WHERE request_hash = ${vrh}`,
      );
      throw new Error(`${e.message}: ${JSON.stringify(v)}; loop errors: ${s.errors.slice(-3).join(' | ')}`);
    });
    await waitFor(
      async () =>
        ((
          await s.q<{ response: number | null }>(
            sql`SELECT response FROM validation_records WHERE request_hash = ${vrh}`,
          )
        )[0]?.response ?? 0) >= 90,
    );
    const [vr] = await s.q<{ response: number; validator: string }>(
      sql`SELECT response, validator FROM validation_records WHERE request_hash = ${vrh}`,
    );
    expect(vr).toMatchObject({ validator: s.validatorAccount.address.toLowerCase() });
    expect(vr!.response).toBeGreaterThanOrEqual(90);

    // 9: SDK hash check, session-signed ConsumerAction relayed → EscrowReleased(1), FeedbackEligible(2), walletB +0.5
    expect(r.evidence).toEqual({ hash: out.evidenceHash, matched: true });
    expect(r.settleError).toBeUndefined();
    expect(r.confirmed).toMatch(/^0x[0-9a-f]{64}$/);
    const [rel] = await events<{ reason: number; amount: bigint }>(s, esc, agentPaymentEscrowAbi, 'EscrowReleased', {
      paymentId: r.paymentId,
    });
    expect(rel!.args).toMatchObject({ reason: 1, amount: PRICE });
    expect(rel!.transactionHash).toBe(r.confirmed);
    expect(await events(s, pol, paymentPolicyAbi, 'ConsumerActionRelayed', { paymentId: r.paymentId })).toHaveLength(1);
    const [fe] = await events<{ evidenceLevel: number; client: string }>(
      s,
      esc,
      agentPaymentEscrowAbi,
      'FeedbackEligible',
      { requestId: r.requestId },
    );
    expect(fe!.args.evidenceLevel).toBe(2);
    expect(await tusd8(s, f.walletB.address)).toBe(out.walletB0 + PRICE);
    await waitFor(async () => (await agentSdk.requests.status(r.requestId)).status === 'released');
    expect(await agentSdk.requests.status(r.requestId)).toMatchObject({
      status: 'released',
      outcome: 'confirmed',
      feedbackEligible: true,
      viaPolicy: true,
    });
    const [req] = await s.q<{ status: string; evidence_level: number; evidence_hash: string }>(
      sql`SELECT status, evidence_level, evidence_hash FROM service_requests WHERE request_id = ${r.requestId}`,
    );
    expect(req).toMatchObject({ status: 'released', evidence_level: 2, evidence_hash: out.evidenceHash });
    expect((await agentSdk.payments.verify(r.paymentId)).match).toBe(true);
    // the session key never held gas or tUSD8; the vault spent exactly 0.5
    expect(await s.dc.publicClient.getBalance({ address: f.sessionA.address })).toBe(0n);
    expect(await consumerA.policy.remaining(f.sessionA.address)).toEqual({
      daily: toAtomic('2.5'),
      total: toAtomic('4.5'),
    });
  });

  it('10: A gives feedback 90 from its session key → indexed with counted = true', async () => {
    await fundAccount(s.dc, f.sessionA.address, { native: 5n * 10n ** 16n }); // --feedback-gas 0.05 tQDAY at session creation
    out.feedbackTx = (await agentSdk.reputation.give(out.requestId!, 90, 'Accurate with 4 sources', {
      from: f.sessionA,
    })) as unknown as Hex32;
    await waitFor(
      async () =>
        (await s.q(sql`SELECT 1 FROM reputation_feedback WHERE agent_id = ${agentB.toString()} AND counted`)).length ===
        1,
      60_000,
      'feedback counted',
    );
    const [fb] = await s.q<{ client: string; value: string; counted: boolean; request_id: string }>(
      sql`SELECT client, value::text, counted, request_id FROM reputation_feedback WHERE agent_id = ${agentB.toString()}`,
    );
    expect(fb).toMatchObject({
      client: f.sessionA.address.toLowerCase(),
      value: '90',
      counted: true,
      request_id: out.requestId,
    });
    expect(await agentSdk.reputation.summary(agentB)).toMatchObject({ counted: 1, meanValue: 90 });
  });

  it('11: the trust worker recomputes B (TE-13: 50 / 10); ScoreCommitted on-chain; /trust/B onchain.fresh = true', async () => {
    const tsr = requireContract(s.dc.cfg, 'trustScoreRegistry');
    await waitFor(
      async () => (await read<{ score: number }>(s, tsr, trustScoreRegistryAbi, 'getScore', [agentB])).score !== 43,
      120_000,
      'B recommitted',
    );
    const [ts] = await s.q<{ score: number; confidence: number }>(
      sql`SELECT score, confidence FROM trust_scores WHERE agent_id = ${agentB.toString()}`,
    );
    expect(ts!.score).toBeGreaterThanOrEqual(49);
    expect(ts!.score).toBeLessThanOrEqual(51);
    expect([ts!.score, ts!.confidence]).toEqual([50, 10]); // TE-13 pinned
    const committed = (
      await events<{ agentId: bigint; score: number; confidence: number }>(
        s,
        tsr,
        trustScoreRegistryAbi,
        'ScoreCommitted',
      )
    ).filter((e) => e.args.agentId === agentB);
    expect(committed.map((e) => e.args.score)).toEqual([43, 50]);
    expect(committed[1]!.args.confidence).toBe(10);
    await waitFor(
      async () =>
        (await api<{ onchain: { score: number; fresh: boolean } | null }>(s, `/trust/${agentB}`)).body.onchain
          ?.score === 50,
    );
    const t = await api<{ score: number; confidence: number; onchain: { score: number; fresh: boolean } }>(
      s,
      `/trust/${agentB}`,
    );
    expect(t.body).toMatchObject({ score: 50, confidence: 10, onchain: { score: 50, fresh: true } });
    expect(await read<boolean>(s, tsr, trustScoreRegistryAbi, 'isFresh', [agentB, 86_400])).toBe(true);
    // one job → one recompute: exactly two history points (cold start + after the job)
    expect(
      (
        await s.q<{ score: number }>(
          sql`SELECT score FROM trust_score_history WHERE agent_id = ${agentB.toString()} ORDER BY id`,
        )
      ).map((h) => h.score),
    ).toEqual([43, 50]);
  });

  it('12: /services?q=research rank position P1 < P0 and WS ranking.changed emitted', async () => {
    const { pos, list } = await position();
    expect(pos).toBe(P1);
    expect(P1).toBeLessThan(P0);
    expect(list.find((x) => x.serviceId === research)!.provider).toMatchObject({ score: 50, confidence: 10 });
    const ev = await ws.waitFor((x) => x.type === 'ranking.changed' && x.data.serviceId === research, 30_000);
    expect(ev.data).toMatchObject({ category: 'research', agentId: agentB.toString(), oldRank: P0, newRank: P1 });
  });

  it('13: dashboard (Playwright, live build): timeline shows every hash; trust history has 2 points; reputation shows 1 counted', async () => {
    const dash = await serveDashboard(s.apiUrl);
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch();
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 375, height: 812 },
      ]) {
        const page = await browser.newPage({ viewport });
        await page.goto(`${dash.url}/tx/${out.paymentId}`);
        const tl = page.getByRole('list', { name: 'Timeline' });
        await tl.locator('[data-step="outcome"][data-state="done"]').waitFor({ timeout: 20_000 });
        await expect.poll(() => tl.locator('[data-step="confirmed"]').getAttribute('data-state')).toBe('done');
        // each step's hash comes from its own query (payment, relayed consumer actions): wait for both
        await expect
          .poll(() => tl.locator(`[data-step="submitted"] [title="${out.fundTx}"]`).count(), { timeout: 20_000 })
          .toBe(1);
        await expect
          .poll(() => tl.locator(`[data-step="outcome"] [title="${out.confirmTx}"]`).count(), { timeout: 20_000 })
          .toBe(1);
        expect(await tl.locator('[data-step="outcome"]').textContent()).toContain('Released to the provider');

        await page.goto(`${dash.url}/agents/${agentB}/trust`);
        const chart = page.getByRole('img', { name: /Trust score history: \d+ points/ });
        await chart.waitFor({ timeout: 20_000 });
        await expect
          .poll(() => chart.getAttribute('aria-label'), { timeout: 20_000 })
          .toBe('Trust score history: 2 points, latest score 50, confidence 10');

        await page.goto(`${dash.url}/agents/${agentB}/reputation`);
        await page.getByTestId('feedback-item').first().waitFor({ timeout: 20_000 });
        await expect
          .poll(() => page.locator('[data-testid="feedback-item"][data-counted="true"]').count(), { timeout: 20_000 })
          .toBe(1);
        expect(await page.locator('[data-testid="feedback-item"]').count()).toBe(1);
        await page.close();
      }
    } finally {
      await browser?.close();
      await dash.close();
    }
  });

  it('no line printed by `chainpe start` contains key material', () => {
    const text = proxy.output.join('\n').toLowerCase();
    expect(text).not.toContain(f.ownerBKey.slice(2).toLowerCase());
  });
});
