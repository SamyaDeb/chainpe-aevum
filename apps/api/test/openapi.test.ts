/**
 * AC "CI checks the spec vs the routes": every Express route in src/routes is an operation of the OpenAPI source
 * (src/openapi/spec.ts) with the same method and path, and vice versa; the rendered openapi.yaml lists the same operations; every
 * $ref resolves; every route that parses a JSON body has a body schema; operationIds are unique; and the committed generated files
 * (openapi.yaml, the SDK and dashboard clients) equal a fresh render (npm run api:check does the same in CI).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildDocument, renderAll } from '../src/openapi/generate.ts';
import { operations, schemas } from '../src/openapi/spec.ts';

const dir = new URL('../src/routes/', import.meta.url);
const root = fileURLToPath(new URL('../../../', import.meta.url));

interface CodeRoute {
  op: string;
  readsBody: boolean;
}

function codeRoutes(): CodeRoute[] {
  const out: CodeRoute[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
    const src = readFileSync(new URL(f, dir), 'utf8');
    const starts = [...src.matchAll(/r\.(get|post|patch|delete)\(\s*'([^']+)'/g)];
    starts.forEach((m, i) => {
      const end = starts[i + 1]?.index ?? src.length;
      const handler = src.slice(m.index, end);
      out.push({
        op: `${m[1]!.toUpperCase()} ${m[2]!.replace(/:(\w+)/g, '{$1}')}`,
        readsBody: /req\.body/.test(handler),
      });
    });
  }
  return out.sort((a, b) => (a.op < b.op ? -1 : 1));
}

function yamlRoutes(): string[] {
  const yaml = readFileSync(new URL('../openapi.yaml', import.meta.url), 'utf8');
  const out: string[] = [];
  let path: string | null = null;
  let inPaths = false;
  for (const line of yaml.split('\n')) {
    if (/^paths:/.test(line)) inPaths = true;
    if (!inPaths) continue;
    const p = /^ {2}(\/\S*):$/.exec(line);
    if (p) path = p[1]!;
    const m = /^ {4}(get|post|patch|delete):$/.exec(line);
    if (m && path) out.push(`${m[1]!.toUpperCase()} ${path}`);
  }
  return out.sort();
}

const specOps = () => operations.map((o) => `${o.method.toUpperCase()} ${o.path}`).sort();

describe('OpenAPI', () => {
  it('routes and the OpenAPI source list the same operations; openapi.yaml renders them all', () => {
    const code = codeRoutes().map((r) => r.op);
    expect(code.length).toBeGreaterThan(45);
    expect(specOps()).toEqual(code);
    expect(yamlRoutes()).toEqual(code);
  });

  it('operationIds are unique, every route that reads a body has a body schema, every 2xx has a response', () => {
    const ids = operations.map((o) => o.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    const byOp = new Map(operations.map((o) => [`${o.method.toUpperCase()} ${o.path}`, o]));
    for (const r of codeRoutes()) {
      const o = byOp.get(r.op)!;
      if (r.readsBody) expect(o.body, `${r.op} parses req.body`).toBeDefined();
      expect(
        Object.keys(o.responses).some((s) => s.startsWith('2')),
        r.op,
      ).toBe(true);
      for (const name of (o.path.match(/\{(\w+)\}/g) ?? []).map((x) => x.slice(1, -1)))
        expect(
          o.path_params?.map((x) => x.name),
          `${r.op} path param ${name}`,
        ).toContain(name);
    }
  });

  it('every $ref resolves to components.schemas', () => {
    const refs = [...JSON.stringify(buildDocument()).matchAll(/"\$ref":"#\/components\/(schemas|responses)\/(\w+)"/g)];
    expect(refs.length).toBeGreaterThan(30);
    for (const [, kind, name] of refs) {
      if (kind === 'schemas') expect(schemas, name).toHaveProperty(name!);
      else expect(name).toBe('Error');
    }
  });

  it('the committed generated files equal a fresh render (openapi.yaml, SDK client, dashboard client)', async () => {
    const files = await renderAll(root);
    for (const [rel, text] of Object.entries(files)) expect(readFileSync(`${root}/${rel}`, 'utf8'), rel).toBe(text);
  });
});
