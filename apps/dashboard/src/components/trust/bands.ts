/** Trust bands: colour is never the only signal, every band has a text label. */
export type Band = 'normal' | 'moderate' | 'low' | 'restricted';

export const BANDS: Record<Band, { label: string; min: number; cssVar: string }> = {
  normal: { label: 'Normal', min: 80, cssVar: '--band-normal' },
  moderate: { label: 'Moderate', min: 60, cssVar: '--band-moderate' },
  low: { label: 'Low', min: 40, cssVar: '--band-low' },
  restricted: { label: 'Restricted', min: 0, cssVar: '--band-restricted' },
};

export function asBand(b: string | null | undefined): Band | null {
  return b === 'normal' || b === 'moderate' || b === 'low' || b === 'restricted' ? b : null;
}

export function bandFor(score: number): Band {
  return score >= 80 ? 'normal' : score >= 60 ? 'moderate' : score >= 40 ? 'low' : 'restricted';
}

export const bandColor = (b: string | null | undefined) => {
  const band = asBand(b);
  return band ? `rgb(var(${BANDS[band].cssVar}))` : 'rgb(var(--muted))';
};
export const bandLabel = (b: string | null | undefined) => {
  const band = asBand(b);
  return band ? BANDS[band].label : 'Unscored';
};

/** Trust components (API explain.ts COMPONENT_NAMES), in report order. */
export const COMPONENTS = ['S', 'F', 'P', 'H', 'D', 'V', 'X'] as const;
export type ComponentKey = (typeof COMPONENTS)[number];
export const COMPONENT_LABEL: Record<ComponentKey, string> = {
  S: 'Service success',
  F: 'Feedback quality',
  P: 'Payment reliability',
  H: 'Agent history',
  D: 'Counterparty diversity',
  V: 'Validation quality',
  X: 'Dispute history',
};
/** Segment colours for the contribution bar (accent tints; each segment is also labelled). */
export const COMPONENT_COLOR: Record<ComponentKey, string> = {
  S: '#7C9CFF',
  F: '#9DB4FF',
  P: '#5B7DE8',
  H: '#B9C9FF',
  D: '#4A66C4',
  V: '#D3DDFF',
  X: '#3A519C',
};
