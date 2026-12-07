/**
 * Trust-scoring env. SCORER_PRIVATE_KEY is a separate key from the relayer and admin
 * keys; it is read once into a viem account and never logged or echoed. Without it the worker scores but does not commit.
 */
import { z } from 'zod';
import type { TrustConfig } from '@chainpe-aevum/trust-engine';

const addrList = z
  .string()
  .default('')
  .transform((s) =>
    s
      .split(',')
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean),
  )
  .pipe(z.array(z.string().regex(/^0x[0-9a-f]{40}$/)));

export const TrustEnv = z.object({
  DATABASE_URL: z.string().min(1),
  CHAINPE_NETWORK: z.enum(['aevum-testnet', 'local']).default('aevum-testnet'),
  SCORER_PRIVATE_KEY: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/, 'must be 0x + 64 hex')
    .optional(),
  /** 15 min by default; 60 s in the demo config */
  TRUST_COMMIT_CADENCE_S: z.string().regex(/^\d+$/).default('900'),
  TRUST_COMMIT_MIN_TX_INTERVAL_S: z.string().regex(/^\d+$/).default('60'),
  TRUST_DEBOUNCE_MS: z.string().regex(/^\d+$/).default('2000'),
  TRUST_GRAPH_INTERVAL_S: z.string().regex(/^\d+$/).default('600'),
  /** trust.neutralFunders: faucets / bridges that never make a FUNDED edge */
  TRUST_NEUTRAL_FUNDERS: addrList,
  TRUST_SHARED_HOST_SUFFIXES: z
    .string()
    .default('vercel.app,railway.app,netlify.app,onrender.com,fly.dev,github.io,pages.dev'),
  /** trust.validators: the ChainPe validator allowlist (cv = 1.0) */
  TRUST_VALIDATORS: addrList,
  /** pin a model version (it must be registered on-chain with the local spec hash); unset = the newest registered one */
  TRUST_MODEL_VERSION: z.string().regex(/^\d+$/).optional(),
});
export type TrustEnv = z.infer<typeof TrustEnv>;

export function loadEnv(env: NodeJS.ProcessEnv = process.env): TrustEnv {
  const r = TrustEnv.safeParse(env);
  if (!r.success)
    throw new Error(`invalid trust-scoring environment: ${r.error.issues.map((i) => i.path.join('.')).join(', ')}`);
  return r.data;
}

export function trustConfig(env: TrustEnv, defaults: { neutralFunders: string[] }): TrustConfig {
  return {
    neutralFunders: [
      ...new Set([...defaults.neutralFunders, ...env.TRUST_NEUTRAL_FUNDERS].map((a) => a.toLowerCase())),
    ].sort(),
    sharedHostSuffixes: env.TRUST_SHARED_HOST_SUFFIXES.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    chainpeValidators: env.TRUST_VALIDATORS,
  };
}

/**
 * Validator env. VALIDATOR_PRIVATE_KEY is its own key (not the relayer, scorer, arbiter
 * or admin key: checked at startup by ValidatorService.assertSeparateKey); read once into a viem account, never logged or echoed.
 */
export const ValidatorEnv = z
  .object({
    DATABASE_URL: z.string().min(1),
    CHAINPE_NETWORK: z.enum(['aevum-testnet', 'local']).default('aevum-testnet'),
    VALIDATOR_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'must be 0x + 64 hex'),
    /** the API's PUBLIC_BASE_URL: reports are served at <base>/v1/evidence/<responseHash> */
    VALIDATOR_REPORT_BASE_URL: z.string().regex(/^https?:\/\/[^\s]+$/, 'must be an http(s) URL'),
    VALIDATOR_POLL_MS: z.string().regex(/^\d+$/).default('5000'),
    VALIDATOR_MAX_ATTEMPTS: z
      .string()
      .regex(/^[1-9]\d*$/)
      .default('5'),
  })
  .refine((e) => e.CHAINPE_NETWORK === 'local' || e.VALIDATOR_REPORT_BASE_URL.startsWith('https://'), {
    path: ['VALIDATOR_REPORT_BASE_URL'],
    message: 'must be https outside the local network',
  });
export type ValidatorEnv = z.infer<typeof ValidatorEnv>;

export function loadValidatorEnv(env: NodeJS.ProcessEnv = process.env): ValidatorEnv {
  const r = ValidatorEnv.safeParse(env);
  if (!r.success)
    throw new Error(`invalid validator environment: ${r.error.issues.map((i) => i.path.join('.')).join(', ')}`);
  return r.data;
}
