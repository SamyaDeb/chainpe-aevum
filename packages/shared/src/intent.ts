/**
 * Payment-intent hashing and EIP-3009 typed data.
 * Must equal ChainPePayment.hashIntent byte for byte: checked against the Foundry golden vectors (test/vectors.json).
 */
import { encodeAbiParameters, hashTypedData, keccak256, toHex, type TypedDataDomain } from 'viem';
import { paymentToken } from './networks/config.ts';
import type { NetworkConfig } from './networks/types.ts';
import type { Address, Hex32, PaymentIntent } from './types.ts';

/** keccak256 of the exact spec string (pinned in contracts/test/ChainPeTypes.t.sol). */
export const PAYMENT_INTENT_TYPEHASH: Hex32 = '0x5030b8610204b1f4eb457f89739d389fd6ec3be6256f634a49fc6394d642d4c5';

export const PAYMENT_INTENT_TYPES = {
  PaymentIntent: [
    { name: 'requestId', type: 'bytes32' },
    { name: 'payerAgentId', type: 'uint256' },
    { name: 'payeeAgentId', type: 'uint256' },
    { name: 'serviceId', type: 'bytes32' },
    { name: 'payer', type: 'address' },
    { name: 'payTo', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'mode', type: 'uint8' },
    { name: 'validAfter', type: 'uint64' },
    { name: 'validBefore', type: 'uint64' },
    { name: 'salt', type: 'bytes32' },
  ],
} as const;

export const RECEIVE_WITH_AUTHORIZATION_TYPES = {
  ReceiveWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

/** Where an intent is received: chain id + the contract that hashes it (ChainPePayment or AgentPaymentEscrow). */
export interface IntentTarget {
  chainId: number;
  verifyingContract: Address;
}

/** EIP-712 domain {name "ChainPe", version "1", chainId, verifyingContract}. */
export function intentDomain(target: IntentTarget): TypedDataDomain {
  return { name: 'ChainPe', version: '1', chainId: target.chainId, verifyingContract: target.verifyingContract };
}

/** intentHash = paymentId = EIP-3009 nonce. Equals `hashIntent(intent)` on `target.verifyingContract`. */
export function hashIntent(intent: PaymentIntent, target: IntentTarget): Hex32 {
  return hashTypedData({
    domain: intentDomain(target),
    types: PAYMENT_INTENT_TYPES,
    primaryType: 'PaymentIntent',
    message: intent,
  });
}

/**
 * requestId = keccak256(abi.encode("chainpe.request.v1", chainId, payerAgentId, payeeAgentId, serviceId, payer, clientNonce))
 */
export function computeRequestId(p: {
  chainId: number;
  payerAgentId: bigint;
  payeeAgentId: bigint;
  serviceId: Hex32;
  payer: Address;
  clientNonce: Hex32;
}): Hex32 {
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'string' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'bytes32' },
        { type: 'address' },
        { type: 'bytes32' },
      ],
      ['chainpe.request.v1', BigInt(p.chainId), p.payerAgentId, p.payeeAgentId, p.serviceId, p.payer, p.clientNonce],
    ),
  );
}

/**
 * The ERC-8004 ValidationRegistry requestHash for an escrow job with a required validator:
 * keccak256(abi.encode("chainpe.validation.v1", chainId, paymentId, evidenceHash)).
 * Equals AgentPaymentEscrow.validationRequestHashFor(paymentId, evidenceHash).
 */
export function computeValidationRequestHash(p: { chainId: number; paymentId: Hex32; evidenceHash: Hex32 }): Hex32 {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'string' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }],
      ['chainpe.validation.v1', BigInt(p.chainId), p.paymentId, p.evidenceHash],
    ),
  );
}

/** A random 32-byte value (salt, clientNonce) from the platform CSPRNG. */
export function randomBytes32(): Hex32 {
  return toHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

export interface TokenDomainInput {
  chainId: number;
  token: { address: Address; eip712: { name: string; version: string } };
}

/**
 * The tUSD8 ReceiveWithAuthorization the payer signs: from = payer, to = the receiving contract, value = amount,
 * the intent's time window, nonce = intentHash. Pass it to viem `signTypedData`.
 */
export function receiveAuthorizationTypedData(intent: PaymentIntent, target: IntentTarget, token: TokenDomainInput) {
  return {
    domain: {
      name: token.token.eip712.name,
      version: token.token.eip712.version,
      chainId: token.chainId,
      verifyingContract: token.token.address,
    },
    types: RECEIVE_WITH_AUTHORIZATION_TYPES,
    primaryType: 'ReceiveWithAuthorization' as const,
    message: {
      from: intent.payer,
      to: target.verifyingContract,
      value: intent.amount,
      validAfter: intent.validAfter,
      validBefore: intent.validBefore,
      nonce: hashIntent(intent, target),
    },
  };
}

/** Same, with the token domain and chain id taken from the network config (never hard-coded). */
export function receiveAuthorizationFromConfig(cfg: NetworkConfig, intent: PaymentIntent, receiver: Address) {
  return receiveAuthorizationTypedData(
    intent,
    { chainId: cfg.chainId, verifyingContract: receiver },
    { chainId: cfg.chainId, token: paymentToken(cfg) },
  );
}

/** The digest the token verifies (what `signTypedData` signs). */
export function receiveAuthorizationDigest(typed: ReturnType<typeof receiveAuthorizationTypedData>): Hex32 {
  return hashTypedData(typed);
}
