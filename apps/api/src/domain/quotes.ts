/** service → quote (POST /services/{id}/requests): mode choice, price, windows. Pure. */
import { ApiError } from '../errors.ts';

export interface ServiceRow {
  service_id: string;
  agent_id: string;
  pay_to: string;
  price_atomic: string;
  modes: number;
  active: boolean;
  completion_window_s: number;
  review_window_s: number;
  required_validator: string | null;
  endpoint: string;
}

export const MODE_BITS = { direct: 1, escrow: 2 } as const;

export function acceptedModes(modes: number): Array<'direct' | 'escrow'> {
  return (['escrow', 'direct'] as const).filter((m) => (modes & MODE_BITS[m]) !== 0);
}

/** Escrow is the default when the service accepts it (consumer protection); an explicit mode must be accepted. */
export function chooseMode(modes: number, requested?: 'direct' | 'escrow'): 'direct' | 'escrow' {
  const ok = acceptedModes(modes);
  if (requested) {
    if (!ok.includes(requested))
      throw new ApiError('MODE_NOT_ACCEPTED', `the service does not accept ${requested} payments`, { accepted: ok });
    return requested;
  }
  if (ok.length === 0) throw new ApiError('MODE_NOT_ACCEPTED', 'the service accepts no payment mode');
  return ok[0]!;
}

export function quote(s: ServiceRow, requested?: 'direct' | 'escrow') {
  if (!s.active) throw new ApiError('SERVICE_INACTIVE', 'the service is paused');
  const mode = chooseMode(s.modes, requested);
  return {
    amountAtomic: s.price_atomic,
    mode,
    payTo: s.pay_to,
    completionWindowS: s.completion_window_s,
    reviewWindowS: s.review_window_s,
    validator: s.required_validator,
  };
}
