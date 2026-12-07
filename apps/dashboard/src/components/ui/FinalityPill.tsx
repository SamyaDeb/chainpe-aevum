/** included (grey, k/n confirmations) / confirmed (green) / verified (green + ✓). */
import { useContext } from 'react';
import { NetworkContext } from '../../app/NetworkContext.tsx';
import { Badge } from './Badge.tsx';

export function FinalityPill({
  finality,
  confirmations,
}: {
  finality: string | null | undefined;
  confirmations?: number | null;
}) {
  const need = useContext(NetworkContext)?.cfg.confirmations;
  if (finality === 'verified') return <Badge tone="ok">verified ✓</Badge>;
  if (finality === 'confirmed') return <Badge tone="ok">confirmed</Badge>;
  if (finality === 'included')
    return (
      <Badge tone="neutral">
        included{typeof confirmations === 'number' && need ? ` · ${Math.min(confirmations, need)}/${need}` : ''}
      </Badge>
    );
  return <Badge tone="neutral">{finality ?? 'pending'}</Badge>;
}
