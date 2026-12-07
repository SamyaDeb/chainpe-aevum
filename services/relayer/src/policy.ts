/**
 * PaymentPolicy paths of the relayer. The relayer only
 * submits what users signed; the vault checks every signature and limit on chain:
 *   - `pay(intent, sessionKey, deadline, sessionSig, ownerSig)` for vault intents (payment_intents.via_policy = true), pre-flighted with
 *     `previewPay` (the vault's checks, named reason) and then an eth_call of the exact tx (the target's checks: price, payTo, requestId);
 *   - session-signed consumer actions (`consumer_actions`): `confirmEscrow` / `disputeEscrow` / `confirmDirect`;
 *   - keeper: `claimRefund(paymentId)` for every vault payment whose refunds exceed what was credited (keeper.ts).
 */
import { encodeFunctionData, type Hex, type PublicClient } from 'viem';
import {
  DirectOutcome,
  OWNER_APPROVAL_REQUIRED_SELECTOR,
  paymentPolicyAbi,
  policyErrorName,
  requireContract,
  type Address,
  type Hex32,
  type NetworkConfig,
  type PaymentIntent,
} from '@chainpe-aevum/shared';

export interface PolicyPayCall {
  intent: PaymentIntent;
  sessionKey: Address;
  deadline: bigint;
  sessionSignature: Hex;
  /** '0x' when the payment needs no owner approval */
  ownerSignature: Hex;
}

export type ConsumerActionKind = 'confirmEscrow' | 'disputeEscrow' | 'confirmDirect';

export interface ConsumerActionCall {
  kind: ConsumerActionKind;
  paymentId: Hex32;
  deadline: bigint;
  signature: Hex;
  /** disputeEscrow */
  reasonHash?: Hex32;
  reasonUri?: string;
  /** confirmDirect: 'satisfied' (default) | 'unsatisfied' */
  outcome?: 'satisfied' | 'unsatisfied';
}

/** Calldata of PaymentPolicy.pay. */
export function policyPayData(cfg: NetworkConfig, c: PolicyPayCall): { to: Address; data: Hex } {
  return {
    to: requireContract(cfg, 'paymentPolicy'),
    data: encodeFunctionData({
      abi: paymentPolicyAbi,
      functionName: 'pay',
      args: [c.intent, c.sessionKey, c.deadline, c.sessionSignature, c.ownerSignature],
    }),
  };
}

/** Calldata of a relayed consumer action. */
export function consumerActionData(cfg: NetworkConfig, c: ConsumerActionCall): { to: Address; data: Hex } {
  const to = requireContract(cfg, 'paymentPolicy');
  if (c.kind === 'confirmEscrow')
    return {
      to,
      data: encodeFunctionData({
        abi: paymentPolicyAbi,
        functionName: 'confirmEscrow',
        args: [c.paymentId, c.deadline, c.signature],
      }),
    };
  if (c.kind === 'disputeEscrow') {
    if (!c.reasonHash) throw new Error('disputeEscrow needs reasonHash');
    return {
      to,
      data: encodeFunctionData({
        abi: paymentPolicyAbi,
        functionName: 'disputeEscrow',
        args: [c.paymentId, c.reasonHash, c.reasonUri ?? '', c.deadline, c.signature],
      }),
    };
  }
  return {
    to,
    data: encodeFunctionData({
      abi: paymentPolicyAbi,
      functionName: 'confirmDirect',
      args: [
        c.paymentId,
        c.outcome === 'unsatisfied' ? DirectOutcome.UNSATISFIED : DirectOutcome.SATISFIED,
        c.deadline,
        c.signature,
      ],
    }),
  };
}

export interface PreviewResult {
  ok: boolean;
  /** the error name on failure; 'OwnerApprovalRequired' when ok but the owner must co-sign; null when ok without approval */
  reason: string | null;
  needsOwnerApproval: boolean;
}

/** previewPay(intent, sessionKey) on chain, decoded. */
export async function previewPay(
  client: Pick<PublicClient, 'readContract'>,
  cfg: NetworkConfig,
  intent: PaymentIntent,
  sessionKey: Address,
): Promise<PreviewResult> {
  const [ok, sel] = (await client.readContract({
    address: requireContract(cfg, 'paymentPolicy'),
    abi: paymentPolicyAbi,
    functionName: 'previewPay',
    args: [intent, sessionKey],
  })) as [boolean, Hex];
  const needsOwnerApproval = ok && sel.toLowerCase() === OWNER_APPROVAL_REQUIRED_SELECTOR.toLowerCase();
  return { ok, reason: policyErrorName(sel), needsOwnerApproval };
}
