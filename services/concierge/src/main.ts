/**
 * Concierge process: env → two session keys (demo + attack) from the encrypted CLI keystore → startup guard → listen.
 * Never loads an owner key. Without ANTHROPIC_API_KEY the scripted agent answers (the UI says so).
 */
import { ChainPe } from '@chainpe-aevum/sdk';
import { guardSession, loadSessionKey, type ToolContext } from '@chainpe-aevum/mcp';
import { createApp } from './app.ts';
import { loadEnv } from './config.ts';
import { ClaudeModel, ScriptedModel } from './model.ts';

const env = loadEnv();
const cp = await new ChainPe({
  network: env.CHAINPE_NETWORK,
  apiUrl: env.CHAINPE_API_URL,
  ...(env.CHAINPE_API_KEY ? { apiKey: env.CHAINPE_API_KEY } : {}),
  submit: 'relayer',
}).init();
const keyEnv = {
  CHAINPE_KEY_PASSPHRASE: env.CHAINPE_KEY_PASSPHRASE,
  ...(env.CHAINPE_HOME ? { CHAINPE_HOME: env.CHAINPE_HOME } : {}),
};
const ctxFor = async (name: string): Promise<ToolContext> => {
  const sessionKey = loadSessionKey({ ...keyEnv, CHAINPE_SESSION_KEY: name });
  await guardSession(cp, sessionKey);
  return { cp, sessionKey, discovered: new Map() };
};
const demo = await ctxFor(env.CONCIERGE_SESSION_KEY);
const attack = env.CONCIERGE_ATTACK_SESSION_KEY ? await ctxFor(env.CONCIERGE_ATTACK_SESSION_KEY) : undefined;
const apiKey = env.ANTHROPIC_API_KEY;
const app = createApp({
  demo,
  ...(attack ? { attack } : {}),
  model: () => (apiKey ? new ClaudeModel({ apiKey, model: env.CONCIERGE_MODEL }) : new ScriptedModel(false)),
  attackModel: () => new ScriptedModel(true),
  origins: env.CORS_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  asksPerIp: parseInt(env.CONCIERGE_ASKS_PER_IP, 10),
  dailyAsks: parseInt(env.CONCIERGE_DAILY_ASKS, 10),
  network: env.CHAINPE_NETWORK,
});
app.listen(parseInt(env.PORT, 10), env.HOST, () =>
  process.stdout.write(
    `${JSON.stringify({ level: 'info', msg: 'concierge listening', port: env.PORT, model: apiKey ? env.CONCIERGE_MODEL : 'scripted', attack: !!attack, demoSession: demo.sessionKey.address })}\n`,
  ),
);
