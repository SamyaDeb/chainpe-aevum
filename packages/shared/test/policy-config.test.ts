/**
 * policy-config.ts: SessionConfig JSON round trip, the contract's config rules (validateSessionConfig mirrors
 * PaymentPolicy._validateConfig), the presets, error-name decoding and the
 * sentences.
 */
import { toFunctionSelector } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  MAX_ALLOWLIST_BATCH,
  OWNER_APPROVAL_REQUIRED_SELECTOR,
  SESSION_CONFIG_FIELDS,
  categoryHash,
  configFieldHex,
  policyErrorName,
  policyReasonText,
  presetConfig,
  riskMask,
  sessionConfigFromJson,
  sessionConfigToJson,
  validateSessionConfig,
  type SessionConfig,
} from '../src/policy-config.ts';
import { NO_APPROVAL } from '../src/policy.ts';

const NOW = 1_800_000_000n;
const base = (o: Partial<SessionConfig> = {}): SessionConfig => ({
  ...presetConfig('custom', {
    agentId: 7n,
    maxPerTx: 1_000_000n,
    dailyCap: 3_000_000n,
    totalCap: 5_000_000n,
    expiry: NOW + 86_400n,
  }),
  ...o,
});
const gate = (o: Partial<SessionConfig> = {}) =>
  base({ minTrustScore: 40, fullTrustScore: 80, maxScoreAge: 3600, reducedMaxPerTx: 500_000n, ...o });

describe('SessionConfig JSON', () => {
  it('round-trips every field (strings + booleans) and accepts viem-decoded structs', () => {
    const c = gate({ escrowOnly: true, recipientAllowlistOnly: true, blockedRiskFlags: 5 });
    const j = sessionConfigToJson(c);
    expect(Object.keys(j)).toEqual([...SESSION_CONFIG_FIELDS]);
    expect(j.maxPerTx).toBe('1000000');
    expect(j.escrowOnly).toBe(true);
    expect(sessionConfigFromJson(j)).toEqual(c);
    expect(sessionConfigFromJson({ ...c } as unknown as Record<string, unknown>)).toEqual(c);
    expect(sessionConfigFromJson({ ...j, escrowOnly: 'true', categoryAllowlistOnly: 'false' } as never)).toMatchObject({
      escrowOnly: true,
      categoryAllowlistOnly: false,
    });
  });

  it('refuses malformed fields', () => {
    const j = sessionConfigToJson(base()) as Record<string, unknown>;
    expect(() => sessionConfigFromJson({ ...j, maxPerTx: '-1' })).toThrow('config.maxPerTx');
    expect(() => sessionConfigFromJson({ ...j, minTrustScore: 'x' })).toThrow('config.minTrustScore');
    expect(() => sessionConfigFromJson({ ...j, escrowOnly: 'yes' })).toThrow('config.escrowOnly');
  });
});

describe('validateSessionConfig = PaymentPolicy._validateConfig', () => {
  it('accepts valid configs (gate off and on)', () => {
    expect(validateSessionConfig(base(), NOW)).toBeNull();
    expect(validateSessionConfig(gate(), NOW)).toBeNull();
    expect(validateSessionConfig(base({ approvalBelowScore: 60, approvalBelowConfidence: 40 }), NOW)).toBeNull();
  });

  it.each([
    ['maxPerTx', { maxPerTx: 0n }],
    ['dailyCap', { dailyCap: 0n }],
    ['totalCap', { totalCap: 1n }],
    ['expiry', { expiry: NOW }],
    ['expiry', { expiry: NOW + 366n * 86_400n }],
    ['validAfter', { validAfter: NOW + 86_400n }],
    ['minTrustScore', { minTrustScore: 101 }],
    ['approvalBelowConfidence', { approvalBelowConfidence: 101 }],
    ['maxPerTx', { maxPerTx: 1n << 128n }],
    ['expiry', { expiry: 1n << 64n }],
    ['maxScoreAge', { maxScoreAge: 2 ** 32 }],
    // gate off: trust-only fields must be 0 (they would act on nothing)
    ['minConfidence', { minConfidence: 10 }],
    ['blockedRiskFlags', { blockedRiskFlags: 1 }],
    ['fullTrustScore', { fullTrustScore: 50 }],
    ['reducedMaxPerTx', { reducedMaxPerTx: 1n }],
  ] as Array<[string, Partial<SessionConfig>]>)('gate off: %s', (field, o) => {
    expect(validateSessionConfig(base(o), NOW)).toBe(field);
  });

  it.each([
    ['maxScoreAge', { maxScoreAge: 0 }],
    ['fullTrustScore', { fullTrustScore: 10 }],
    ['reducedMaxPerTx', { reducedMaxPerTx: 2_000_000n }],
  ] as Array<[string, Partial<SessionConfig>]>)('gate on: %s', (field, o) => {
    expect(validateSessionConfig(gate(o), NOW)).toBe(field);
  });

  it('configFieldHex is the left-aligned bytes32 the contract reports', () => {
    expect(configFieldHex('expiry')).toBe(`0x${Buffer.from('expiry').toString('hex').padEnd(64, '0')}`);
  });
});

describe('presets', () => {
  const i = { agentId: 3n, maxPerTx: 1_000_000n, dailyCap: 3_000_000n, totalCap: 5_000_000n, expiry: NOW + 86_400n };
  it('standard / strict / custom', () => {
    expect(presetConfig('standard', i)).toMatchObject({
      minTrustScore: 40,
      fullTrustScore: 80,
      reducedMaxPerTx: 500_000n,
      approvalBelowScore: 60,
      approvalBelowConfidence: 40,
      maxScoreAge: 86_400,
      blockedRiskFlags: riskMask(['SYBIL_CLUSTER', 'COLLUSION_RING', 'WASH_PATTERN']),
      approvalThreshold: NO_APPROVAL,
    });
    expect(presetConfig('strict', i)).toMatchObject({
      minTrustScore: 60,
      minConfidence: 20,
      reducedMaxPerTx: 250_000n,
      maxScoreAge: 21_600,
    });
    expect(presetConfig('strict', i).blockedRiskFlags).toBe(
      riskMask(['SYBIL_CLUSTER', 'COLLUSION_RING', 'WASH_PATTERN', 'HIGH_FAILURE_RATE', 'DISPUTE_SPIKE']),
    );
    expect(presetConfig('custom', { ...i, approvalThreshold: 5n, escrowOnly: true, validAfter: 9n })).toMatchObject({
      minTrustScore: 0,
      approvalThreshold: 5n,
      escrowOnly: true,
      validAfter: 9n,
    });
    for (const p of ['standard', 'strict', 'custom'] as const)
      expect(validateSessionConfig(presetConfig(p, i), NOW)).toBeNull();
  });

  it('a tiny maxPerTx keeps a usable reduced cap (never 0)', () => {
    expect(presetConfig('strict', { ...i, maxPerTx: 3n }).reducedMaxPerTx).toBe(1n);
  });

  it('riskMask / categoryHash / batch size', () => {
    expect(riskMask(['SYBIL_CLUSTER', 'WASH_PATTERN'])).toBe(0b1_0000_0001);
    expect(riskMask([])).toBe(0);
    expect(categoryHash('research')).toMatch(/^0x[0-9a-f]{64}$/);
    expect(MAX_ALLOWLIST_BATCH).toBe(50);
  });
});

describe('policyErrorName', () => {
  it('decodes PaymentPolicy and shared target errors; 0x00000000 → null; unknown → the selector', () => {
    expect(policyErrorName(toFunctionSelector('OverDailyCap()'))).toBe('OverDailyCap');
    expect(policyErrorName(toFunctionSelector('TrustScoreTooLow(uint256,uint8,uint8)'))).toBe('TrustScoreTooLow');
    expect(policyErrorName(toFunctionSelector('IntentExpired(uint64)'))).toBe('IntentExpired');
    expect(policyErrorName(OWNER_APPROVAL_REQUIRED_SELECTOR)).toBe('OwnerApprovalRequired');
    expect(policyErrorName('0x00000000')).toBeNull();
    expect(policyErrorName('0xdeadbeef')).toBe('0xdeadbeef');
  });
});

describe('policyReasonText', () => {
  const cfg = gate({ dailyCap: 5_000_000n });
  it('the spec examples, word for word', () => {
    expect(policyReasonText('OverDailyCap', { config: cfg, dailySpent: 4_800_000n })).toBe(
      "Payment blocked by your policy: this would exceed the daily limit (spent 4.80 of 5.00 tUSD8 today). Raise it with 'chainpe policy session update' or wait until 00:00 UTC. [OverDailyCap]",
    );
    expect(policyReasonText('TrustScoreTooLow', { payeeAgentId: 12n, score: 38, confidence: 20, config: cfg })).toBe(
      "Agent #12 has trust 38/100 (low confidence). Your policy blocks payees under 40. See 'chainpe trust evaluate 12'. [TrustScoreTooLow]",
    );
    expect(policyReasonText('OwnerApprovalRequired', { amount: 500_000n, confidence: 9 })).toBe(
      "This payment needs owner approval (0.50 tUSD8 to a payee with confidence 9). Approval request sent; approve in the dashboard or run 'chainpe policy approve <id>' on the owner's machine. [OWNER_APPROVAL_REQUIRED]",
    );
  });

  it('a sentence for every reason, with and without context, always ending with the code', () => {
    const reasons = [
      'OverPerTxCap',
      'OverDailyCap',
      'OverTotalCap',
      'InsufficientBalance',
      'TrustScoreTooLow',
      'TrustConfidenceTooLow',
      'TrustScoreMissing',
      'TrustScoreStale',
      'RiskFlagBlocked',
      'OverReducedTrustCap',
      'ReducedTrustRequiresEscrow',
      'OwnerApprovalRequired',
      'EscrowRequired',
      'RecipientNotAllowed',
      'CategoryNotAllowed',
      'SessionInactive',
      'SessionExpired',
      'SessionNotYetValid',
      'SessionNotFound',
      'OwnerFrozen',
      'EnforcedPause',
      'AgentMismatch',
      'PayerAgentMismatch',
      'PayerNotPolicy',
      'IntentExpired',
      'IntentNotYetValid',
      'IntentAlreadyUsed',
      'BadSessionSignature',
      'BadOwnerSignature',
      'AuthDeadlinePassed',
      'SomethingNew',
    ];
    const full = {
      amount: 1_500_000n,
      payeeAgentId: '4',
      score: 50,
      confidence: 60,
      config: cfg,
      dailySpent: 1n,
      spentTotal: 2n,
      balance: 3n,
    };
    for (const r of reasons) {
      for (const c of [{}, full, { ...full, score: null, confidence: null }]) {
        const t = policyReasonText(r, c);
        expect(t).toMatch(/\.( |$)|\]$/);
        expect(t).toMatch(new RegExp(`\\[(${r}|OWNER_APPROVAL_REQUIRED)\\]$`));
      }
    }
    expect(policyReasonText('OverPerTxCap', full)).toContain('1.50 tUSD8 is above the per-payment limit (1.00 tUSD8)');
    expect(policyReasonText('OverTotalCap', full)).toContain('(spent 0.000002 of 5.00 tUSD8)');
    expect(policyReasonText('InsufficientBalance', full)).toContain('holds 0.000003 tUSD8');
    expect(policyReasonText('TrustScoreTooLow', { score: 50, confidence: 60 })).toBe(
      "The payee has trust 50/100. Your policy blocks payees under its minimum. See 'chainpe trust evaluate <agentId>'. [TrustScoreTooLow]",
    );
    expect(policyReasonText('IntentNotYetValid')).toContain('not yet valid');
  });
});
