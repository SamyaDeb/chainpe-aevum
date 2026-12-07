import { toFunctionSelector, toEventSelector, type AbiEvent, type AbiFunction } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  agentPaymentEscrowAbi,
  chainPePaymentAbi,
  fiatTokenAbi,
  identityRegistryAbi,
  reputationRegistryAbi,
  serviceRegistryAbi,
  validationRegistryAbi,
} from '../src/abi.ts';

const fn = (abi: readonly unknown[], name: string) =>
  (abi as AbiFunction[]).find((x) => x.type === 'function' && x.name === name);
const ev = (abi: readonly unknown[], name: string) =>
  (abi as AbiEvent[]).find((x) => x.type === 'event' && x.name === name);

describe('generated ABIs match the spec', () => {
  it('ChainPePayment', () => {
    for (const f of [
      'hashIntent',
      'settleWithAuthorization',
      'settleWithAllowance',
      'recordDelivery',
      'confirmService',
      'refund',
      'getReceipt',
      'payerRefunded',
      'paymentOf',
      'setPolicyContract',
      'policyContract',
    ]) {
      expect(fn(chainPePaymentAbi, f), f).toBeDefined();
    }
    expect(toEventSelector(ev(chainPePaymentAbi, 'PaymentSettled')!)).toBe(
      toEventSelector('PaymentSettled(bytes32,bytes32,bytes32,uint256,uint256,address,address,uint256,address)'),
    );
    expect(toEventSelector(ev(chainPePaymentAbi, 'FeedbackEligible')!)).toBe(
      toEventSelector('FeedbackEligible(bytes32,uint256,address,uint256,bytes32,uint8)'),
    );
    expect(toFunctionSelector(fn(chainPePaymentAbi, 'settleWithAuthorization')!)).toBe(
      toFunctionSelector(
        'settleWithAuthorization((bytes32,uint256,uint256,bytes32,address,address,uint256,uint8,uint64,uint64,bytes32),bytes)',
      ),
    );
  });

  it('ServiceRegistry', () => {
    for (const f of [
      'publishService',
      'updateService',
      'setServiceActive',
      'refreshPayTo',
      'getService',
      'isPayable',
      'servicesOf',
      'serviceCount',
      'computeServiceId',
    ]) {
      expect(fn(serviceRegistryAbi, f), f).toBeDefined();
    }
    expect(toEventSelector(ev(serviceRegistryAbi, 'ServicePublished')!)).toBe(
      toEventSelector('ServicePublished(bytes32,uint256,bytes32,address,uint256,uint8,string,string,string,bytes32)'),
    );
  });

  it('AgentPaymentEscrow', () => {
    for (const f of [
      'hashIntent',
      'fundWithAuthorization',
      'fundWithAllowance',
      'submitCompletion',
      'cancelByProvider',
      'confirmCompletion',
      'dispute',
      'releaseAfterReview',
      'releaseWithValidation',
      'refundExpired',
      'resolveDisputeTimeout',
      'resolveDispute',
      'getEscrow',
      'payerRefunded',
      'validationRequestHashFor',
      'paymentOf',
      'setPolicyContract',
      'policyContract',
      'effectiveCompletionDeadline',
      'currentTotalPaused',
      'MAX_PAUSE_CREDIT',
    ]) {
      expect(fn(agentPaymentEscrowAbi, f), f).toBeDefined();
    }
    const events: Record<string, string> = {
      EscrowFunded: 'EscrowFunded(bytes32,bytes32,bytes32,uint256,uint256,address,address,uint256,uint64,address)',
      CompletionSubmitted: 'CompletionSubmitted(bytes32,uint256,bytes32,string,bytes32,uint64)',
      CompletionConfirmed: 'CompletionConfirmed(bytes32,address)',
      EscrowReleased: 'EscrowReleased(bytes32,address,uint256,uint8)',
      EscrowRefunded: 'EscrowRefunded(bytes32,address,uint256,uint8)',
      DisputeOpened: 'DisputeOpened(bytes32,address,bytes32,string,uint64)',
      DisputeResolved: 'DisputeResolved(bytes32,uint16,uint256,uint256,bytes32,bool)',
      FeedbackEligible: 'FeedbackEligible(bytes32,uint256,address,uint256,bytes32,uint8)',
    };
    for (const [name, sig] of Object.entries(events)) {
      expect(toEventSelector(ev(agentPaymentEscrowAbi, name)!), name).toBe(toEventSelector(sig));
    }
    expect(toFunctionSelector(fn(agentPaymentEscrowAbi, 'fundWithAuthorization')!)).toBe(
      toFunctionSelector(
        'fundWithAuthorization((bytes32,uint256,uint256,bytes32,address,address,uint256,uint8,uint64,uint64,bytes32),bytes)',
      ),
    );
    expect(toFunctionSelector(fn(agentPaymentEscrowAbi, 'submitCompletion')!)).toBe(
      toFunctionSelector('submitCompletion(bytes32,bytes32,string,bytes32)'),
    );
    expect(toFunctionSelector(fn(agentPaymentEscrowAbi, 'resolveDispute')!)).toBe(
      toFunctionSelector('resolveDispute(bytes32,uint16,bytes32)'),
    );
    // the getEscrow tuple keeps the spec field order (19 fields; pauseSnapshot appended)
    const out = fn(agentPaymentEscrowAbi, 'getEscrow')!.outputs[0] as unknown as {
      components: ReadonlyArray<{ name: string }>;
    };
    expect(out.components.map((c) => c.name)).toEqual([
      'requestId',
      'serviceId',
      'payerAgentId',
      'payeeAgentId',
      'payer',
      'payTo',
      'amount',
      'status',
      'fundedAt',
      'completionDeadline',
      'reviewWindow',
      'reviewDeadline',
      'disputeDeadline',
      'requiredValidator',
      'minValidationScore',
      'evidenceHash',
      'validationRequestHash',
      'payerShareBps',
      'pauseSnapshot',
    ]);
  });

  it('ERC-8004 registries and the token expose the events the indexer reads', () => {
    const sig: Array<[readonly unknown[], string, string]> = [
      [identityRegistryAbi, 'Registered', 'Registered(uint256,string,address)'],
      [identityRegistryAbi, 'URIUpdated', 'URIUpdated(uint256,string,address)'],
      [identityRegistryAbi, 'MetadataSet', 'MetadataSet(uint256,string,string,bytes)'],
      [identityRegistryAbi, 'Transfer', 'Transfer(address,address,uint256)'],
      [
        reputationRegistryAbi,
        'NewFeedback',
        'NewFeedback(uint256,address,uint64,int128,uint8,string,string,string,string,string,bytes32)',
      ],
      [reputationRegistryAbi, 'FeedbackRevoked', 'FeedbackRevoked(uint256,address,uint64)'],
      [reputationRegistryAbi, 'ResponseAppended', 'ResponseAppended(uint256,address,uint64,address,string,bytes32)'],
      [validationRegistryAbi, 'ValidationRequest', 'ValidationRequest(address,uint256,string,bytes32)'],
      [
        validationRegistryAbi,
        'ValidationResponse',
        'ValidationResponse(address,uint256,bytes32,uint8,string,bytes32,string)',
      ],
      [fiatTokenAbi, 'Transfer', 'Transfer(address,address,uint256)'],
    ];
    for (const [abi, name, full] of sig) expect(toEventSelector(ev(abi, name)!), name).toBe(toEventSelector(full));
    expect(fn(identityRegistryAbi, 'setAgentWallet'), 'setAgentWallet').toBeDefined();
    expect(fn(reputationRegistryAbi, 'giveFeedback'), 'giveFeedback').toBeDefined();
  });
});
