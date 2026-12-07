/** A JSON Schema rendered read-only as a property tree (type, required, constraints, description). Text only, never HTML. */
import { arr, rec, str } from '../../lib/view.ts';

const CONSTRAINTS = [
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minItems',
  'maxItems',
] as const;

function typeOf(s: Record<string, unknown>): string {
  const t = s.type;
  if (Array.isArray(t)) return t.map(String).join(' | ');
  if (typeof t === 'string') return t === 'array' ? `${typeOf(rec(s.items)) || 'any'}[]` : t;
  if (Array.isArray(s.enum)) return s.enum.map((v) => JSON.stringify(v)).join(' | ');
  if ('const' in s) return JSON.stringify(s.const);
  return '';
}

function Node({ name, schema, required, depth }: { name: string; schema: unknown; required: boolean; depth: number }) {
  const s = rec(schema);
  const props = rec(s.properties ?? rec(s.items).properties);
  const req = new Set(arr(s.required ?? rec(s.items).required).map(String));
  const constraints = CONSTRAINTS.filter((k) => s[k] !== undefined).map((k) => `${k} ${String(s[k])}`);
  return (
    <li className="py-0.5">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="mono text-xs">{name}</span>
        <span className="mono text-xs text-accent">{typeOf(s)}</span>
        {required && <span className="text-[11px] uppercase text-warn">required</span>}
        {constraints.length > 0 && <span className="mono text-[11px] text-muted">{constraints.join(' · ')}</span>}
      </div>
      {str(s.description) && <p className="text-xs text-muted">{str(s.description)}</p>}
      {depth < 6 && Object.keys(props).length > 0 && (
        <ul className="ml-3 border-l border-border pl-3">
          {Object.entries(props).map(([k, v]) => (
            <Node key={k} name={k} schema={v} required={req.has(k)} depth={depth + 1} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function JsonSchemaView({ label, io }: { label: string; io: unknown }) {
  const x = rec(io);
  const schema = x.jsonSchema;
  return (
    <section aria-label={`${label} schema`} data-testid={`schema-${label.toLowerCase()}`}>
      <h3 className="mb-1 text-sm font-medium">
        {label} <span className="mono text-xs text-muted">{str(x.mediaType) ?? 'no media type'}</span>
      </h3>
      {schema && typeof schema === 'object' ? (
        <ul>
          <Node name="(root)" schema={schema} required={false} depth={0} />
        </ul>
      ) : (
        <p className="text-xs text-muted">No JSON Schema published.</p>
      )}
    </section>
  );
}
