import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validateDocument, type SchemaName } from '../src/schemas.ts';

// the example documents in fixtures/schema-examples.json validate against the schemas; broken variants fail.
// Placeholders ("0x…", "0x<serviceId>", …) are filled with well-formed values chosen by field name.

const EXAMPLES = JSON.parse(
  readFileSync(new URL('./fixtures/schema-examples.json', import.meta.url), 'utf8'),
) as Record<SchemaName, unknown>;

const ADDRESS = '0x' + 'ab'.repeat(20);
const BYTES32 = '0x' + 'cd'.repeat(32);
const SIGNATURE = '0x' + 'ef'.repeat(65);
const ADDRESS_KEYS = new Set(['validator', 'payTo', 'payer', 'fromAddress', 'toAddress']);

function placeholder(key: string, s: string): string {
  if (!s.includes('0x…') && !s.includes('0x<')) return s;
  if (s.startsWith('eip155:')) return s.replace(/0x(<[^>]*>|…)/, ADDRESS);
  if (s.startsWith('cp:')) return `cp:${BYTES32}`;
  if (key === 'providerSignature') return SIGNATURE;
  return ADDRESS_KEYS.has(key) ? ADDRESS : BYTES32;
}

function fill(v: unknown, key: string): unknown {
  if (typeof v === 'string') return placeholder(key, v);
  if (Array.isArray(v)) return v.map((x) => fill(x, key));
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, fill(x, k)]));
  }
  return v;
}

const clone = <T>(x: T): T => structuredClone(x);
type Doc = Record<string, unknown>;

const examples: Record<SchemaName, Doc> = {
  'agent-registration': fill(EXAMPLES['agent-registration'], '') as Doc,
  'service-metadata': fill(EXAMPLES['service-metadata'], '') as Doc,
  evidence: fill(EXAMPLES.evidence, '') as Doc,
  feedback: fill(EXAMPLES.feedback, '') as Doc,
};

describe('example documents validate', () => {
  for (const [name, doc] of Object.entries(examples) as Array<[SchemaName, Doc]>) {
    it(name, () => {
      expect(validateDocument(name, doc)).toEqual({ ok: true });
    });
  }
});

describe('bad documents fail', () => {
  const bad = (name: SchemaName, mutate: (d: Doc) => void): string[] => {
    const d = clone(examples[name]);
    mutate(d);
    const r = validateDocument(name, d);
    expect(r.ok).toBe(false);
    return r.ok ? [] : r.errors;
  };

  it('agent registration', () => {
    bad('agent-registration', (d) => (d['type'] = 'registration-v0'));
    bad('agent-registration', (d) => delete d['registrations']);
    bad('agent-registration', (d) => ((d['registrations'] as Doc[])[0]!['agentRegistry'] = 'eip155:44005:0x123'));
    bad('agent-registration', (d) => ((d['chainpe'] as Doc)['paymentModes'] = ['stream']));
    bad('agent-registration', (d) => ((d['chainpe'] as Doc)['services'] = ['0x1234']));
    expect(bad('agent-registration', (d) => ((d['chainpe'] as Doc)['extra'] = 1)).join()).toMatch(/additional/);
  });

  it('service metadata', () => {
    bad('service-metadata', (d) => ((d['pricing'] as Doc)['amountAtomic'] = '0.5')); // no decimals: atomic units only
    bad('service-metadata', (d) => ((d['pricing'] as Doc)['amountAtomic'] = 500000)); // a string, never a JSON number
    bad('service-metadata', (d) => ((d['pricing'] as Doc)['amountAtomic'] = '0'));
    bad('service-metadata', (d) => (d['name'] = 'Research Agent'));
    bad('service-metadata', (d) => (d['paymentModes'] = []));
    bad('service-metadata', (d) => (d['validator'] = '0xnothex'));
    bad('service-metadata', (d) => ((d['sla'] as Doc)['completionWindowS'] = 30));
    bad('service-metadata', (d) => (d['schema'] = 'chainpe.service.v2'));
  });

  it('service metadata: no validator is fine', () => {
    const d = clone(examples['service-metadata']);
    d['validator'] = null;
    expect(validateDocument('service-metadata', d).ok).toBe(true);
    delete d['validator'];
    expect(validateDocument('service-metadata', d).ok).toBe(true);
  });

  it('evidence', () => {
    bad('evidence', (d) => delete d['outputHash']);
    bad('evidence', (d) => (d['paymentId'] = '0x12'));
    bad('evidence', (d) => (d['startedAt'] = 'yesterday'));
    bad('evidence', (d) => (d['providerSignature'] = '0x' + '00'.repeat(64)));
    bad('evidence', (d) => (d['outputUri'] = 'http://insecure.example/out.json'));
    bad('evidence', (d) => (d['providerAgentId'] = 0));
    bad('evidence', (d) => (d['unexpected'] = true));
  });

  it('feedback', () => {
    bad('feedback', (d) => (d['value'] = 101));
    bad('feedback', (d) => (d['value'] = 87.5));
    bad('feedback', (d) => (d['valueDecimals'] = 2));
    bad('feedback', (d) => (d['tag2'] = 'cp:0x1234'));
    bad('feedback', (d) => ((d['proofOfPayment'] as Doc)['chainId'] = 44005));
    bad('feedback', (d) => ((d['chainpe'] as Doc)['evidenceLevel'] = 5));
    bad('feedback', (d) => delete d['clientAddress']);
  });

  it('rejects non-objects without throwing', () => {
    for (const name of Object.keys(examples) as SchemaName[]) {
      expect(validateDocument(name, null).ok).toBe(false);
      expect(validateDocument(name, '{}').ok).toBe(false);
    }
  });

  it('unknown schema name throws', () => {
    expect(() => validateDocument('nope' as SchemaName, {})).toThrow(/unknown schema/);
  });
});
