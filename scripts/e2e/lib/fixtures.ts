/**
 * fixtures, built on a fresh stack. Keys are generated at runtime and stay in memory.
 *
 * Wallets: ownerA, sessionA (session key), ownerB, walletB (B's agentWallet), validator, arbiter, relayer, scorer, and the owners of
 * the market agents C–H. Token (MockFiatToken): ownerA 5, C–H 2 each. Service: B `research`, 0.5, ESCROW, completion 10 m,
 * review 2 m, validator = ChainPe. Policy: A's session `standard`, maxPerTx 1, daily 3, total 5, expiry 7 d.
 *
 * Market history (pinned, so B's ranking position is predictable): C–H register first and are seeded over ten chain days
 * (`evm_setNextBlockTimestamp`) by one-off client wallets (one client per job, so no reciprocal / circular / cluster signal):
 *   C: 4 escrow jobs, validated 95, feedback 95      D: 3 jobs, validated 95, feedback 90
 *   E: 2 jobs, feedback 90                           F: 1 job, feedback 80
 *   G: 1 job the provider never delivered (refundExpired)
 *   H: 2 jobs, both disputed and lost (the arbiter rules a full refund)
 * A and B register after the history, as brand-new agents (TE-13 needs B new). Agent ids follow registration order: C–H #1–#6,
 * A #7, B #8 (§1's "#1/#2" assumed A and B first; the plan now states the order, see the note there).
 */
import { createWalletClient, http, keccak256, toBytes, type Hex, type LocalAccount } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  escrowCall,
  fundAccount,
  fundEscrow,
  giveFeedback,
  newActor,
  send,
  submitCompletion,
  validationRequest,
  type Actor,
} from '@chainpe-aevum/devkit';
import {
  agentPaymentEscrowAbi,
  computeValidationRequestHash,
  requireContract,
  toAtomic,
  toViemChain,
  validationRegistryAbi,
  type Hex32,
} from '@chainpe-aevum/shared';
import type { ChainPe } from '@chainpe-aevum/sdk';
import { confirmedWatermark } from '@chainpe-aevum/trust-scoring';
import type { Stack } from './stack.ts';

export const ARBITER_ROLE = keccak256(toBytes('ARBITER_ROLE'));
export const PRICE = toAtomic('0.5');
export const MARKET = ['C', 'D', 'E', 'F', 'G', 'H'] as const;
export type MarketName = (typeof MARKET)[number];

export interface MarketAgent {
  name: MarketName;
  owner: Actor;
  agentId: bigint;
  serviceId: Hex32;
}

export interface Fixtures {
  /** ownerB's key, in memory only: handed to `chainpe start` through its env object (the CLI's CHAINPE_PRIVATE_KEY CI path) */
  ownerBKey: Hex;
  /** the arbiter's key, in memory only (`chainpe admin dispute resolve` reads it through the CLI's env object) */
  arbiterKey: Hex;
  ownerA: LocalAccount;
  sessionA: LocalAccount;
  ownerB: LocalAccount;
  walletB: LocalAccount;
  arbiter: Actor;
  market: Record<MarketName, MarketAgent>;
}

/** The research service metadata document (chainpe.service.v1), as `chainpe service publish` writes it. */
export const researchMeta = (name: string, price: bigint, modes: Array<'direct' | 'escrow'> = ['escrow']) => ({
  schema: 'chainpe.service.v1',
  name,
  category: 'research',
  title: 'Cited research brief',
  description: 'cited research brief with sources',
  pricing: { token: 'tUSD8', amountAtomic: price.toString() },
  paymentModes: modes,
});

/** Wallets and balances (§1). Market agents are only registered by `seedMarket`. */
export async function createWallets(s: Stack): Promise<Omit<Fixtures, 'market'>> {
  const ownerA = privateKeyToAccount(generatePrivateKey());
  const sessionA = privateKeyToAccount(generatePrivateKey());
  const ownerBKey = generatePrivateKey();
  const ownerB = privateKeyToAccount(ownerBKey);
  const walletB = privateKeyToAccount(generatePrivateKey());
  await fundAccount(s.dc, ownerA.address, { tusd8: toAtomic('5') });
  await fundAccount(s.dc, ownerB.address, {});
  await fundAccount(s.dc, walletB.address, { native: 0n });
  // the dispute desk key: ARBITER_ROLE granted by the admin (the dev chain deployer), never the admin itself
  const arbiterKey = generatePrivateKey();
  const arbiterAccount = privateKeyToAccount(arbiterKey);
  await fundAccount(s.dc, arbiterAccount.address, {});
  const arbiter: Actor = {
    account: arbiterAccount,
    address: arbiterAccount.address,
    wallet: createWalletClient({ account: arbiterAccount, chain: toViemChain(s.dc.cfg), transport: http(s.dc.rpcUrl) }),
  };
  const wallet = createWalletClient({ chain: toViemChain(s.dc.cfg), transport: http(s.dc.rpcUrl) });
  const hash = await wallet.writeContract({
    account: s.dc.deployer,
    address: requireContract(s.dc.cfg, 'agentPaymentEscrow'),
    abi: agentPaymentEscrowAbi,
    functionName: 'grantRole',
    args: [ARBITER_ROLE, arbiter.address],
  });
  await s.dc.publicClient.waitForTransactionReceipt({ hash });
  return { ownerBKey, arbiterKey, ownerA, sessionA, ownerB, walletB, arbiter };
}

type Outcome =
  | { kind: 'ok'; feedback: number; validated?: number }
  | { kind: 'expired'; feedback?: number }
  | { kind: 'lost-dispute'; feedback?: number };

export type History = Record<MarketName, Array<{ day: number; outcome: Outcome }>>;

/** The pinned market history (§1). Scores after the cold start are pinned in PINNED_MARKET. */
export const MARKET_HISTORY: History = {
  C: [1, 3, 5, 8].map((day) => ({ day, outcome: { kind: 'ok', feedback: 95, validated: 95 } as Outcome })),
  D: [2, 4, 7].map((day) => ({ day, outcome: { kind: 'ok', feedback: 90, validated: 95 } as Outcome })),
  E: [3, 6].map((day) => ({ day, outcome: { kind: 'ok', feedback: 90 } as Outcome })),
  F: [5, 8].map((day) => ({ day, outcome: { kind: 'ok', feedback: 85 } as Outcome })),
  G: [{ day: 6, outcome: { kind: 'expired' } }],
  H: [{ day: 8, outcome: { kind: 'expired' } }],
};

/** A low-trust market history for H (E2E-06 (c): a payee below the standard preset's minTrustScore 40). */
export const LOW_TRUST_H: History['H'] = [
  { day: 3, outcome: { kind: 'lost-dispute', feedback: 10 } },
  { day: 5, outcome: { kind: 'expired', feedback: 10 } },
  { day: 7, outcome: { kind: 'lost-dispute', feedback: 10 } },
  { day: 8, outcome: { kind: 'expired', feedback: 10 } },
  { day: 9, outcome: { kind: 'lost-dispute', feedback: 10 } },
];

/**
 * Registers C–H (2 tUSD8 each), publishes their `research` services and plays the pinned history over chain days 1–9, then moves
 * the chain to day 10. Runs before the background loops matter: every job is a handful of automined txs.
 */
export async function seedMarket(
  s: Stack,
  f: Omit<Fixtures, 'market'>,
  history: History = MARKET_HISTORY,
): Promise<{ market: Record<MarketName, MarketAgent>; lastEventBlock: bigint }> {
  // the seeded jobs carry their own (historical) validator answers: the live validator service must not answer them too. The trust
  // worker and the publisher wait as well: scoring mid-history would commit a score stamped with a past chain day, and the cold
  // start (settleAndScore) skips agents whose score did not change, so their commitment would look stale to the vault's trust gate
  // the keeper and relayer would race the scripted refunds / releases of the history
  await s.drain('validator', 'trust', 'publisher', 'keeper', 'relayer');
  await s.clock.sync();
  const t0 = s.clock.nowS();
  const market = {} as Record<MarketName, MarketAgent>;
  for (const name of MARKET) {
    const owner = await newActor(s.dc, toAtomic('2'));
    const cp = await s.sdk(owner.account);
    const agentId = await registerWithCard(cp, {
      name: `Market ${name}`,
      description: 'research agent with a seeded history',
      capabilities: ['research.summarize'],
      endpoint: `https://${name.toLowerCase()}.agents.example`,
    });
    const validated = history[name].some((h) => h.outcome.kind === 'ok' && h.outcome.validated);
    // the same metadata document as B's service: equal text relevance, so the ranking is decided by trust
    const { serviceId } = await cp.services.publish(
      {
        name: 'research',
        price: PRICE,
        category: 'research',
        modes: ['escrow'],
        endpoint: `https://${name.toLowerCase()}.agents.example/research`,
        completionWindowS: 600,
        reviewWindowS: 120,
        ...(validated ? { validator: s.validatorAccount.address, minValidationScore: 0 } : {}),
        metadata: researchMeta('research', PRICE),
      },
      agentId,
    );
    market[name] = { name, owner, agentId, serviceId };
  }
  const validatorActor: Actor = {
    account: s.validatorAccount,
    address: s.validatorAccount.address,
    wallet: createWalletClient({
      account: s.validatorAccount,
      chain: toViemChain(s.dc.cfg),
      transport: http(s.dc.rpcUrl),
    }),
  };
  const jobs = MARKET.flatMap((name) => history[name].map((h, i) => ({ name, ...h, i }))).sort(
    (a, b) => a.day - b.day || MARKET.indexOf(a.name) - MARKET.indexOf(b.name),
  );
  let slot = 0;
  for (const j of jobs) {
    const m = market[j.name];
    await s.clock.setTime(Math.max(t0 + j.day * 86_400 + 3600 * (slot++ % 12), s.clock.nowS() + 1));
    const client = await newActor(s.dc, PRICE);
    const funded = await fundEscrow(s.dc, client, client, {
      serviceId: m.serviceId,
      payeeAgentId: m.agentId,
      payTo: m.owner.address,
      amount: PRICE,
    });
    const pid = funded.paymentId;
    const requestId = funded.intent.requestId;
    if (j.outcome.kind === 'expired') {
      // past the escrow's own deadline (read on-chain: the clock estimate can trail the last block by a second)
      const e = (await s.dc.publicClient.readContract({
        address: requireContract(s.dc.cfg, 'agentPaymentEscrow'),
        abi: agentPaymentEscrowAbi,
        functionName: 'getEscrow',
        args: [pid],
      })) as unknown as { completionDeadline: bigint };
      await s.clock.setTime(Math.max(parseInt(e.completionDeadline.toString(), 10) + 1, s.clock.nowS() + 1));
      await escrowCall(s.dc, client, 'refundExpired', [pid]);
      if (j.outcome.feedback !== undefined)
        await giveFeedback(s.dc, client, m.agentId, BigInt(j.outcome.feedback), requestId);
      continue;
    }
    const evidenceHash = keccak256(toBytes(`evidence ${m.name} ${j.i}`));
    let vrh = `0x${'00'.repeat(32)}` as Hex32;
    if (j.outcome.kind === 'ok' && j.outcome.validated) {
      vrh = computeValidationRequestHash({ chainId: s.dc.chainId, paymentId: pid, evidenceHash });
      await validationRequest(s.dc, m.owner, s.validatorAccount.address, m.agentId, vrh);
    }
    await submitCompletion(s.dc, m.owner, pid, evidenceHash, `https://${m.name.toLowerCase()}.agents.example/ev`, vrh);
    if (j.outcome.kind === 'lost-dispute') {
      await escrowCall(s.dc, client, 'dispute', [pid, keccak256(toBytes('wrong output')), '']);
      await send(
        s.dc,
        f.arbiter,
        requireContract(s.dc.cfg, 'agentPaymentEscrow'),
        agentPaymentEscrowAbi,
        'resolveDispute',
        [pid, 10_000, keccak256(toBytes('ruling: full refund'))],
      );
      if (j.outcome.feedback !== undefined)
        await giveFeedback(s.dc, client, m.agentId, BigInt(j.outcome.feedback), requestId);
      continue;
    }
    if (j.outcome.validated) {
      // simulate first: a revert then fails with the registry's reason instead of a bare tx hash
      await s.dc.publicClient.simulateContract({
        account: s.validatorAccount,
        address: requireContract(s.dc.cfg, 'validationRegistry'),
        abi: validationRegistryAbi,
        functionName: 'validationResponse',
        args: [vrh, j.outcome.validated, '', `0x${'00'.repeat(32)}`, 'research'],
      });
      await send(
        s.dc,
        validatorActor,
        requireContract(s.dc.cfg, 'validationRegistry'),
        validationRegistryAbi,
        'validationResponse',
        [vrh, j.outcome.validated, '', `0x${'00'.repeat(32)}`, 'research'],
      );
    }
    await escrowCall(s.dc, client, 'confirmCompletion', [pid]);
    await giveFeedback(s.dc, client, m.agentId, BigInt(j.outcome.feedback), requestId);
  }
  const lastEventBlock = await s.dc.publicClient.getBlockNumber();
  await s.clock.setTime(t0 + 10 * 86_400);
  s.resume('validator', 'trust', 'publisher', 'keeper', 'relayer');
  return { market, lastEventBlock };
}

/** Waits until the indexer has confirmed every event up to block `lastEventBlock`, then scores every agent and commits (cold start). */
export async function settleAndScore(s: Stack, lastEventBlock: bigint) {
  await waitFor(
    async () => BigInt((await confirmedWatermark(s.t.db, s.dc.chainId)).block) >= lastEventBlock,
    60_000,
    'indexer confirmed watermark',
  );
  await s.scoreAll();
}

export async function waitFor(f: () => Promise<boolean>, ms = 60_000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    let ok: boolean;
    try {
      ok = await f();
    } catch {
      ok = false;
    }
    if (ok) return;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** `agents.register` with an API-stored registration file; the SDK then sets the final file that names the new agentId (valid card). */
export async function registerWithCard(
  cp: ChainPe,
  input: { name: string; description: string; endpoint: string; capabilities?: string[] },
): Promise<bigint> {
  return (await cp.agents.register(input)).agentId;
}

/** A and B (SDK, API registration files), walletB set as B's agentWallet (EIP-712), B's `research` service (§1). */
export async function registerAB(
  s: Stack,
  f: Omit<Fixtures, 'market'>,
  o: { endpoint: string; minValidationScore?: number; reviewWindowS?: number },
) {
  const providerB = await s.sdk(f.ownerB);
  const consumerA = await s.sdk(f.ownerA);
  const agentA = await registerWithCard(consumerA, {
    name: 'Consumer A',
    description: 'buys research',
    endpoint: 'https://a.example',
  });
  const agentB = await registerWithCard(providerB, {
    name: 'Atlas Research',
    description: 'Cited research briefs',
    capabilities: ['research.summarize'],
    endpoint: o.endpoint,
  });
  await providerB.agents.setWallet(agentB, f.walletB as never);
  const research = (
    await providerB.services.publish(
      {
        name: 'research',
        price: PRICE,
        category: 'research',
        modes: ['escrow'],
        endpoint: o.endpoint,
        completionWindowS: 600,
        reviewWindowS: o.reviewWindowS ?? 120,
        validator: s.validatorAccount.address,
        minValidationScore: o.minValidationScore ?? 90,
        metadata: researchMeta('research', PRICE),
      },
      agentB,
    )
  ).serviceId;
  await waitFor(async () => !!(await consumerA.services.get(research).catch(() => null)), 60_000, 'service indexed');
  return { providerB, consumerA, agentA, agentB, research };
}

/** ownerA deposits 5 into PaymentPolicy and opens sessionA with the standard preset (§1 Policy). */
export async function openSessionA(cp: ChainPe, f: Omit<Fixtures, 'market'>, agentA: bigint) {
  await cp.policy.deposit(toAtomic('5'));
  return cp.policy.createSession({
    sessionKey: f.sessionA.address,
    agentId: agentA,
    preset: 'standard',
    maxPerTx: toAtomic('1'),
    dailyCap: toAtomic('3'),
    totalCap: toAtomic('5'),
  });
}
