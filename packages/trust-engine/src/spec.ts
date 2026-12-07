/**
 * Model spec. Every constant of a model version lives in models/v<N>.json (v1 is frozen; v2 =).
 * specHash = keccak256(canonical JSON: sorted keys, no whitespace); it is registered on-chain as `modelVersion = 1`
 * (TrustScoreRegistry.registerModel). The engine refuses a spec whose hash is not the registered one.
 */
import type { Hex } from 'viem';
import v1 from '../models/v1.json' with { type: 'json' };
import v2 from '../models/v2.json' with { type: 'json' };
import { hashCanonical } from './canonical.ts';

type V1 = typeof v1;
/** v1's shape plus the v2-only knobs (absent in v1, so the v1 code paths stay exactly as they were). */
export type ModelSpec = Omit<V1, 'clustering' | 'flags'> & {
  clustering: V1['clustering'] & {
    /** agentless payer addresses are graph nodes (clustering + SYBIL_CLUSTER inside share) */
    addressNodes?: boolean;
    /** follow FUNDED edges up to this many hops to a root funder (0/absent = off) */
    rootFunderMaxHops?: number;
  };
  flags: V1['flags'] & {
    /** cluster membership alone (size ≥ minSize, agents + address nodes) */
    COMMON_CONTROL?: { bit: number; severity: string; minSize: number };
  };
};
export type FlagCode = keyof ModelSpec['flags'];
export type Severity = 'info' | 'medium' | 'high' | 'critical';
export type Component = 'S' | 'F' | 'P' | 'H' | 'D' | 'V' | 'X';

/** Hashes registered on-chain (TrustScoreRegistry.modelSpecHash). Pinned by test/spec.test.ts. */
export const REGISTERED_SPEC_HASHES: Readonly<Record<number, Hex>> = {
  1: '0x432c6a31c84554f5cd84764beb3f971b25246697eb40086e92bc1be1bcf3e4cf',
  2: '0x5b0f9e9f4b08ef8c4b5ccd4fd62bfac50cd5f472e1eebbf5aaccd05b691ef25c', // models/v2.json
};

export const MODEL_V1: ModelSpec = v1;
export const MODEL_V2: ModelSpec = v2;
/** Every model version this engine can run, by modelVersion. */
export const MODELS: Readonly<Record<number, ModelSpec>> = { 1: MODEL_V1, 2: MODEL_V2 };

export const specHash = (spec: ModelSpec): Hex => hashCanonical(spec);

const verified = new WeakSet<object>();

/** Throws unless keccak256(canonical(spec)) equals the registered hash of spec.modelVersion. */
export function assertRegisteredSpec(spec: ModelSpec): void {
  if (verified.has(spec)) return;
  const want = REGISTERED_SPEC_HASHES[spec.modelVersion];
  if (!want) throw new Error(`trust-engine: model version ${spec.modelVersion} is not registered`);
  const got = specHash(spec);
  if (got !== want)
    throw new Error(`trust-engine: spec hash ${got} != registered ${want} for model v${spec.modelVersion}`);
  verified.add(spec);
}

/** Every flag code any model knows (v2 ⊇ v1). */
export const FLAG_CODES = Object.keys(v2.flags) as FlagCode[];
