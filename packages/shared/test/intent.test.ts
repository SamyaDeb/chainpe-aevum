import { readFileSync } from 'node:fs';
import { keccak256, recoverTypedDataAddress, toBytes, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { expectedTokenDomainSeparator } from '../src/chain.ts';
import {
  PAYMENT_INTENT_TYPEHASH,
  computeRequestId,
  computeValidationRequestHash,
  hashIntent,
  intentDomain,
  randomBytes32,
  receiveAuthorizationDigest,
  receiveAuthorizationFromConfig,
  receiveAuthorizationTypedData,
} from '../src/intent.ts';
import { getNetwork, paymentToken } from '../src/networks/index.ts';
import type { Hex32, ModeValue, PaymentIntent } from '../src/types.ts';

interface RawIntent {
  requestId: Hex32;
  payerAgentId: string;
  payeeAgentId: string;
  serviceId: Hex32;
  payer: Address;
  payTo: Address;
  amount: string;
  mode: number;
  validAfter: string;
  validBefore: string;
  salt: Hex32;
}
interface VectorFile {
  chainId: number;
  chainPePayment: Address;
  agentPaymentEscrow: Address;
  token: { address: Address; name: string; version: string; domainSeparator: Hex32 };
  paymentIntentTypehash: Hex32;
  vectors: Array<{
    name: string;
    intent: RawIntent;
    intentHash: Hex32;
    receiveWithAuthorizationDigest: Hex32;
    clientNonce: Hex32;
    requestIdFromClientNonce: Hex32;
    escrowIntentHash: Hex32;
    escrowReceiveWithAuthorizationDigest: Hex32;
    evidenceHash: Hex32;
    validationRequestHash: Hex32;
  }>;
}

const file = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8')) as VectorFile;
const target = { chainId: file.chainId, verifyingContract: file.chainPePayment };
const token = { chainId: file.chainId, token: { address: file.token.address, eip712: file.token } };
const parse = (r: RawIntent): PaymentIntent => ({
  ...r,
  payerAgentId: BigInt(r.payerAgentId),
  payeeAgentId: BigInt(r.payeeAgentId),
  amount: BigInt(r.amount),
  mode: r.mode as ModeValue,
  validAfter: BigInt(r.validAfter),
  validBefore: BigInt(r.validBefore),
});

describe('golden vectors (Solidity == TypeScript)', () => {
  it('has 20 vectors and the spec typehash', () => {
    expect(file.vectors).toHaveLength(20);
    expect(file.paymentIntentTypehash).toBe(PAYMENT_INTENT_TYPEHASH);
    expect(
      keccak256(
        toBytes(
          'PaymentIntent(bytes32 requestId,uint256 payerAgentId,uint256 payeeAgentId,bytes32 serviceId,address payer,address payTo,uint256 amount,uint8 mode,uint64 validAfter,uint64 validBefore,bytes32 salt)',
        ),
      ),
    ).toBe(PAYMENT_INTENT_TYPEHASH);
  });

  it.each(file.vectors.map((v) => [v.name, v] as const))('%s: intent hash, EIP-3009 digest, requestId', (_n, v) => {
    const intent = parse(v.intent);
    expect(hashIntent(intent, target)).toBe(v.intentHash);
    expect(receiveAuthorizationDigest(receiveAuthorizationTypedData(intent, target, token))).toBe(
      v.receiveWithAuthorizationDigest,
    );
    expect(
      computeRequestId({
        chainId: file.chainId,
        payerAgentId: intent.payerAgentId,
        payeeAgentId: intent.payeeAgentId,
        serviceId: intent.serviceId,
        payer: intent.payer,
        clientNonce: v.clientNonce,
      }),
    ).toBe(v.requestIdFromClientNonce);
  });

  // the same intents on the AgentPaymentEscrow domain (verifyingContract = escrow), and the validation request hash.
  const escrow = { chainId: file.chainId, verifyingContract: file.agentPaymentEscrow };
  it.each(file.vectors.map((v) => [v.name, v] as const))(
    '%s: escrow domain hash, EIP-3009 digest, validation hash',
    (_n, v) => {
      const intent = parse(v.intent);
      const h = hashIntent(intent, escrow);
      expect(h).toBe(v.escrowIntentHash);
      expect(h).not.toBe(v.intentHash);
      expect(receiveAuthorizationDigest(receiveAuthorizationTypedData(intent, escrow, token))).toBe(
        v.escrowReceiveWithAuthorizationDigest,
      );
      expect(computeValidationRequestHash({ chainId: file.chainId, paymentId: h, evidenceHash: v.evidenceHash })).toBe(
        v.validationRequestHash,
      );
    },
  );

  it('builds the token typed data from the network config (local, token address from the deployment)', () => {
    const cfg = getNetwork('local', {
      env: {},
      deployment: { network: 'local', chainId: 31337, token: { address: file.token.address } },
    });
    expect(expectedTokenDomainSeparator(cfg, paymentToken(cfg))).toBe(file.token.domainSeparator);
    const v = file.vectors[0]!;
    const typed = receiveAuthorizationFromConfig(cfg, parse(v.intent), file.chainPePayment);
    expect(typed.message.nonce).toBe(v.intentHash);
    expect(typed.message.to).toBe(file.chainPePayment);
    expect(receiveAuthorizationDigest(typed)).toBe(v.receiveWithAuthorizationDigest);
  });
});

describe('every field is bound', () => {
  const base = parse(file.vectors[0]!.intent);
  const mutations: Array<[keyof PaymentIntent, PaymentIntent[keyof PaymentIntent]]> = [
    ['requestId', `0x${'01'.repeat(32)}`],
    ['payerAgentId', base.payerAgentId + 1n],
    ['payeeAgentId', base.payeeAgentId + 1n],
    ['serviceId', `0x${'02'.repeat(32)}`],
    ['payer', '0x3333333333333333333333333333333333333333'],
    ['payTo', '0x4444444444444444444444444444444444444444'],
    ['amount', base.amount + 1n],
    ['mode', 1],
    ['validAfter', base.validAfter + 1n],
    ['validBefore', base.validBefore + 1n],
    ['salt', `0x${'03'.repeat(32)}`],
  ];
  it.each(mutations)('changing %s changes the hash (a test fails if one field changes)', (field, value) => {
    const h0 = hashIntent(base, target);
    expect(hashIntent({ ...base, [field]: value }, target)).not.toBe(h0);
    expect(hashIntent({ ...base, [field]: value }, target)).not.toBe(file.vectors[0]!.intentHash);
  });

  it('the domain binds chain id and verifying contract', () => {
    const h0 = hashIntent(base, target);
    expect(hashIntent(base, { ...target, chainId: 44005 })).not.toBe(h0);
    expect(hashIntent(base, { ...target, verifyingContract: '0x5555555555555555555555555555555555555555' })).not.toBe(
      h0,
    );
    expect(intentDomain(target)).toEqual({ name: 'ChainPe', version: '1', ...target });
  });
});

describe('signing', () => {
  it('a local account signature recovers to the payer (signing is local)', async () => {
    const account = privateKeyToAccount(`0x${'11'.repeat(32)}`); // fixed test key, not a real wallet
    const intent = { ...parse(file.vectors[0]!.intent), payer: account.address };
    const typed = receiveAuthorizationTypedData(intent, target, token);
    const signature = await account.signTypedData(typed);
    expect(await recoverTypedDataAddress({ ...typed, signature })).toBe(account.address);
  });

  it('randomBytes32 returns 32 fresh bytes', () => {
    const a = randomBytes32();
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(randomBytes32()).not.toBe(a);
  });
});
