/** Indexer env, zod-validated at startup. */
import { z } from 'zod';

export const IndexerEnv = z.object({
  DATABASE_URL: z.string().min(1),
  CHAINPE_NETWORK: z.enum(['aevum-testnet', 'local']).default('aevum-testnet'),
  CHAINPE_CONFIRMATIONS: z
    .string()
    .regex(/^\d{1,4}$/)
    .optional(),
  INDEXER_POLL_MS: z.string().regex(/^\d+$/).default('1000'),
  INDEXER_CHUNK: z.string().regex(/^\d+$/).default('2000'),
  INDEXER_START_BLOCK: z.string().regex(/^\d+$/).optional(),
  PROBE_INTERVAL_S: z.string().regex(/^\d+$/).default('600'),
  /** the API's PUBLIC_BASE_URL: workers read `<base>/v1/evidence/<hash>` documents from the shared store */
  PUBLIC_BASE_URL: z.string().url().optional(),
  LOG_LEVEL: z.string().default('info'),
});
export type IndexerEnv = z.infer<typeof IndexerEnv>;

export function loadEnv(env: NodeJS.ProcessEnv = process.env): IndexerEnv {
  const r = IndexerEnv.safeParse(env);
  if (!r.success) {
    const issues = r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`invalid indexer environment: ${issues}`); // values are never printed
  }
  return r.data;
}
