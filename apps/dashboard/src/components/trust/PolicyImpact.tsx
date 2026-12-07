/**
 * "What this means for payments": the band → what a session with the given preset does. The numbers come from
 * packages/shared `presetConfig`, so this text follows the contract's preset, not a copy of it.
 */
import { presetConfig, type PolicyPreset } from '@chainpe-aevum/shared/browser';

export function policyImpactSentences(
  score: number,
  confidence: number,
  preset: Exclude<PolicyPreset, 'custom'> = 'standard',
): string[] {
  const c = presetConfig(preset, { agentId: 0n, maxPerTx: 100n, dailyCap: 100n, totalCap: 100n, expiry: 0n });
  const reducedPct = c.reducedMaxPerTx.toString(); // of maxPerTx = 100
  const out: string[] = [];
  if (score < c.minTrustScore) {
    out.push(
      `Automatic payments are blocked: your ${preset} policy refuses payees under ${c.minTrustScore} (the contract reverts TrustScoreTooLow). Pay only with a separate manual session.`,
    );
    return out;
  }
  if (confidence < c.minConfidence)
    out.push(`Blocked by the ${preset} preset: confidence ${confidence} is under ${c.minConfidence}.`);
  if (score < c.fullTrustScore)
    out.push(
      `Payments to this agent need escrow and are capped at ${reducedPct} % of your per-transaction limit (reduced tier, score under ${c.fullTrustScore}).`,
    );
  else out.push('Payments to this agent use your normal per-transaction and daily limits.');
  if (score < c.approvalBelowScore)
    out.push(`Every payment needs your approval (score under ${c.approvalBelowScore}).`);
  else if (confidence < c.approvalBelowConfidence)
    out.push(
      `Every payment needs your approval while confidence is under ${c.approvalBelowConfidence} (this agent: ${confidence}).`,
    );
  out.push(`The on-chain score must be at most ${Math.round(c.maxScoreAge / 3600)} h old.`);
  return out;
}

export function PolicyImpact({
  score,
  confidence,
  sessionPreset = 'standard',
}: {
  score: number;
  confidence: number;
  sessionPreset?: Exclude<PolicyPreset, 'custom'>;
}) {
  return (
    <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
      {policyImpactSentences(score, confidence, sessionPreset).map((s) => (
        <li key={s}>{s}</li>
      ))}
    </ul>
  );
}
