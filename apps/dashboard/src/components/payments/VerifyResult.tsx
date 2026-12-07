/** Field-by-field result of GET /payments/{id}/verify (DB vs chain). */
import { Badge } from '../ui/Badge.tsx';
import { rec, str, bool } from '../../lib/view.ts';
import { shortHash } from '../../lib/format.ts';

export function VerifyResult({ result }: { result: { match: boolean; fields: Record<string, unknown> } }) {
  const fields = Object.entries(result.fields);
  return (
    <div>
      <div className="mb-2" data-testid="verify-match">
        {result.match ? <Badge tone="ok">matches chain ✓</Badge> : <Badge tone="danger">mismatch with chain</Badge>}
      </div>
      <table className="w-full table-fixed text-left text-xs">
        <caption className="sr-only">Payment verification, field by field</caption>
        <thead>
          <tr className="text-muted">
            <th className="w-28 py-1 font-medium">Field</th>
            <th className="py-1 font-medium">Indexed (DB)</th>
            <th className="py-1 font-medium">Chain</th>
            <th className="w-14 py-1 text-right font-medium">OK</th>
          </tr>
        </thead>
        <tbody>
          {fields.map(([name, v]) => {
            const f = rec(v);
            const ok = bool(f.ok) === true;
            const show = (x: unknown) => {
              const s = str(x);
              return s === undefined ? '—' : s.startsWith('0x') && s.length > 20 ? shortHash(s) : s;
            };
            return (
              <tr key={name} className="border-t border-border" data-field={name} data-ok={ok}>
                <td className="py-1">{name}</td>
                <td className="mono truncate py-1" title={str(f.db)}>
                  {show(f.db)}
                </td>
                <td className="mono truncate py-1" title={str(f.chain)}>
                  {show(f.chain)}
                </td>
                <td className={`py-1 text-right ${ok ? 'text-ok' : 'text-danger'}`}>{ok ? '✓' : '✗'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
