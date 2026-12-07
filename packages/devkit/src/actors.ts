/**
 * On-chain actors for integration tests on the dev chain: throwaway keys generated at runtime (never stored), funded with
 * anvil-only RPCs, driving the real contracts through viem with the ABIs from packages/shared.
 */
import {
  createWalletClient,
  decodeEventLog,
  http,
  keccak256,
  toBytes,
  type Abi,
  type Hex,
  type LocalAccount,
  type TransactionReceipt,
  type WalletClient,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  MODE,
  agentPaymentEscrowAbi,
  chainPePaymentAbi,
  computeRequestId,
  hashIntent,
  identityRegistryAbi,
  randomBytes32,
  receiveAuthorizationFromConfig,
  reputationRegistryAbi,
  requireContract,
  serviceRegistryAbi,
  toViemChain,
  transferAuthorizationTypedData,
  validationRegistryAbi,
  x402Requirements,
  type Address,
  type Hex32,
  type PaymentIntent,
  type X402Authorization,
  type X402Requirements,
  type X402Service,
} from '@chainpe-aevum/shared';
import { fundAccount, type DevChain } from './chain.ts';

export interface Actor {
  account: LocalAccount;
  address: Address;
  wallet: WalletClient;
}

/** A new random key, funded with 10 native and `tusd8` atomic MockFiatToken. The key lives only in memory. */
export async function newActor(dc: DevChain, tusd8 = 0n): Promise<Actor> {
  const account = privateKeyToAccount(generatePrivateKey());
  await fundAccount(dc, account.address, { tusd8 });
  const wallet = createWalletClient({ account, chain: toViemChain(dc.cfg), transport: http(dc.rpcUrl) });
  return { account, address: account.address, wallet };
}

export async function send(
  dc: DevChain,
  actor: Actor,
  address: Address,
  abi: Abi,
  functionName: string,
  args: unknown[],
): Promise<TransactionReceipt> {
  const hash = await actor.wallet.writeContract({
    account: actor.account,
    chain: toViemChain(dc.cfg),
    address,
    abi,
    functionName,
    args,
  } as Parameters<WalletClient['writeContract']>[0]);
  const rc = await dc.publicClient.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error(`${functionName} reverted: ${hash}`);
  return rc;
}

export function eventArgs<T = Record<string, unknown>>(rc: TransactionReceipt, abi: Abi, name: string): T {
  for (const l of rc.logs) {
    try {
      const e = decodeEventLog({ abi, data: l.data, topics: l.topics });
      if (e.eventName === name) return e.args as T;
    } catch {
      // other contract
    }
  }
  throw new Error(`no ${name} in ${rc.transactionHash}`);
}

export async function registerAgent(
  dc: DevChain,
  owner: Actor,
  uri = 'https://agent.example/registration.json',
): Promise<bigint> {
  const id = requireContract(dc.cfg, 'identityRegistry');
  const rc = await send(dc, owner, id, identityRegistryAbi, 'register', [uri, []]);
  return eventArgs<{ agentId: bigint }>(rc, identityRegistryAbi, 'Registered').agentId;
}

export interface ServiceOptions {
  name?: string;
  price?: bigint;
  modes?: 1 | 2 | 3;
  category?: string;
  completionWindow?: number;
  reviewWindow?: number;
  endpoint?: string;
  metadataURI?: string;
  metadataHash?: Hex32;
  requiredValidator?: Address;
  minValidationScore?: number;
}

export function serviceInput(o: ServiceOptions = {}) {
  return {
    name: o.name ?? 'research',
    price: o.price ?? 500_000n,
    category: keccak256(toBytes(o.category ?? 'research')),
    modes: o.modes ?? 3,
    requiredValidator: o.requiredValidator ?? '0x0000000000000000000000000000000000000000',
    minValidationScore: o.minValidationScore ?? 0,
    completionWindow: o.completionWindow ?? 600,
    reviewWindow: o.reviewWindow ?? 120,
    endpoint: o.endpoint ?? 'http://127.0.0.1:9/research',
    metadataURI: o.metadataURI ?? '',
    metadataHash: o.metadataHash ?? (`0x${'00'.repeat(32)}` as Hex32),
  };
}

export async function publishService(
  dc: DevChain,
  provider: Actor,
  agentId: bigint,
  o: ServiceOptions = {},
): Promise<Hex32> {
  const sr = requireContract(dc.cfg, 'serviceRegistry');
  const rc = await send(dc, provider, sr, serviceRegistryAbi, 'publishService', [agentId, serviceInput(o)]);
  return eventArgs<{ serviceId: Hex32 }>(rc, serviceRegistryAbi, 'ServicePublished').serviceId;
}

export interface IntentInput {
  serviceId: Hex32;
  payeeAgentId: bigint;
  payerAgentId?: bigint;
  payTo: Address;
  amount: bigint;
  mode: 'direct' | 'escrow';
  lifetimeS?: number;
  /** use this requestId instead of deriving one (griefing tests: an attacker copies someone else's requestId) */
  requestId?: Hex32;
}

/** Builds an intent + the payer's EIP-3009 signature for the receiving contract (ChainPePayment or AgentPaymentEscrow). */
export async function signedIntent(dc: DevChain, payer: Actor, i: IntentInput) {
  const now = (await dc.publicClient.getBlock()).timestamp;
  const payerAgentId = i.payerAgentId ?? 0n;
  const intent: PaymentIntent = {
    requestId:
      i.requestId ??
      computeRequestId({
        chainId: dc.chainId,
        payerAgentId,
        payeeAgentId: i.payeeAgentId,
        serviceId: i.serviceId,
        payer: payer.address,
        clientNonce: randomBytes32(),
      }),
    payerAgentId,
    payeeAgentId: i.payeeAgentId,
    serviceId: i.serviceId,
    payer: payer.address,
    payTo: i.payTo,
    amount: i.amount,
    mode: i.mode === 'direct' ? MODE.DIRECT : MODE.ESCROW,
    validAfter: now - 60n,
    validBefore: now + BigInt(i.lifetimeS ?? 600),
    salt: randomBytes32(),
  };
  const target = requireContract(dc.cfg, i.mode === 'direct' ? 'chainPePayment' : 'agentPaymentEscrow');
  const typed = receiveAuthorizationFromConfig(dc.cfg, intent, target);
  const signature = await payer.account.signTypedData(typed);
  return {
    intent,
    signature,
    target,
    paymentId: hashIntent(intent, { chainId: dc.chainId, verifyingContract: target }),
  };
}

/** settleWithAuthorization (direct) sent by `relayer`. */
export async function payDirect(dc: DevChain, relayer: Actor, payer: Actor, i: Omit<IntentInput, 'mode'>) {
  const s = await signedIntent(dc, payer, { ...i, mode: 'direct' });
  const rc = await send(dc, relayer, s.target, chainPePaymentAbi, 'settleWithAuthorization', [s.intent, s.signature]);
  return { ...s, receipt: rc };
}

/** fundWithAuthorization (escrow) sent by `relayer`. */
export async function fundEscrow(dc: DevChain, relayer: Actor, payer: Actor, i: Omit<IntentInput, 'mode'>) {
  const s = await signedIntent(dc, payer, { ...i, mode: 'escrow' });
  const rc = await send(dc, relayer, s.target, agentPaymentEscrowAbi, 'fundWithAuthorization', [s.intent, s.signature]);
  return { ...s, receipt: rc };
}

export async function submitCompletion(
  dc: DevChain,
  provider: Actor,
  paymentId: Hex32,
  evidenceHash: Hex32 = keccak256(toBytes('evidence')),
  evidenceURI = 'https://provider.example/evidence.json',
  validationRequestHash: Hex32 = `0x${'00'.repeat(32)}` as Hex32,
) {
  return send(dc, provider, requireContract(dc.cfg, 'agentPaymentEscrow'), agentPaymentEscrowAbi, 'submitCompletion', [
    paymentId,
    evidenceHash,
    evidenceURI,
    validationRequestHash,
  ]);
}

export const escrowCall = (dc: DevChain, who: Actor, fn: string, args: unknown[]) =>
  send(dc, who, requireContract(dc.cfg, 'agentPaymentEscrow'), agentPaymentEscrowAbi, fn, args);

export const paymentCall = (dc: DevChain, who: Actor, fn: string, args: unknown[]) =>
  send(dc, who, requireContract(dc.cfg, 'chainPePayment'), chainPePaymentAbi, fn, args);

export async function giveFeedback(
  dc: DevChain,
  client: Actor,
  agentId: bigint,
  value: bigint,
  requestId: Hex32 | null,
  o: { uri?: string; hash?: Hex32; tag2?: string } = {},
) {
  return send(dc, client, requireContract(dc.cfg, 'reputationRegistry'), reputationRegistryAbi, 'giveFeedback', [
    agentId,
    value,
    0,
    'research',
    o.tag2 ?? (requestId ? `cp:${requestId}` : ''),
    '',
    o.uri ?? '',
    o.hash ?? `0x${'00'.repeat(32)}`,
  ]);
}

export async function validationRequest(
  dc: DevChain,
  owner: Actor,
  validator: Address,
  agentId: bigint,
  requestHash: Hex32,
) {
  return send(dc, owner, requireContract(dc.cfg, 'validationRegistry'), validationRegistryAbi, 'validationRequest', [
    validator,
    agentId,
    'https://provider.example/validation.json',
    requestHash,
  ]);
}

export interface X402Input {
  serviceId: Hex32;
  /** default: the service's on-chain price and payTo */
  value?: bigint;
  to?: Address;
  validAfter?: bigint;
  validBefore?: bigint;
  nonce?: Hex32;
  /** overrides on the requirements (both `accepted` and the facilitator's `paymentRequirements`) */
  requirements?: Partial<X402Requirements>;
}

/** A standard x402 v2 `exact` payment for a service: the facilitator request body, signed by `payer` as a generic client would. */
export async function x402Payment(dc: DevChain, payer: Actor, i: X402Input) {
  const svc = (await dc.publicClient.readContract({
    address: requireContract(dc.cfg, 'serviceRegistry'),
    abi: serviceRegistryAbi,
    functionName: 'getService',
    args: [i.serviceId],
  })) as X402Service;
  const now = (await dc.publicClient.getBlock()).timestamp;
  const req = { ...x402Requirements(dc.cfg, i.serviceId, svc), ...i.requirements };
  const authorization: X402Authorization = {
    from: payer.address,
    to: i.to ?? svc.payTo,
    value: i.value ?? svc.price,
    validAfter: i.validAfter ?? now - 600n,
    validBefore: i.validBefore ?? now + 300n,
    nonce: i.nonce ?? randomBytes32(),
  };
  const signature = await payer.account.signTypedData(transferAuthorizationTypedData(dc.cfg, authorization));
  const body = {
    x402Version: 2,
    paymentPayload: {
      x402Version: 2,
      resource: { url: 'https://provider.example/x' },
      accepted: req,
      payload: {
        signature,
        authorization: {
          ...authorization,
          value: authorization.value.toString(),
          validAfter: authorization.validAfter.toString(),
          validBefore: authorization.validBefore.toString(),
        },
      },
    },
    paymentRequirements: req,
  };
  return { body, authorization, signature };
}

export type { Hex };
