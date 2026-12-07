/**
 * JSON Schema validation for the off-chain documents ChainPe reads and writes.
 * Schemas live in packages/shared/schemas/ (draft 2020-12) and are validated with Ajv (pinned).
 */
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import { createRequire } from 'node:module';
import agentRegistration from '../schemas/agent-registration.schema.json' with { type: 'json' };
import evidence from '../schemas/evidence.schema.json' with { type: 'json' };
import feedback from '../schemas/feedback.schema.json' with { type: 'json' };
import serviceMetadata from '../schemas/service-metadata.schema.json' with { type: 'json' };

export const SCHEMAS = {
  'agent-registration': agentRegistration,
  'service-metadata': serviceMetadata,
  evidence,
  feedback,
} as const;

export type SchemaName = keyof typeof SCHEMAS;

export type SchemaResult = { ok: true } | { ok: false; errors: string[] };

// ajv-formats is CommonJS and its typings declare an ESM default export that NodeNext resolves to the module object.
// Loading it with require gives the plugin function itself, without an interop guess.
const addFormats = createRequire(import.meta.url)('ajv-formats') as (ajv: Ajv2020) => Ajv2020;

let compiled: Map<SchemaName, ValidateFunction> | undefined;

function validators(): Map<SchemaName, ValidateFunction> {
  if (!compiled) {
    const ajv = new Ajv2020({ allErrors: true, strict: true });
    addFormats(ajv);
    compiled = new Map(
      (Object.keys(SCHEMAS) as SchemaName[]).map((name) => [name, ajv.compile(SCHEMAS[name])] as const),
    );
  }
  return compiled;
}

function describe(e: ErrorObject): string {
  return `${e.instancePath} ${e.message}`.trim();
}

/** Validate `data` against one of the ChainPe schemas. Never throws for bad data. */
export function validateDocument(name: SchemaName, data: unknown): SchemaResult {
  const validate = validators().get(name);
  if (!validate) throw new Error(`unknown schema ${String(name)}`);
  if (validate(data)) return { ok: true };
  return { ok: false, errors: validate.errors!.map(describe) };
}

/** Largest service-declared JSON Schema the validator compiles (bytes of JSON.stringify). Bigger → the check fails. */
export const MAX_SERVICE_SCHEMA_BYTES = 32_768;

/**
 * Validate `data` against a schema that a SERVICE declared in its metadata (`output.jsonSchema`; the ChainPe validator's `schema`
 * check). The schema is third-party input: non-strict Ajv (unknown keywords ignored), size-capped,
 * compiled per call (no cache keyed by attacker data), and a schema that does not compile is reported, never thrown.
 */
export function validateWithSchema(schema: unknown, data: unknown): SchemaResult {
  if (schema === null || typeof schema !== 'object') return { ok: false, errors: ['declared schema is not an object'] };
  const text = JSON.stringify(schema);
  if (new TextEncoder().encode(text).length > MAX_SERVICE_SCHEMA_BYTES)
    return { ok: false, errors: [`declared schema larger than ${MAX_SERVICE_SCHEMA_BYTES} bytes`] };
  let validate: ValidateFunction;
  try {
    const ajv = new Ajv2020({ allErrors: false, strict: false, validateFormats: true });
    addFormats(ajv);
    validate = ajv.compile(JSON.parse(text) as object);
  } catch (e) {
    return { ok: false, errors: [`declared schema does not compile: ${e instanceof Error ? e.message : String(e)}`] };
  }
  if (validate(data)) return { ok: true };
  return { ok: false, errors: (validate.errors ?? []).slice(0, 10).map(describe) };
}
