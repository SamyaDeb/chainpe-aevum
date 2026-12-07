import {
  BaseError,
  ContractFunctionRevertedError,
  encodeErrorResult,
  encodeFunctionData,
  UserRejectedRequestError,
  type Address,
} from 'viem';
import { describe, expect, it } from 'vitest';
import {
  NETWORKS,
  paymentPolicyAbi,
  policyReasonText,
  presetConfig,
  serviceRegistryAbi,
} from '@chainpe-aevum/shared/browser';
import { ApiError } from '../src/api/client.ts';
import type { Payment } from '../src/api/generated.ts';
import { CONTRACTS, PAYMENTS, network, requestFor, seedApprovals } from '../src/api/mock/fixtures.ts';
import { OWNER, mockAddress } from '../src/api/mock/ids.ts';
import { buildOwnerApproval } from '../src/components/policy/ApprovalCard.tsx';
import { checkCreateSessionTx } from '../src/components/policy/SessionWizard.tsx';
import { policyImpactSentences } from '../src/components/trust/PolicyImpact.tsx';
import { checkSiweMessage } from '../src/hooks/useSession.tsx';
import { knownTarget } from '../src/hooks/useTx.ts';
import { csvCell, paymentsCsv } from '../src/lib/csv.ts';
import { networkFromApi } from '../src/lib/network.ts';
import { decodeError } from '../src/lib/txErrors.ts';
import { buildTimeline } from '../src/screens/TxDetails.tsx';

const net = networkFromApi(network, { allowLocalChain: false });

describe('networkFromApi (shared getNetwork + toViemChain)', () => {
  it('builds the chain and addresses only from /network + packages/shared', () => {
    expect(net.cfg.chainId).toBe(NETWORKS['aevum-testnet'].chainId);
    expect(net.chain.id).toBe(44005);
    expect(net.chain.rpcUrls.default.http[0]).toBe(network.rpcUrl);
    expect(net.cfg.contracts.paymentPolicy).toBe(CONTRACTS.paymentPolicy);
    expect(net.cfg.confirmations).toBe(3);
    expect(net.writable).toBe(true);
    expect(net.erc8004Canonical).toBe(false);
  });
  it('blocks writes when the API serves another chain', () => {
    const n = networkFromApi({ ...network, id: 'local', chainId: 31337 }, { allowLocalChain: false });
    expect(n.writable).toBe(false);
    expect(n.blockedReason).toMatch(/local chain/);
    expect(networkFromApi({ ...network, id: 'local', chainId: 31337 }, { allowLocalChain: true }).writable).toBe(true);
  });
  it('blocks writes when the API reports another tUSD8 address on 44005', () => {
    const n = networkFromApi(
      { ...network, token: { ...network.token, address: mockAddress('fake-token') } },
      { allowLocalChain: false },
    );
    expect(n.writable).toBe(false);
    expect(n.blockedReason).toMatch(/tUSD8/);
  });
  it('refuses a response whose id and chain id disagree', () => {
    expect(() => networkFromApi({ ...network, chainId: 31337 }, { allowLocalChain: true })).toThrow(
      /deployment file is for/,
    );
  });
  it('useTx only sends to configured contracts', () => {
    expect(knownTarget(net, CONTRACTS.paymentPolicy.toLowerCase())).toBe(true);
    expect(knownTarget(net, network.token.address)).toBe(true);
    expect(knownTarget(net, mockAddress('attacker'))).toBe(false);
  });
});

describe('CSV export', () => {
  it('writes amounts as exact decimal strings (and the atomic value)', () => {
    const p = { ...PAYMENTS[6]!, amountAtomic: '1234567', refundedAtomic: '1' } as Payment;
    const [header, row] = paymentsCsv([p], p.payeeAgentId).trim().split('\r\n');
    const cols = header!.split(',');
    const cells = row!.split(',');
    expect(cells[cols.indexOf('amount_tusd8')]).toBe('1.234567');
    expect(cells[cols.indexOf('amount_atomic')]).toBe('1234567');
    expect(cells[cols.indexOf('refunded_tusd8')]).toBe('0.000001');
    expect(cells[cols.indexOf('direction')]).toBe('in');
  });
  it('quotes and neutralises formulas', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
  });
});

describe('decodeError (CLI §6 sentences from the shared ABIs)', () => {
  it('decodes a PaymentPolicy custom error from revert data', () => {
    const data = encodeErrorResult({ abi: paymentPolicyAbi, errorName: 'OverDailyCap' });
    const e = new BaseError('execution reverted', { cause: Object.assign(new Error('rpc'), { data }) });
    expect(decodeError(e)).toEqual({ code: 'OverDailyCap', message: policyReasonText('OverDailyCap') });
  });
  it('words owner-action errors', () => {
    const data = encodeErrorResult({ abi: paymentPolicyAbi, errorName: 'NotSessionOwner' });
    expect(decodeError(new BaseError('x', { cause: Object.assign(new Error('rpc'), { data }) })).message).toMatch(
      /\[NotSessionOwner\]$/,
    );
  });
  it('words ServiceRegistry ValidatorIsProvider', () => {
    const data = encodeErrorResult({
      abi: serviceRegistryAbi,
      errorName: 'ValidatorIsProvider',
      args: [1n, '0x00000000000000000000000000000000000000aa'],
    });
    const e = new BaseError('x', {
      cause: new ContractFunctionRevertedError({ abi: serviceRegistryAbi, data, functionName: 'publishService' }),
    });
    expect(decodeError(e)).toEqual({
      code: 'ValidatorIsProvider',
      message: expect.stringMatching(/validator must be independent.*\[ValidatorIsProvider\]$/),
    });
  });
  it('user rejection', () => {
    expect(decodeError(new UserRejectedRequestError(new Error('User rejected the request.'))).code).toBe(
      'USER_REJECTED',
    );
  });
  it('API errors keep their code; POLICY_REJECTED uses reasonText', () => {
    expect(decodeError(new ApiError(503, 'INDEXER_LAGGING', 'indexer is 9 blocks behind')).message).toBe(
      'indexer is 9 blocks behind. [INDEXER_LAGGING]',
    );
    const r = new ApiError(422, 'POLICY_REJECTED', 'rejected', {
      reasonText: 'Payment blocked by your policy. [OverPerTxCap]',
    });
    expect(decodeError(r).message).toBe('Payment blocked by your policy. [OverPerTxCap]');
  });
});

describe('owner approval: shared typed data, cross-checked with the API copy', () => {
  const a = seedApprovals()[0]!;
  it('builds OwnerApproval with packages/shared and accepts a matching API copy', () => {
    const r = buildOwnerApproval(net, a, OWNER);
    expect('typedData' in r && r.typedData.primaryType).toBe('OwnerApproval');
    if ('typedData' in r) {
      expect(r.typedData.domain).toMatchObject({
        name: 'ChainPePaymentPolicy',
        version: '1',
        chainId: 44005,
        verifyingContract: CONTRACTS.paymentPolicy,
      });
      expect(r.typedData.message.intentHash).toBe(a.paymentId);
    }
  });
  it('refuses when the API copy differs (another vault, owner or intent)', () => {
    const bad = {
      ...a,
      typedData: {
        ...a.typedData,
        ownerApproval: {
          ...a.typedData.ownerApproval,
          domain: { ...a.typedData.ownerApproval.domain, verifyingContract: mockAddress('evil') },
        },
      },
    };
    expect(buildOwnerApproval(net, bad, OWNER)).toEqual({ error: expect.stringMatching(/domain.verifyingContract/) });
    expect(buildOwnerApproval(net, a, mockAddress('someone-else'))).toEqual({ error: expect.stringMatching(/owner/) });
  });
});

describe('session wizard: the shown SessionConfig must equal the createSession calldata', () => {
  const key = mockAddress('new-session') as Address;
  const cfg = presetConfig('standard', {
    agentId: 3n,
    maxPerTx: 1_000_000n,
    dailyCap: 5_000_000n,
    totalCap: 20_000_000n,
    expiry: 2_000_000_000n,
  });
  const json = Object.fromEntries(Object.entries(cfg).map(([k, v]) => [k, typeof v === 'boolean' ? v : v.toString()]));
  const tx = {
    to: CONTRACTS.paymentPolicy,
    data: encodeFunctionData({ abi: paymentPolicyAbi, functionName: 'createSession', args: [key, cfg] }),
  };
  it('passes for an honest prepare response', () => {
    expect(checkCreateSessionTx(tx, CONTRACTS.paymentPolicy, key, json)).toEqual({ ok: true, problems: [] });
  });
  it('fails when the calldata has another limit, key, function or target', () => {
    expect(
      checkCreateSessionTx(tx, CONTRACTS.paymentPolicy, key, { ...json, dailyCap: '1000000' }).problems[0],
    ).toMatch(/dailyCap/);
    expect(checkCreateSessionTx(tx, CONTRACTS.paymentPolicy, mockAddress('other'), json).ok).toBe(false);
    expect(checkCreateSessionTx({ ...tx, to: mockAddress('evil') }, CONTRACTS.paymentPolicy, key, json).ok).toBe(false);
    const revoke = {
      to: CONTRACTS.paymentPolicy,
      data: encodeFunctionData({ abi: paymentPolicyAbi, functionName: 'revokeSession', args: [key] }),
    };
    expect(checkCreateSessionTx(revoke, CONTRACTS.paymentPolicy, key, json).ok).toBe(false);
  });
});

describe('SIWE message check', () => {
  const msg = `localhost wants you to sign in with your Ethereum account:\n${OWNER}\n\nURI: http://localhost\nVersion: 1\nChain ID: 44005\nNonce: abc`;
  it('accepts the right address + chain, refuses others', () => {
    expect(checkSiweMessage(msg, OWNER, 44005)).toBeNull();
    expect(checkSiweMessage(msg, mockAddress('x'), 44005)).toMatch(/another address/);
    expect(checkSiweMessage(msg, OWNER, 44003)).toMatch(/not for chain 44003/);
  });
});

describe('timeline: never "done" before confirmed', () => {
  it('included payment: confirmed step is in progress, outcome not done', () => {
    const p = PAYMENTS.find((x) => x.finality === 'included')!;
    const s = buildTimeline(p, requestFor(p), [], 3);
    expect(s.find((x) => x.key === 'confirmed')).toMatchObject({ state: 'current', label: 'Confirmed (1/3)' });
    expect(s.find((x) => x.key === 'outcome')?.state).toBe('todo');
  });
  it('released + verified escrow: every step done', () => {
    const p = PAYMENTS.find((x) => x.escrowStatus === 'released' && x.finality === 'verified')!;
    const s = buildTimeline(p, requestFor(p), [], 3);
    expect(s.every((x) => x.state === 'done')).toBe(true);
  });
});

describe('policy impact text follows the shared presets', () => {
  it('standard preset bands', () => {
    expect(policyImpactSentences(85, 80).join(' ')).toMatch(/normal per-transaction/);
    expect(policyImpactSentences(77, 72).join(' ')).toMatch(/need escrow and are capped at 50 %/);
    expect(policyImpactSentences(43, 9).join(' ')).toMatch(/needs your approval \(score under 60\)/);
    expect(policyImpactSentences(30, 90).join(' ')).toMatch(/blocked/);
    expect(policyImpactSentences(77, 72, 'strict').join(' ')).toMatch(/25 %/);
  });
});
