/** Standard / Strict / Custom with the exact trust parameters each sets (packages/shared presetConfig =). */
import { presetConfig, type PolicyPreset } from '@chainpe-aevum/shared/browser';
import { riskFlagNames } from './configView.tsx';

const TEXT: Record<PolicyPreset, string> = {
  standard:
    'Pays trusted agents normally, routes the moderate tier through escrow at half your limit, and asks you before paying new or low-confidence agents.',
  strict:
    'Higher thresholds, a quarter of your limit in the reduced tier, blocks unknown agents (confidence < 20) and more risk flags, and requires a fresher score.',
  custom:
    'No trust gate at all: only your amount limits, expiry and allowlists apply. Use for agents you already know.',
};

export function PresetPicker({ value, onChange }: { value: PolicyPreset; onChange: (p: PolicyPreset) => void }) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="label">Preset</legend>
      {(['standard', 'strict', 'custom'] as const).map((p) => {
        const c = presetConfig(p, { agentId: 0n, maxPerTx: 100n, dailyCap: 100n, totalCap: 100n, expiry: 0n });
        return (
          <label
            key={p}
            className={`flex cursor-pointer gap-3 rounded-card border p-3 ${value === p ? 'border-accent bg-accent/5' : 'border-border'}`}
          >
            <input
              type="radio"
              name="preset"
              value={p}
              checked={value === p}
              onChange={() => onChange(p)}
              className="mt-1"
            />
            <span className="min-w-0">
              <span className="font-medium capitalize">{p}</span>
              <span className="mt-0.5 block text-sm text-muted">{TEXT[p]}</span>
              {p !== 'custom' && (
                <span className="mono mt-1 block text-xs text-muted">
                  minTrustScore {c.minTrustScore} · fullTrustScore {c.fullTrustScore} · reducedMaxPerTx{' '}
                  {c.reducedMaxPerTx.toString()} % · approvalBelowScore {c.approvalBelowScore} · minConfidence{' '}
                  {c.minConfidence} · approvalBelowConfidence {c.approvalBelowConfidence} · maxScoreAge {c.maxScoreAge}{' '}
                  s · blocks {riskFlagNames(String(c.blockedRiskFlags)).join(' | ')}
                </span>
              )}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}
