/** API env, zod-validated; the process refuses to start on a bad value (values never printed). */
import { z } from 'zod';

const int = (d: string) => z.string().regex(/^\d+$/).default(d);

export const ApiEnv = z.object({
  DATABASE_URL: z.string().min(1),
  CHAINPE_NETWORK: z.enum(['aevum-testnet', 'local']).default('aevum-testnet'),
  PORT: int('8080'),
  PUBLIC_BASE_URL: z.string().url().default('http://127.0.0.1:8080'),
  SIWE_DOMAIN: z.string().min(1).default('localhost'),
  CORS_ORIGINS: z.string().default(''),
  SESSION_SECRET: z.string().min(32),
  RATE_LIMIT_PUBLIC_PER_MIN: int('120'),
  PAYMENTS_DISABLED: z.enum(['0', '1']).default('0'),
  METADATA_MAX_BYTES: int('262144'),
  IPFS_GATEWAY: z.string().url().default('https://ipfs.io/ipfs/'),
  INDEXER_MAX_LAG_BLOCKS: int('3'),
  LOG_LEVEL: z.string().default('info'),
  // M4: the same trust deployment config as services/trust-scoring, so /trust/{id}/evidence recomputes the same tree
  TRUST_NEUTRAL_FUNDERS: z.string().default(''),
  TRUST_SHARED_HOST_SUFFIXES: z
    .string()
    .default('vercel.app,railway.app,netlify.app,onrender.com,fly.dev,github.io,pages.dev'),
  TRUST_VALIDATORS: z.string().default(''),
  // kill switch (the relayer needs the same setting); how long POST /x402/settle waits, from the start of the request; and how
  // many settlements the relayer pays gas for per 24 h: in total, per payer, per seller (payTo)
  X402_ENABLED: z.enum(['0', '1']).default('0'),
  X402_SETTLE_WAIT_S: int('25'),
  X402_DAILY_SETTLEMENTS: int('500'),
  X402_DAILY_PER_PAYER: int('50'),
  X402_DAILY_PER_PAYEE: int('100'),
});
export type ApiEnv = z.infer<typeof ApiEnv>;

export function loadEnv(env: NodeJS.ProcessEnv = process.env): ApiEnv {
  const r = ApiEnv.safeParse(env);
  if (!r.success) {
    throw new Error(
      `invalid API environment: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  return r.data;
}
