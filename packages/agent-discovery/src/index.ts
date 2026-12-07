/**
 * Marketplace ranking. Pure and deterministic:
 *   rank = 0.55·score/100 + 0.15·confidence/100 + 0.15·relevance + 0.10·availability + 0.05·priceFit
 * relevance = ts_rank normalised to 0..1 (by the best match in the result set); availability = 24 h probe success rate (unknown → 0.5);
 * priceFit = 1 − min(1, price / maxPrice) when the buyer gives maxPrice, else 0.5 (computed on bigint, no float on amounts).
 * Ties break on serviceId (ascending). Agents with a CRITICAL flag are hidden unless `includeCritical`.
 * Agents without a trust score yet (before M4) rank with score 0 / confidence 0.
 */

export const WEIGHTS = { score: 0.55, confidence: 0.15, relevance: 0.15, availability: 0.1, priceFit: 0.05 } as const;

export type Severity = 'info' | 'medium' | 'high' | 'critical';

export interface Candidate {
  serviceId: string; // 0x… bytes32, lower-case
  priceAtomic: bigint;
  score: number | null; // 0..100
  confidence: number | null; // 0..100
  /** raw ts_rank (any scale) or null when there is no text query */
  textRank: number | null;
  availability24h: number | null; // 0..1
  flags: Array<{ code: string; severity: Severity }>;
}

export interface RankOptions {
  maxPriceAtomic?: bigint;
  includeCritical?: boolean;
}

export interface Ranked<C extends Candidate> {
  candidate: C;
  rank: number;
  rankFactors: { score: number; confidence: number; relevance: number; availability: number; priceFit: number };
}

/** 1 − min(1, price / max) with 6-digit precision, from bigints. */
export function priceFit(price: bigint, max: bigint | undefined): number {
  if (max === undefined) return 0.5;
  if (max <= 0n || price >= max) return 0;
  const ppm = ((max - price) * 1_000_000n) / max;
  return parseInt(ppm.toString(), 10) / 1_000_000;
}

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

export function rankServices<C extends Candidate>(candidates: readonly C[], opts: RankOptions = {}): Array<Ranked<C>> {
  const visible = candidates.filter((c) => opts.includeCritical || !c.flags.some((f) => f.severity === 'critical'));
  const best = Math.max(0, ...visible.map((c) => c.textRank ?? 0));
  const ranked = visible.map((c) => {
    const f = {
      score: clamp01((c.score ?? 0) / 100),
      confidence: clamp01((c.confidence ?? 0) / 100),
      relevance: c.textRank === null ? 0 : best > 0 ? clamp01(c.textRank / best) : 0,
      availability: c.availability24h === null ? 0.5 : clamp01(c.availability24h),
      priceFit: priceFit(c.priceAtomic, opts.maxPriceAtomic),
    };
    const rank =
      WEIGHTS.score * f.score +
      WEIGHTS.confidence * f.confidence +
      WEIGHTS.relevance * f.relevance +
      WEIGHTS.availability * f.availability +
      WEIGHTS.priceFit * f.priceFit;
    return {
      candidate: c,
      rank: round6(rank),
      rankFactors: {
        score: round6(f.score),
        confidence: round6(f.confidence),
        relevance: round6(f.relevance),
        availability: round6(f.availability),
        priceFit: round6(f.priceFit),
      },
    };
  });
  ranked.sort(
    (a, b) =>
      b.rank - a.rank ||
      (a.candidate.serviceId < b.candidate.serviceId ? -1 : a.candidate.serviceId > b.candidate.serviceId ? 1 : 0),
  );
  return ranked;
}
