/**
 * PaymentPolicy helpers for integration tests on the dev chain (M5): owner deposits, sessions, vault payments signed by an in-memory
 * session key, consumer actions. Keys are generated at runtime by the tests and never stored.
 */
import type { LocalAccount } from 'viem';
import {
  MODE,
  computeRequestId,
  consumerActionTypedData,
  fiatTokenAbi,
  hashIntent,
  ownerApprovalTypedData,
  paymentPolicyAbi,
  presetConfig,
  randomBytes32,
  requireContract,
  spendTypedData,
  type Address,
  type ConsumerActionValue,
  type Hex32,
  type PaymentIntent,
  type PolicyPreset,
  type SessionConfig,
} from '@chainpe-aevum/shared';
import { send, type Actor } from './actors.ts';
import type { DevChain } from './chain.ts';

export const policyAddress = (dc: DevChain) => requireContract(dc.cfg, 'paymentPolicy');
const vault = (dc: DevChain) => ({ chainId: dc.chainId, paymentPolicy: policyAddress(dc) });

export const policyCall = (dc: DevChain, who: Actor, fn: string, args: unknown[]) =>
  send(dc, who, policyAddress(dc), paymentPolicyAbi, fn, args);

/** approve + deposit from the owner (atomic units). */
export async function depositToPolicy(dc: DevChain, owner: Actor, amount: bigint) {
  await send(dc, owner, dc.cfg.paymentTokens[0]!.address, fiatTokenAbi, 'approve', [policyAddress(dc), amount]);
  return policyCall(dc, owner, 'deposit', [amount]);
}

/** A session config: `preset` (default custom = no trust gate), 7-day expiry from the chain clock, overrides last. */
export async function sessionConfig(
  dc: DevChain,
  agentId: bigint,
  o: Partial<SessionConfig> & { preset?: PolicyPreset } = {},
): Promise<SessionConfig> {
  const now = (await dc.publicClient.getBlock()).timestamp;
  const { preset, ...over } = o;
  return {
    ...presetConfig(preset ?? 'custom', {
      agentId,
      maxPerTx: 1_000_000n,
      dailyCap: 3_000_000n,
      totalCap: 5_000_000n,
      expiry: now + 7n * 86_400n,
    }),
    ...over,
  };
}

export async function createSession(dc: DevChain, owner: Actor, sessionKey: Address, cfg: SessionConfig) {
  return policyCall(dc, owner, 'createSession', [sessionKey, cfg]);
}

export interface PolicyIntentInput {
  serviceId: Hex32;
  payeeAgentId: bigint;
  payerAgentId: bigint;
  payTo: Address;
  amount: bigint;
  mode: 'direct' | 'escrow';
  lifetimeS?: number;
}

/** An intent paid by the vault (payer = PaymentPolicy), its target and paymentId (= intent hash on the target). */
export async function policyIntent(dc: DevChain, i: PolicyIntentInput) {
  const now = (await dc.publicClient.getBlock()).timestamp;
  const payer = policyAddress(dc);
  const intent: PaymentIntent = {
    requestId: computeRequestId({
      chainId: dc.chainId,
      payerAgentId: i.payerAgentId,
      payeeAgentId: i.payeeAgentId,
      serviceId: i.serviceId,
      payer,
      clientNonce: randomBytes32(),
    }),
    payerAgentId: i.payerAgentId,
    payeeAgentId: i.payeeAgentId,
    serviceId: i.serviceId,
    payer,
    payTo: i.payTo,
    amount: i.amount,
    mode: i.mode === 'direct' ? MODE.DIRECT : MODE.ESCROW,
    validAfter: now - 60n,
    validBefore: now + BigInt(i.lifetimeS ?? 600),
    salt: randomBytes32(),
  };
  const target = requireContract(dc.cfg, i.mode === 'direct' ? 'chainPePayment' : 'agentPaymentEscrow');
  return { intent, target, paymentId: hashIntent(intent, { chainId: dc.chainId, verifyingContract: target }) };
}

/** The session key's Spend signature (and the owner's approval when `owner` is given). */
export async function signPolicyPay(
  dc: DevChain,
  session: LocalAccount,
  p: { intent: PaymentIntent; target: Address; paymentId: Hex32 },
  owner?: LocalAccount,
  deadline?: bigint,
) {
  const dl = deadline ?? (await dc.publicClient.getBlock()).timestamp + 300n;
  const msg = { sessionKey: session.address, intentHash: p.paymentId, target: p.target, deadline: dl };
  const sessionSig = await session.signTypedData(spendTypedData(vault(dc), msg));
  const ownerSig = owner
    ? await owner.signTypedData(
        ownerApprovalTypedData(vault(dc), {
          owner: owner.address,
          sessionKey: session.address,
          intentHash: p.paymentId,
          deadline: dl,
        }),
      )
    : '0x';
  return { deadline: dl, sessionSig, ownerSig };
}

/** pay(...) submitted by `relayer` (any account): the vault pays the target. */
export async function payViaPolicy(
  dc: DevChain,
  relayer: Actor,
  session: LocalAccount,
  i: PolicyIntentInput,
  owner?: LocalAccount,
) {
  const p = await policyIntent(dc, i);
  const s = await signPolicyPay(dc, session, p, owner);
  const receipt = await policyCall(dc, relayer, 'pay', [
    p.intent,
    session.address,
    s.deadline,
    s.sessionSig,
    s.ownerSig,
  ]);
  return { ...p, ...s, receipt };
}

/** The session key's ConsumerAction signature. */
export async function signConsumerAction(
  dc: DevChain,
  session: LocalAccount,
  paymentId: Hex32,
  action: ConsumerActionValue,
  dataHash: Hex32,
  deadline?: bigint,
) {
  const dl = deadline ?? (await dc.publicClient.getBlock()).timestamp + 300n;
  const signature = await session.signTypedData(
    consumerActionTypedData(vault(dc), { sessionKey: session.address, paymentId, action, dataHash, deadline: dl }),
  );
  return { deadline: dl, signature };
}
