import { readFileSync } from 'node:fs';
import {
  hashTypedData,
  recoverTypedDataAddress,
  toFunctionSelector,
  toEventSelector,
  type AbiEvent,
  type AbiFunction,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { paymentPolicyAbi } from '../src/abi.ts';
import {
  CONFIRM_ESCROW_DATA_HASH,
  CONSUMER_ACTION_TYPEHASH,
  ConsumerActionKind,
  NO_APPROVAL,
  OWNER_APPROVAL_TYPEHASH,
  POLICY_DOMAIN_NAME,
  POLICY_DOMAIN_VERSION,
  SPEND_TYPEHASH,
  confirmDirectDataHash,
  consumerActionTypedData,
  disputeDataHash,
  hashConsumerAction,
  hashOwnerApproval,
  hashSpend,
  ownerApprovalTypedData,
  policyDomain,
  spendTypedData,
  type DirectOutcomeValue,
} from '../src/policy.ts';
import type { Address, Hex32 } from '../src/types.ts';

interface PolicyVectorFile {
  chainId: number;
  paymentPolicy: Address;
  chainPePayment: Address;
  agentPaymentEscrow: Address;
  domain: { name: string; version: string };
  typehashes: { spend: Hex32; ownerApproval: Hex32; consumerAction: Hex32 };
  vectors: Array<{
    name: string;
    sessionKey: Address;
    owner: Address;
    intentHash: Hex32;
    target: Address;
    deadline: string;
    spendDigest: Hex32;
    ownerApprovalDigest: Hex32;
    confirmEscrowDigest: Hex32;
    reasonHash: Hex32;
    reasonURI: string;
    disputeDataHash: Hex32;
    disputeEscrowDigest: Hex32;
    outcome: number;
    confirmDirectDigest: Hex32;
  }>;
}

const file = JSON.parse(readFileSync(new URL('./policy-vectors.json', import.meta.url), 'utf8')) as PolicyVectorFile;
const vault = { chainId: file.chainId, paymentPolicy: file.paymentPolicy };

describe('PaymentPolicy EIP-712 (golden vectors from contracts/script/PolicyVectors.s.sol)', () => {
  it('domain and typehashes equal the contract', () => {
    expect(file.domain).toEqual({ name: POLICY_DOMAIN_NAME, version: POLICY_DOMAIN_VERSION });
    expect(SPEND_TYPEHASH).toBe(file.typehashes.spend);
    expect(OWNER_APPROVAL_TYPEHASH).toBe(file.typehashes.ownerApproval);
    expect(CONSUMER_ACTION_TYPEHASH).toBe(file.typehashes.consumerAction);
    expect(policyDomain(vault)).toEqual({
      name: 'ChainPePaymentPolicy',
      version: '1',
      chainId: file.chainId,
      verifyingContract: file.paymentPolicy,
    });
    expect(file.vectors).toHaveLength(12);
  });

  for (const v of file.vectors) {
    it(`${v.name}: Spend, OwnerApproval and the three ConsumerActions equal Solidity`, () => {
      const deadline = BigInt(v.deadline);
      expect(hashSpend(vault, { sessionKey: v.sessionKey, intentHash: v.intentHash, target: v.target, deadline })).toBe(
        v.spendDigest,
      );
      expect(
        hashOwnerApproval(vault, { owner: v.owner, sessionKey: v.sessionKey, intentHash: v.intentHash, deadline }),
      ).toBe(v.ownerApprovalDigest);
      const base = { sessionKey: v.sessionKey, paymentId: v.intentHash, deadline };
      expect(
        hashConsumerAction(vault, {
          ...base,
          action: ConsumerActionKind.CONFIRM_ESCROW,
          dataHash: CONFIRM_ESCROW_DATA_HASH,
        }),
      ).toBe(v.confirmEscrowDigest);
      expect(disputeDataHash(v.reasonHash, v.reasonURI)).toBe(v.disputeDataHash);
      expect(
        hashConsumerAction(vault, {
          ...base,
          action: ConsumerActionKind.DISPUTE_ESCROW,
          dataHash: disputeDataHash(v.reasonHash, v.reasonURI),
        }),
      ).toBe(v.disputeEscrowDigest);
      expect(
        hashConsumerAction(vault, {
          ...base,
          action: ConsumerActionKind.CONFIRM_DIRECT,
          dataHash: confirmDirectDataHash(v.outcome as DirectOutcomeValue),
        }),
      ).toBe(v.confirmDirectDigest);
    });
  }

  it('a viem signature over the typed data recovers the signer (what the contract checks with SignatureChecker)', async () => {
    const session = privateKeyToAccount(generatePrivateKey());
    const owner = privateKeyToAccount(generatePrivateKey());
    const v = file.vectors[0]!;
    const deadline = BigInt(v.deadline);
    const spend = spendTypedData(vault, {
      sessionKey: session.address,
      intentHash: v.intentHash,
      target: v.target,
      deadline,
    });
    expect(await recoverTypedDataAddress({ ...spend, signature: await session.signTypedData(spend) })).toBe(
      session.address,
    );
    const approval = ownerApprovalTypedData(vault, {
      owner: owner.address,
      sessionKey: session.address,
      intentHash: v.intentHash,
      deadline,
    });
    expect(await recoverTypedDataAddress({ ...approval, signature: await owner.signTypedData(approval) })).toBe(
      owner.address,
    );
    const action = consumerActionTypedData(vault, {
      sessionKey: session.address,
      paymentId: v.intentHash,
      action: ConsumerActionKind.CONFIRM_ESCROW,
      dataHash: CONFIRM_ESCROW_DATA_HASH,
      deadline,
    });
    expect(hashTypedData(action)).toBe(hashConsumerAction(vault, action.message));
    expect(await recoverTypedDataAddress({ ...action, signature: await session.signTypedData(action) })).toBe(
      session.address,
    );
  });

  it('dataHash helpers and constants', () => {
    expect(confirmDirectDataHash(1)).toBe(`0x${'00'.repeat(31)}01`);
    expect(confirmDirectDataHash(2)).toBe(`0x${'00'.repeat(31)}02`);
    expect(NO_APPROVAL).toBe(2n ** 128n - 1n);
  });
});

const fn = (name: string) => (paymentPolicyAbi as AbiFunction[]).find((x) => x.type === 'function' && x.name === name);
const ev = (name: string) => (paymentPolicyAbi as AbiEvent[]).find((x) => x.type === 'event' && x.name === name);

describe('generated PaymentPolicy ABI matches the spec', () => {
  it('functions and events', () => {
    for (const f of [
      'deposit',
      'depositWithAuthorization',
      'withdraw',
      'createSession',
      'updateSession',
      'revokeSession',
      'setRecipients',
      'setCategories',
      'freeze',
      'unfreeze',
      'pay',
      'claimRefund',
      'confirmEscrow',
      'disputeEscrow',
      'confirmDirect',
      'previewPay',
      'dailyRemaining',
      'totalRemaining',
      'hashSpend',
      'hashOwnerApproval',
      'hashConsumerAction',
      'getSession',
    ]) {
      expect(fn(f), f).toBeDefined();
    }
    expect(toFunctionSelector(fn('pay')!)).toBe(
      toFunctionSelector(
        'pay((bytes32,uint256,uint256,bytes32,address,address,uint256,uint8,uint64,uint64,bytes32),address,uint256,bytes,bytes)',
      ),
    );
    expect(toFunctionSelector(fn('previewPay')!)).toBe(
      toFunctionSelector(
        'previewPay((bytes32,uint256,uint256,bytes32,address,address,uint256,uint8,uint64,uint64,bytes32),address)',
      ),
    );
    expect(toEventSelector(ev('PolicySpend')!)).toBe(
      toEventSelector('PolicySpend(address,address,bytes32,address,uint256,uint256,bool)'),
    );
    expect(toEventSelector(ev('RefundCredited')!)).toBe(
      toEventSelector('RefundCredited(bytes32,address,uint256,uint256)'),
    );
    expect(toEventSelector(ev('ConsumerActionRelayed')!)).toBe(
      toEventSelector('ConsumerActionRelayed(bytes32,address,uint8)'),
    );
  });
});
