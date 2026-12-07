/**
 * PaymentPolicy EIP-712 typed data.
 * Must equal PaymentPolicy.hashSpend / hashOwnerApproval / hashConsumerAction byte for byte: checked against the Foundry golden
 * vectors (test/policy-vectors.json, written by contracts/script/PolicyVectors.s.sol).
 *
 * The session key signs `Spend` over the intent hash of the **target** contract (ChainPePayment for DIRECT, AgentPaymentEscrow for
 * ESCROW, `hashIntent` from ./intent.ts with that target as verifyingContract), and `ConsumerAction` for confirm/dispute.
 * The owner signs `OwnerApproval` when `previewPay` reports `OwnerApprovalRequired`.
 */
import { encodeAbiParameters, hashTypedData, keccak256, pad, toBytes, toHex, type TypedDataDomain } from 'viem';
import type { Address, Hex32 } from './types.ts';

export const POLICY_DOMAIN_NAME = 'ChainPePaymentPolicy';
export const POLICY_DOMAIN_VERSION = '1';

/** keccak256 of the exact spec strings (pinned in contracts/test/PaymentPolicy.t.sol and test/policy-vectors.json). */
export const SPEND_TYPEHASH: Hex32 = keccak256(
  toBytes('Spend(address sessionKey,bytes32 intentHash,address target,uint256 deadline)'),
);
export const OWNER_APPROVAL_TYPEHASH: Hex32 = keccak256(
  toBytes('OwnerApproval(address owner,address sessionKey,bytes32 intentHash,uint256 deadline)'),
);
export const CONSUMER_ACTION_TYPEHASH: Hex32 = keccak256(
  toBytes('ConsumerAction(address sessionKey,bytes32 paymentId,uint8 action,bytes32 dataHash,uint256 deadline)'),
);

export const SPEND_TYPES = {
  Spend: [
    { name: 'sessionKey', type: 'address' },
    { name: 'intentHash', type: 'bytes32' },
    { name: 'target', type: 'address' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

export const OWNER_APPROVAL_TYPES = {
  OwnerApproval: [
    { name: 'owner', type: 'address' },
    { name: 'sessionKey', type: 'address' },
    { name: 'intentHash', type: 'bytes32' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

export const CONSUMER_ACTION_TYPES = {
  ConsumerAction: [
    { name: 'sessionKey', type: 'address' },
    { name: 'paymentId', type: 'bytes32' },
    { name: 'action', type: 'uint8' },
    { name: 'dataHash', type: 'bytes32' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

/** ConsumerAction.action values (PaymentPolicy.ACTION_*). */
export const ConsumerActionKind = { CONFIRM_ESCROW: 1, DISPUTE_ESCROW: 2, CONFIRM_DIRECT: 3 } as const;
export type ConsumerActionValue = (typeof ConsumerActionKind)[keyof typeof ConsumerActionKind];

/** ChainPePayment.Outcome values accepted by confirmDirect. */
export const DirectOutcome = { SATISFIED: 1, UNSATISFIED: 2 } as const;
export type DirectOutcomeValue = (typeof DirectOutcome)[keyof typeof DirectOutcome];

/** Where the vault lives: chain id + the PaymentPolicy address (from the deployment file, never hard-coded). */
export interface PolicyTarget {
  chainId: number;
  paymentPolicy: Address;
}

/** EIP-712 domain {name "ChainPePaymentPolicy", version "1", chainId, verifyingContract = PaymentPolicy}. */
export function policyDomain(p: PolicyTarget): TypedDataDomain {
  return {
    name: POLICY_DOMAIN_NAME,
    version: POLICY_DOMAIN_VERSION,
    chainId: p.chainId,
    verifyingContract: p.paymentPolicy,
  };
}

export interface SpendMessage {
  sessionKey: Address;
  /** hashIntent(intent) on `target` (not on the vault) */
  intentHash: Hex32;
  /** ChainPePayment (DIRECT) or AgentPaymentEscrow (ESCROW) */
  target: Address;
  deadline: bigint;
}

export interface OwnerApprovalMessage {
  owner: Address;
  sessionKey: Address;
  intentHash: Hex32;
  deadline: bigint;
}

export interface ConsumerActionMessage {
  sessionKey: Address;
  paymentId: Hex32;
  action: ConsumerActionValue;
  dataHash: Hex32;
  deadline: bigint;
}

/** Typed data for viem `signTypedData` by the session key. */
export function spendTypedData(p: PolicyTarget, message: SpendMessage) {
  return { domain: policyDomain(p), types: SPEND_TYPES, primaryType: 'Spend' as const, message };
}

/** Typed data for viem `signTypedData` by the owner (EOA, or an ERC-1271 wallet that signs this digest). */
export function ownerApprovalTypedData(p: PolicyTarget, message: OwnerApprovalMessage) {
  return { domain: policyDomain(p), types: OWNER_APPROVAL_TYPES, primaryType: 'OwnerApproval' as const, message };
}

/** Typed data for viem `signTypedData` by the session key that paid. */
export function consumerActionTypedData(p: PolicyTarget, message: ConsumerActionMessage) {
  return { domain: policyDomain(p), types: CONSUMER_ACTION_TYPES, primaryType: 'ConsumerAction' as const, message };
}

/** = PaymentPolicy.hashSpend */
export function hashSpend(p: PolicyTarget, m: SpendMessage): Hex32 {
  return hashTypedData(spendTypedData(p, m));
}

/** = PaymentPolicy.hashOwnerApproval */
export function hashOwnerApproval(p: PolicyTarget, m: OwnerApprovalMessage): Hex32 {
  return hashTypedData(ownerApprovalTypedData(p, m));
}

/** = PaymentPolicy.hashConsumerAction */
export function hashConsumerAction(p: PolicyTarget, m: ConsumerActionMessage): Hex32 {
  return hashTypedData(consumerActionTypedData(p, m));
}

/** disputeEscrow dataHash = keccak256(abi.encode(reasonHash, keccak256(bytes(reasonURI)))) (B.6). */
export function disputeDataHash(reasonHash: Hex32, reasonURI: string): Hex32 {
  return keccak256(
    encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [reasonHash, keccak256(toBytes(reasonURI))]),
  );
}

/** confirmDirect dataHash = bytes32(uint256(outcome)) (B.6). */
export function confirmDirectDataHash(outcome: DirectOutcomeValue): Hex32 {
  return pad(toHex(outcome), { size: 32 });
}

/** confirmEscrow dataHash = 0x0 (B.6). */
export const CONFIRM_ESCROW_DATA_HASH: Hex32 = `0x${'00'.repeat(32)}`;

/** The NO_APPROVAL sentinel of SessionConfig.approvalThreshold (uint128 max). */
export const NO_APPROVAL = (1n << 128n) - 1n;
