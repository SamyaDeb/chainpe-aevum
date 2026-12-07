/**
 * PaymentIntent building. Reuses packages/shared/intent.ts: requestId, hashIntent (= paymentId = EIP-3009
 * nonce) and the tUSD8 ReceiveWithAuthorization typed data. Pure: no DB, no HTTP.
 */
import {
  MODE,
  computeRequestId,
  hashIntent,
  receiveAuthorizationFromConfig,
  requireContract,
  type Address,
  type Hex32,
  type NetworkConfig,
  type PaymentIntent,
} from '@chainpe-aevum/shared';

/** Default authorization lifetime (contract max: ChainPeTypes.MAX_INTENT_LIFETIME = 7 days). */
export const DEFAULT_LIFETIME_S = 600n;
/** validAfter = now - skew (clock skew between client, API and chain). */
export const VALID_AFTER_SKEW_S = 60n;

export type IntentJson = Record<keyof PaymentIntent, string | number>;

/** bigint fields → decimal strings (numbers as decimal strings). */
export function intentToJson(i: PaymentIntent): IntentJson {
  return {
    requestId: i.requestId,
    payerAgentId: i.payerAgentId.toString(),
    payeeAgentId: i.payeeAgentId.toString(),
    serviceId: i.serviceId,
    payer: i.payer,
    payTo: i.payTo,
    amount: i.amount.toString(),
    mode: i.mode,
    validAfter: i.validAfter.toString(),
    validBefore: i.validBefore.toString(),
    salt: i.salt,
  };
}

export function intentFromJson(j: Record<string, unknown>): PaymentIntent {
  const big = (k: string) => {
    const v = String(j[k]);
    if (!/^\d{1,78}$/.test(v)) throw new Error(`intent.${k} must be a decimal string`);
    return BigInt(v);
  };
  const mode = String(j.mode) === '1' ? MODE.ESCROW : MODE.DIRECT;
  return {
    requestId: String(j.requestId) as Hex32,
    payerAgentId: big('payerAgentId'),
    payeeAgentId: big('payeeAgentId'),
    serviceId: String(j.serviceId) as Hex32,
    payer: String(j.payer) as Address,
    payTo: String(j.payTo) as Address,
    amount: big('amount'),
    mode,
    validAfter: big('validAfter'),
    validBefore: big('validBefore'),
    salt: String(j.salt) as Hex32,
  };
}

export function targetFor(cfg: NetworkConfig, mode: 'direct' | 'escrow'): Address {
  return requireContract(cfg, mode === 'direct' ? 'chainPePayment' : 'agentPaymentEscrow');
}

export interface BuildIntentInput {
  cfg: NetworkConfig;
  serviceId: Hex32;
  payeeAgentId: bigint;
  payerAgentId: bigint;
  payer: Address;
  payTo: Address;
  amount: bigint;
  mode: 'direct' | 'escrow';
  clientNonce: Hex32;
  salt: Hex32;
  nowS: bigint;
  lifetimeS?: bigint;
}

export function buildIntent(b: BuildIntentInput) {
  const requestId = computeRequestId({
    chainId: b.cfg.chainId,
    payerAgentId: b.payerAgentId,
    payeeAgentId: b.payeeAgentId,
    serviceId: b.serviceId,
    payer: b.payer,
    clientNonce: b.clientNonce,
  });
  const intent: PaymentIntent = {
    requestId,
    payerAgentId: b.payerAgentId,
    payeeAgentId: b.payeeAgentId,
    serviceId: b.serviceId,
    payer: b.payer,
    payTo: b.payTo,
    amount: b.amount,
    mode: b.mode === 'direct' ? MODE.DIRECT : MODE.ESCROW,
    validAfter: b.nowS - VALID_AFTER_SKEW_S,
    validBefore: b.nowS + (b.lifetimeS ?? DEFAULT_LIFETIME_S),
    salt: b.salt,
  };
  const target = targetFor(b.cfg, b.mode);
  const paymentId = hashIntent(intent, { chainId: b.cfg.chainId, verifyingContract: target });
  const typed = receiveAuthorizationFromConfig(b.cfg, intent, target);
  return { intent, target, paymentId, typedData: typedDataJson(typed) };
}

/** EIP-712 typed data as JSON (bigints as decimal strings) + the EIP712Domain type, ready for eth_signTypedData_v4. */
export function typedDataJson(t: {
  domain: Record<string, unknown> | object;
  types: Record<string, readonly { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown> | object;
}) {
  return {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
      ...t.types,
    },
    primaryType: t.primaryType,
    domain: t.domain,
    message: Object.fromEntries(
      Object.entries(t.message).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]),
    ),
  };
}
