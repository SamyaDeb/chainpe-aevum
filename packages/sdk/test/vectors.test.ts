/** SDK-02: the SDK's intent hashes and EIP-3009 digests equal the Solidity golden vectors (packages/shared/test/vectors.json). */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { MODE, getNetwork, hashIntent, type PaymentIntent } from '@chainpe-aevum/shared';
import { ChainPe } from '../src/index.ts';

const V = JSON.parse(readFileSync(new URL('../../shared/test/vectors.json', import.meta.url), 'utf8')) as {
  chainId: number;
  chainPePayment: `0x${string}`;
  agentPaymentEscrow: `0x${string}`;
  token: { address: `0x${string}` };
  vectors: Array<{
    name: string;
    intent: Record<string, string | number>;
    intentHash: string;
    receiveWithAuthorizationDigest: string;
    escrowIntentHash: string;
    escrowReceiveWithAuthorizationDigest: string;
  }>;
};

const cfg = getNetwork('local', {
  env: {},
  deployment: {
    network: 'local',
    chainId: V.chainId,
    token: { address: V.token.address },
    contracts: { chainPePayment: { address: V.chainPePayment }, agentPaymentEscrow: { address: V.agentPaymentEscrow } },
  },
});
const cp = new ChainPe({ network: cfg });

const toIntent = (j: Record<string, string | number>): PaymentIntent => ({
  requestId: j.requestId as `0x${string}`,
  payerAgentId: BigInt(j.payerAgentId!),
  payeeAgentId: BigInt(j.payeeAgentId!),
  serviceId: j.serviceId as `0x${string}`,
  payer: j.payer as `0x${string}`,
  payTo: j.payTo as `0x${string}`,
  amount: BigInt(j.amount!),
  mode: String(j.mode) === '1' ? MODE.ESCROW : MODE.DIRECT,
  validAfter: BigInt(j.validAfter!),
  validBefore: BigInt(j.validBefore!),
  salt: j.salt as `0x${string}`,
});

it(`all ${V.vectors.length} vectors: intent hash + ReceiveWithAuthorization digest, payment and escrow domains`, () => {
  expect(V.vectors.length).toBe(20);
  for (const v of V.vectors) {
    const i = toIntent(v.intent);
    expect(hashIntent(i, { chainId: V.chainId, verifyingContract: V.chainPePayment }), v.name).toBe(v.intentHash);
    expect(cp.payments.tokenAuthorizationDigest(i, V.chainPePayment), v.name).toBe(v.receiveWithAuthorizationDigest);
    expect(hashIntent(i, { chainId: V.chainId, verifyingContract: V.agentPaymentEscrow }), v.name).toBe(
      v.escrowIntentHash,
    );
    expect(cp.payments.tokenAuthorizationDigest(i, V.agentPaymentEscrow), v.name).toBe(
      v.escrowReceiveWithAuthorizationDigest,
    );
  }
});
