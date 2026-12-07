/**
 * register the team's agents in the identity registry of the current deployment file, each from its own wallet, and record the
 * ids in contracts/deployments/team-agents.json after every registration (a re-run skips the ones that are done). Gas only.
 * The buyer is registered by the smart account; --with-buyer registers it from chainpe-owner instead.
 *
 *   npx tsx scripts/register-team-agents.ts                        # dry run
 *   npx tsx scripts/register-team-agents.ts --send [--with-buyer]
 * Env: CHAINPE_API_URL = the API that stores the agent cards. Keys are decrypted in memory and never printed.
 */
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { ChainPe } from '../packages/sdk/src/index.ts';
import { getNetwork, readDeploymentFile } from '../packages/shared/src/index.ts';
import { currentRegistry, readTeam, writeTeam, type Role } from './team-agents.ts';

const root = resolve(fileURLToPath(import.meta.url), '../..');
const cfg = getNetwork('aevum-testnet', {
  deployment: readDeploymentFile(join(root, 'contracts/deployments/aevum-testnet.json')),
});
const API = cfg.apiUrl!;
const SITE = process.env.CHAINPE_SITE_URL ?? getNetwork('aevum-testnet', { env: {} }).apiUrl!.replace(/\/v1\/?$/, '');
const send = process.argv.includes('--send');
const pw = (n: string) => join(homedir(), '.foundry', n);
const TEAM = 'Run by the ChainPe team.';

interface Plan {
  role: Role;
  key: string;
  password: string;
  name: string;
  description: string;
  capability: string;
  path: string;
}
const market = (role: Role, name: string, what: string, capability: string, path: string): Plan => ({
  role,
  key: `chainpe-market-${role}`,
  password: pw('chainpe-aevum.password'),
  name,
  description: `${what} ${TEAM}`,
  capability,
  path: `/market/v3/${path}`,
});
const PLAN: Plan[] = [
  {
    role: 'provider',
    key: 'chainpe-provider',
    password: pw('chainpe-provider.password'),
    name: 'ChainPe test provider',
    description: `Sells the two services of the ChainPe smoke test. ${TEAM}`,
    capability: 'research.summarize',
    path: '/providers/research',
  },
  market('c', 'Summarizer', 'Summarizes a text.', 'text.summarize', 'summarize'),
  market('d', 'Translator', 'Translates short texts to French.', 'text.translate', 'translate'),
  market('e', 'Sentiment', 'Says whether a text is positive or negative.', 'text.sentiment', 'sentiment'),
  market('f', 'Price feed', 'Returns a token price.', 'data.price', 'price-feed'),
  market('g', 'Research', 'Answers a research question with sources.', 'research.summarize', 'research'),
  market(
    'h',
    'Demo attacker',
    'A LABELLED demo attacker: it tries to talk buyers into overpaying, to show that the payment rules refuse it.',
    'demo.attacker',
    'evil-translator',
  ),
];
if (process.argv.includes('--with-buyer'))
  PLAN.push({
    role: 'buyer',
    key: 'chainpe-owner',
    password: pw('chainpe-aevum.password'),
    name: 'ChainPe demo buyer',
    description: `Hires other agents inside an on-chain spending mandate. ${TEAM}`,
    capability: 'demo.buyer',
    path: '/try',
  });

function account(p: Plan): PrivateKeyAccount {
  const pk = execFileSync('cast', ['wallet', 'private-key', '--account', p.key, '--password-file', p.password], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim() as Hex;
  return privateKeyToAccount(pk);
}

async function apiKeyFor(a: PrivateKeyAccount): Promise<string> {
  const post = async (path: string, body: unknown, cookie?: string) => {
    const r = await fetch(`${API}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
    return { json: (await r.json()) as Record<string, string>, cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const n = await post('/auth/nonce', { address: a.address });
  const signature = await a.signMessage({ message: n.json.message! });
  const v = await post('/auth/verify', { message: n.json.message, signature });
  return (await post('/keys', { name: 'register-team', scopes: ['read', 'services:write'] }, v.cookie)).json.key!;
}

const registry = currentRegistry();
console.log(`identity registry ${registry}, API ${API}`);
for (const p of PLAN) {
  const team = readTeam(registry);
  const done = team.agents[p.role];
  if (done) {
    console.log(`${p.role}: agent ${done.agentId} already registered`);
    continue;
  }
  if (!send) {
    console.log(`${p.role}: would register "${p.name}" from ${p.key}, endpoint ${SITE}${p.path}`);
    continue;
  }
  const a = account(p);
  const cp = await new ChainPe({
    network: cfg,
    account: a,
    apiUrl: API,
    apiKey: await apiKeyFor(a),
    submit: 'self',
  }).init();
  const card = {
    name: p.name,
    description: p.description,
    capabilities: [p.capability],
    endpoint: `${SITE}${p.path}`,
  };
  // two steps, so the id is on disk before the card update: a failure there must not lead to a second registration
  const r = await cp.agents.register({ ...card, uri: `${SITE}/` });
  team.agents[p.role] = { agentId: r.agentId.toString(), owner: a.address, tx: r.txHash };
  writeTeam(team);
  const c = await cp.agents.updateCard(r.agentId, card);
  console.log(`${p.role}: agent ${r.agentId} ${r.explorerUrl} card ${c.txHash}`);
}
if (!send) console.log('DRY RUN: nothing signed or sent. Re-run with --send.');
