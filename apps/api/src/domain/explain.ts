/**
 * Trust explanations (TR-02): one plain sentence per component and per
 * risk flag, built only from the stored computation (trust_score_history.top_factors) and the flag evidence. Pure functions.
 */

export type ComponentKey = 'S' | 'F' | 'P' | 'H' | 'D' | 'V' | 'X';
export const COMPONENTS: ComponentKey[] = ['S', 'F', 'P', 'H', 'D', 'V', 'X'];
export const COMPONENT_NAMES: Record<ComponentKey, string> = {
  S: 'Service success',
  F: 'Feedback quality',
  P: 'Payment reliability',
  H: 'Agent history',
  D: 'Counterparty diversity',
  V: 'Validation quality',
  X: 'Dispute history',
};

export interface StoredComponent {
  value: number;
  weight: number;
  n?: number;
  effectiveWeight?: number;
  detail?: Record<string, number>;
  top?: Array<{ kind: string; id: string; weight: number; x: number; contribution: number }>;
}

const f2 = (x: number) => x.toFixed(2);
const pct = (x: number) => `${Math.round(x * 100)} %`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pts = (c: StoredComponent) => c.weight * 100 * (c.value - 0.5);
const signed = (x: number) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(1)}`;
const agentRef = (id: unknown) => `#${String(id)}`;

/** One sentence per component. */
export function componentSentence(k: ComponentKey, c: StoredComponent): string {
  const n = c.n ?? 0;
  const pos = c.detail?.positive ?? 0;
  const neg = c.detail?.negative ?? 0;
  const head = `${COMPONENT_NAMES[k]} ${f2(c.value)} (${signed(pts(c))} points vs. neutral)`;
  switch (k) {
    case 'S':
      return n === 0
        ? `${COMPONENT_NAMES.S} stays at the neutral 0.50: no finished jobs as a provider yet.`
        : `${head}: ${plural(n, 'finished job')} as a provider, ${pos} delivered and ${neg} failed, cancelled or refunded.`;
    case 'F':
      return n === 0
        ? `${COMPONENT_NAMES.F} stays at the neutral 0.50: no counted feedback yet (only ratings linked to a paid, finished job count).`
        : `${head}: ${plural(n, 'counted rating')}, weighted average ${Math.round((c.detail?.mean ?? 0.5) * 100)}/100; ratings from new or low-confidence clients count less.`;
    case 'P':
      return n === 0
        ? `${COMPONENT_NAMES.P} stays at the neutral 0.50: no payments yet.`
        : `${head}: ${plural(pos, 'payment')} settled or released cleanly${neg ? `, ${neg} failed for a reason on this agent's side` : ''}.`;
    case 'H': {
      const d = c.detail ?? {};
      return `${head}: registered ${Math.floor(d.ageDays ?? 0)} days ago, about ${f2(c.effectiveWeight ?? 0)} effective jobs of activity${d.domainVerified ? ', domain verified' : ''}.`;
    }
    case 'D': {
      const d = c.detail ?? {};
      return (d.clusters ?? 0) === 0
        ? `${COMPONENT_NAMES.D} stays at the neutral 0.50: no counterparties in the last 90 days.`
        : `${head}: ${plural(d.clusters ?? 0, 'distinct counterparty', 'distinct counterparties')} in the last 90 days (${f2(d.nEff ?? 0)} effective).`;
    }
    case 'V':
      return n === 0
        ? `${COMPONENT_NAMES.V} stays at the neutral 0.50: no independent validations yet, which limits the score.`
        : `${head}: ${plural(n, 'validation response')}, weighted average ${Math.round((c.detail?.mean ?? 0.5) * 100)}/100 (validators in the provider's own cluster count 0).`;
    case 'X':
      return neg === 0
        ? `${COMPONENT_NAMES.X} ${f2(c.value)}: no lost or open disputes across ${plural(n, 'job')}.`
        : `${head}: ${plural(neg, 'lost or open dispute')} across ${plural(n, 'job')}.`;
  }
}

/** One sentence per risk flag, from its evidence (SYBIL doc §5 style). */
export function flagSentence(code: string, ev: Record<string, unknown>, subject: string): string {
  const e = ev as Record<string, number | string | unknown[] | undefined>;
  switch (code) {
    case 'SYBIL_CLUSTER':
      return `Agent ${agentRef(subject)} is in a cluster of ${e.size} agents that share funding or owner signals, and ${pct(num(e.insideShare))} of its counterparty weight is inside that cluster. Jobs and ratings within the cluster are not counted.`;
    case 'RECIPROCAL_FEEDBACK':
      return `Agent ${agentRef(e.a)} and ${agentRef(e.b)} rated each other ${e.aToB} and ${e.bToA} within ${e.hoursApart} hours, and ${pct(Math.max(num(e.mutualShareA), num(e.mutualShareB)))} of their jobs are with each other. Their ratings of each other are not counted.`;
    case 'CIRCULAR_FLOW': {
      const path = Array.isArray(e.path) ? (e.path as unknown[]).map(agentRef).join(' → ') : '';
      return `Agent ${agentRef(subject)} is on a payment cycle ${path} → ${Array.isArray(e.path) ? agentRef((e.path as unknown[])[0]) : ''} that closed within ${Math.round(num(e.spanSeconds) / 60)} minutes with amounts within ±10 %. Feedback along the cycle counts at 25 % and the cycle's jobs at 25 %.`;
    }
    case 'COLLUSION_RING':
      return `Agent ${agentRef(subject)} belongs to a dense group of ${Array.isArray(e.nodes) ? e.nodes.length : '?'} agents or clusters (edge density ${e.density}, ${e.internalWeight} interactions inside vs. ${e.externalWeight} outside) where money flows in a circle. The score is capped at 39.`;
    case 'HIGH_FAILURE_RATE':
      return `${e.failed} of the last ${e.total} jobs in 7 days failed. The score is capped at 59 until the rate improves.`;
    case 'DISPUTE_SPIKE':
      return `Lost ${e.lost} disputes in the last 30 days. The score is capped at 59.`;
    case 'NEW_AGENT':
      return `Registered ${Math.floor(num(e.ageDays))} days ago (new agent; no effect on the score).`;
    case 'LOW_DIVERSITY':
      return `${e.jobs} jobs but only ${f2(num(e.nEff))} effective counterparties in the last 90 days (information only).`;
    case 'WASH_PATTERN':
      return `${e.jobs} jobs with the same counterparty within 24 hours at the service's minimum price, each confirmed within 60 seconds. The score is capped at 59.`;
    case 'ENDPOINT_DOWN':
      return `The service endpoints answered ${pct(num(e.availability24h))} of probes in the last 24 hours (below 80 %): −5 points.`;
    case 'UNVERIFIED_WALLET':
      return `No agentWallet is set, so this agent cannot receive payments yet (information only).`;
    case 'FEEDBACK_BURST':
      return `${e.count} ratings arrived within one hour from clients with confidence below 20: −5 points.`;
    case 'COMMON_CONTROL':
      return `Agent ${agentRef(subject)} belongs to a group of ${e.size} identities that look commonly controlled (shared funding root, owners, wallets or hosts, and payments between them): −5 points. Their activity with each other is not independent evidence.`;
    default:
      return `${code} (see evidence).`;
  }
}

/** numbers from JSON evidence (already numbers; strings from numeric columns parse without Number()). */
function num(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) return parseFloatLite(v);
  return 0;
}
function parseFloatLite(s: string): number {
  const neg = s.startsWith('-');
  const [i, f = ''] = (neg ? s.slice(1) : s).split('.');
  const v = parseInt(i!, 10) + (f ? parseInt(f.slice(0, 9), 10) / 10 ** Math.min(9, f.length) : 0);
  return neg ? -v : v;
}

export interface TopFactor {
  sentence: string;
  effect: '+' | '−';
  points: number;
}

const KIND_WORD: Record<string, string> = {
  service_request: 'job',
  feedback: 'rating',
  validation: 'validation',
  payment: 'payment',
  dispute: 'dispute',
};

/** The strongest single events across the linear components. */
export function topFactors(components: Record<string, StoredComponent>, limit = 5): TopFactor[] {
  const all: Array<{ k: ComponentKey; e: NonNullable<StoredComponent['top']>[number] }> = [];
  for (const k of COMPONENTS) for (const e of components[k]?.top ?? []) all.push({ k, e });
  all.sort((a, b) => Math.abs(b.e.contribution) - Math.abs(a.e.contribution) || (a.e.id < b.e.id ? -1 : 1));
  return all.slice(0, limit).map(({ k, e }) => ({
    sentence: `${KIND_WORD[e.kind] ?? e.kind} ${e.id.slice(0, 10)}… (${e.x >= 0.5 ? 'good' : 'bad'} outcome) moved ${COMPONENT_NAMES[k].toLowerCase()} by ${signed(e.contribution)} points`,
    effect: e.contribution >= 0 ? '+' : '−',
    points: Math.round(e.contribution * 100) / 100,
  }));
}

/** One-line summary: the strongest and the weakest component. */
export function summary(components: Record<string, StoredComponent>, flags: Array<{ severity: string }>): string {
  const ks = COMPONENTS.filter((k) => components[k]);
  if (ks.length === 0) return 'Not scored yet.';
  const best = [...ks].sort((a, b) => pts(components[b]!) - pts(components[a]!))[0]!;
  const worst = [...ks].sort((a, b) => pts(components[a]!) - pts(components[b]!))[0]!;
  const capped = flags.some((f) => f.severity === 'critical' || f.severity === 'high');
  return `Strongest: ${COMPONENT_NAMES[best].toLowerCase()} (${f2(components[best]!.value)}); weakest: ${COMPONENT_NAMES[worst].toLowerCase()} (${f2(components[worst]!.value)}).${capped ? ' A high-severity flag caps the score.' : ''}`;
}
