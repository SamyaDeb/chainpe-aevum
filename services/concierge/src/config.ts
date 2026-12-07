/** Concierge env, zod-validated; values are never printed. */
import { z } from 'zod';

const int = (d: string) => z.string().regex(/^\d+$/).default(d);

export const ConciergeEnv = z.object({
  CHAINPE_NETWORK: z.enum(['aevum-testnet', 'local']).default('aevum-testnet'),
  /** the ChainPe API the tools call (quotes, discovery, relayer) */
  CHAINPE_API_URL: z.string().url(),
  /** an API key with read + intents:write scopes, minted by the mandate owner (SIWE → POST /keys) */
  CHAINPE_API_KEY: z.string().min(1).optional(),
  CHAINPE_HOME: z.string().optional(),
  /** keystore passphrase for both session keys */
  CHAINPE_KEY_PASSPHRASE: z.string().min(1),
  /** the demo mandate's session key (name in $CHAINPE_HOME/keys) */
  CONCIERGE_SESSION_KEY: z.string().min(1),
  /** the attack-mode session key (separate session, tiny caps); attack mode is off without it */
  CONCIERGE_ATTACK_SESSION_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  CONCIERGE_MODEL: z.string().default('claude-sonnet-5-5'),
  PORT: int('8096'),
  HOST: z.string().default('127.0.0.1'),
  CORS_ORIGINS: z.string().default(''),
  /** asks per IP per 10 minutes */
  CONCIERGE_ASKS_PER_IP: int('3'),
  /** asks per UTC day, all visitors; after it the route answers "demo paused for today" without calling the model */
  CONCIERGE_DAILY_ASKS: int('200'),
  LOG_LEVEL: z.string().default('info'),
});
export type ConciergeEnv = z.infer<typeof ConciergeEnv>;

export function loadEnv(env: NodeJS.ProcessEnv = process.env): ConciergeEnv {
  const r = ConciergeEnv.safeParse(env);
  if (!r.success)
    throw new Error(
      `invalid Concierge environment: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  return r.data;
}
