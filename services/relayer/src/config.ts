/** Relayer env. RELAYER_PRIVATE_KEY is read once and never logged or echoed. */
import { z } from 'zod';

export const RelayerEnv = z.object({
  DATABASE_URL: z.string().min(1),
  CHAINPE_NETWORK: z.enum(['aevum-testnet', 'local']).default('aevum-testnet'),
  RELAYER_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'must be 0x + 64 hex'),
  RELAYER_MIN_GAS_BALANCE: z
    .string()
    .regex(/^\d+(\.\d{1,18})?$/)
    .default('2'),
  RELAYER_TX_TYPE: z.enum(['eip1559', 'legacy']).default('eip1559'),
  KEEPER_INTERVAL_S: z.string().regex(/^\d+$/).default('30'),
  RELAYER_POLL_MS: z.string().regex(/^\d+$/).default('2000'),
  /** kill switch: 1 = settle x402 payments (the API needs the same setting) */
  X402_ENABLED: z.enum(['0', '1']).default('0'),
  RELAYER_STUCK_S: z.string().regex(/^\d+$/).default('30'),
});
export type RelayerEnv = z.infer<typeof RelayerEnv>;

export function loadEnv(env: NodeJS.ProcessEnv = process.env): RelayerEnv {
  const r = RelayerEnv.safeParse(env);
  if (!r.success)
    throw new Error(`invalid relayer environment: ${r.error.issues.map((i) => i.path.join('.')).join(', ')}`);
  return r.data;
}
