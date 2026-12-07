/**
 * The common start of most scenarios: an isolated stack, the §1 wallets, optionally the seeded market C–H, A and B registered
 * (walletB as B's agentWallet), B's `research` service behind `chainpe start` in front of the backend stub, and optionally A's
 * standard session. Plus the on-chain invariants every scenario re-checks at its end (I-1, I-2, I-3, I-7).
 */
import { expect } from 'vitest';
import type { Address } from 'viem';
import { freePort } from '@chainpe-aevum/devkit';
import type { ChainPe } from '@chainpe-aevum/sdk';
import {
  agentPaymentEscrowAbi,
  chainPePaymentAbi,
  paymentPolicyAbi,
  requireContract,
  trustScoreRegistryAbi,
  type Hex32,
} from '@chainpe-aevum/shared';
import { startBackend, type Backend } from './backend.ts';
import {
  createWallets,
  openSessionA,
  registerAB,
  seedMarket,
  settleAndScore,
  waitFor,
  type Fixtures,
  type History,
  type MarketAgent,
  type MarketName,
} from './fixtures.ts';
import { events, read, startProviderProxy, tusd8, type ProviderProxy } from './io.ts';
import { startStack, type Stack, type StackOptions } from './stack.ts';

export interface Scenario {
  s: Stack;
  f: Omit<Fixtures, 'market'>;
  market?: Record<MarketName, MarketAgent>;
  backend: Backend;
  proxy?: ProviderProxy;
  endpoint: string;
  providerB: ChainPe;
  consumerA: ChainPe;
  agentA: bigint;
  agentB: bigint;
  research: Hex32;
  stop(): Promise<void>;
}

export async function setup(
  o: StackOptions & {
    market?: boolean | History;
    proxy?: boolean;
    session?: boolean;
    minValidationScore?: number;
    reviewWindowS?: number;
  } = {},
): Promise<Scenario> {
  const s = await startStack(o);
  try {
    const f = await createWallets(s);
    let market: Record<MarketName, MarketAgent> | undefined;
    if (o.market) {
      const seeded = await seedMarket(s, f, o.market === true ? undefined : o.market);
      market = seeded.market;
      await settleAndScore(s, seeded.lastEventBlock);
    }
    const backend = await startBackend();
    const port = await freePort();
    const endpoint = `http://127.0.0.1:${port}/research`;
    const ab = await registerAB(s, f, {
      endpoint,
      ...(o.minValidationScore !== undefined ? { minValidationScore: o.minValidationScore } : {}),
      ...(o.reviewWindowS !== undefined ? { reviewWindowS: o.reviewWindowS } : {}),
    });
    const proxy =
      o.proxy === false
        ? undefined
        : await startProviderProxy(s, {
            key: f.ownerBKey,
            apiKey: await s.apiKeyFor(f.ownerB),
            serviceId: ab.research,
            target: backend.url,
            port,
          });
    if (o.session !== false) await openSessionA(ab.consumerA, f, ab.agentA);
    // B's first score committed on-chain: the standard preset's trust gate reads it (TrustScoreMissing otherwise)
    const tsr = requireContract(s.dc.cfg, 'trustScoreRegistry');
    await waitFor(
      async () =>
        (await read<{ computedAt: bigint }>(s, tsr, trustScoreRegistryAbi, 'getScore', [ab.agentB])).computedAt > 0n,
      90_000,
      "B's first score committed",
    );
    return {
      s,
      f,
      ...(market ? { market } : {}),
      backend,
      ...(proxy ? { proxy } : {}),
      endpoint,
      ...ab,
      async stop() {
        await proxy?.close();
        await backend.close();
        await s.stop();
      },
    };
  } catch (e) {
    await s.stop();
    throw e;
  }
}

/**
 * I-1 ChainPePayment holds nothing; I-2 the escrow holds exactly the open escrows; I-3 the vault holds Σ owner balances + refunds
 * that arrived but are not claimed yet; I-7 every resolved dispute splits exactly its amount.
 */
export async function checkInvariants(s: Stack, owners: Address[]) {
  const pay = requireContract(s.dc.cfg, 'chainPePayment');
  const esc = requireContract(s.dc.cfg, 'agentPaymentEscrow');
  const pol = requireContract(s.dc.cfg, 'paymentPolicy');
  expect(await tusd8(s, pay), 'I-1').toBe(0n);
  const funded = await events<{ amount: bigint }>(s, esc, agentPaymentEscrowAbi, 'EscrowFunded');
  let open = 0n;
  for (const e of funded) {
    const pid = (e.args as unknown as { paymentId: Hex32 }).paymentId;
    const st = (await read<{ status: number; amount: bigint }>(s, esc, agentPaymentEscrowAbi, 'getEscrow', [pid]))
      .status;
    if (st === 1 || st === 2 || st === 5) open += e.args.amount; // FUNDED, SUBMITTED, DISPUTED
  }
  expect(await tusd8(s, esc), 'I-2').toBe(open);
  let held = 0n;
  for (const o of owners) held += await read<bigint>(s, pol, paymentPolicyAbi, 'balanceOf', [o]);
  for (const sp of await events<{ paymentId: Hex32; target: Address }>(s, pol, paymentPolicyAbi, 'PolicySpend')) {
    const target = sp.args.target;
    const abi = target.toLowerCase() === esc.toLowerCase() ? agentPaymentEscrowAbi : chainPePaymentAbi;
    const refunded = await read<bigint>(s, target, abi, 'payerRefunded', [sp.args.paymentId]);
    const spend = await read<readonly unknown[]>(s, pol, paymentPolicyAbi, 'spends', [sp.args.paymentId]);
    held += refunded - (spend[4] as bigint); // spends(paymentId).refundCredited
  }
  expect(await tusd8(s, pol), 'I-3').toBe(held);
  for (const d of await events<{ toPayer: bigint; toPayTo: bigint; paymentId: Hex32 }>(
    s,
    esc,
    agentPaymentEscrowAbi,
    'DisputeResolved',
  )) {
    const e = await read<{ amount: bigint }>(s, esc, agentPaymentEscrowAbi, 'getEscrow', [d.args.paymentId]);
    expect(d.args.toPayer + d.args.toPayTo, 'I-7').toBe(e.amount);
  }
}
