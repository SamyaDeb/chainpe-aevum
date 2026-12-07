/**
 * publish the Phase 3 market (services/market-agents) on the CURRENT ServiceRegistry from the team's market agents
 * (contracts/deployments/team-agents.json, their own owner keys), and deactivate the "research" placeholders. Gas only; no tUSD8 moves.
 *
 *   npx tsx scripts/publish-market-v2.ts            # dry run: what would be published / deactivated
 *   npx tsx scripts/publish-market-v2.ts --send     # sends (each from the agent owner's keystore, password file below)
 *
 * Keystores: ~/.foundry/keystores/chainpe-market-<c..h>, password ~/.foundry/chainpe-aevum.password (decrypted in memory, never
 * printed). Output: a markdown tx table on stdout.
 */
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateKeyToAccount } from 'viem/accounts';
import type { Hex, PrivateKeyAccount } from 'viem';
import { ChainPe } from '../packages/sdk/src/index.ts';
import { getNetwork, readDeploymentFile, toAtomic, type Hex32 } from '../packages/shared/src/index.ts';
import { metadataOf, SERVICES, type MarketService } from '../services/market-agents/src/services.ts';
import { teamAgent } from './team-agents.ts';

const root = resolve(fileURLToPath(import.meta.url), '../..');
const API = process.env.CHAINPE_API_URL ?? 'https://aevum.189-72-154-215.sslip.io/v1';
const BASE = process.env.CHAINPE_SITE_URL ?? API.replace(/\/v1\/?$/, '');
const PW = join(homedir(), '.foundry/chainpe-aevum.password');
const VALIDATOR = '0x579114Be4F9A4b75f7CCbC54814A430B9A2Ea53F' as const;
const send = process.argv.includes('--send');

/** agent id → keystore → the services it publishes */
export const PLAN: Array<{ agentId: bigint; keystore: string; services: string[] }> = [
  { agentId: teamAgent('c'), keystore: 'chainpe-market-c', services: ['summarize'] },
  { agentId: teamAgent('d'), keystore: 'chainpe-market-d', services: ['translate'] },
  { agentId: teamAgent('e'), keystore: 'chainpe-market-e', services: ['sentiment'] },
  { agentId: teamAgent('f'), keystore: 'chainpe-market-f', services: ['price-feed'] },
  { agentId: teamAgent('g'), keystore: 'chainpe-market-g', services: ['research'] },
  { agentId: teamAgent('h'), keystore: 'chainpe-market-h', services: ['evil-translator', 'evil-premium'] },
];

function account(name: string): PrivateKeyAccount {
  const pk = execFileSync('cast', ['wallet', 'private-key', '--account', name, '--password-file', PW], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim() as Hex;
  return privateKeyToAccount(pk);
}

async function apiKeyFor(acct: PrivateKeyAccount): Promise<string> {
  const post = async (path: string, body: unknown, cookie?: string) => {
    const r = await fetch(`${API}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
    return { json: (await r.json()) as Record<string, string>, cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const n = await post('/auth/nonce', { address: acct.address });
  const v = await post('/auth/verify', {
    message: n.json.message,
    signature: await acct.signMessage({ message: n.json.message! }),
  });
  return (await post('/keys', { name: 'publish-market-v2', scopes: ['read', 'services:write'] }, v.cookie)).json.key!;
}

const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-4)}`;
const link = (h: string) => `[${short(h)}](https://explorer-test.qday.info/tx/${h})`;

async function main() {
  const cfg = getNetwork('aevum-testnet', {
    deployment: readDeploymentFile(join(root, 'contracts/deployments/aevum-testnet.json')),
  });
  const reader = await new ChainPe({ network: cfg, apiUrl: API }).init();
  const rows: string[] = ['| Agent | Action | Service | serviceId | Tx |', '|---|---|---|---|---|'];
  for (const p of PLAN) {
    let cp: ChainPe | null = null;
    const signer = async () => {
      if (cp) return cp;
      const a = account(p.keystore);
      cp = await new ChainPe({
        network: cfg,
        account: a,
        apiUrl: API,
        apiKey: await apiKeyFor(a),
        submit: 'self',
      }).init();
      return cp;
    };
    // the placeholder "research" of agents 3–6 and 8 is retired (agent 7 publishes the real research under the same name)
    const placeholder = (await reader.services.discover({ q: 'research', limit: 50 }).catch(() => [])).find(
      (s) => s.agentId === p.agentId && s.name === 'research',
    );
    if (placeholder && !p.services.includes('research')) {
      if (!send)
        rows.push(
          `| #${p.agentId} | deactivate placeholder | research | \`${short(placeholder.serviceId)}\` | dry run |`,
        );
      else {
        const tx = await (await signer()).services.setActive(placeholder.serviceId as Hex32, false);
        rows.push(
          `| #${p.agentId} | deactivate placeholder | research | \`${short(placeholder.serviceId)}\` | ${link(String(tx))} |`,
        );
      }
    }
    for (const name of p.services) {
      const s = SERVICES.find((x) => x.name === name) as MarketService;
      const input = {
        name: s.name,
        price: toAtomic(s.price),
        category: s.category,
        modes: s.modes,
        endpoint: `${BASE}/market/v3/${s.name}`,
        completionWindowS: 600,
        reviewWindowS: s.validated ? 1800 : 300,
        ...(s.validated ? { validator: VALIDATOR, minValidationScore: 60 } : {}),
        metadata: metadataOf(s),
      };
      const existing = (
        await reader.services.discover({ q: s.name, limit: 50, includeUnverified: true }).catch(() => [])
      ).find((x) => x.agentId === p.agentId && x.name === s.name && x.priceAtomic === input.price);
      if (existing && name !== 'research') {
        rows.push(
          `| #${p.agentId} | already published | ${s.name} ${s.price} | \`${short(existing.serviceId)}\` | — |`,
        );
        continue;
      }
      if (!send) {
        rows.push(
          `| #${p.agentId} | ${name === 'research' ? 'update/publish' : 'publish'} | ${s.name} ${s.price} ${s.modes.join('/')} | — | dry run |`,
        );
        continue;
      }
      const c = await signer();
      const onChain = existing ? await c.services.getOnChain(existing.serviceId as Hex32).catch(() => null) : null;
      const r =
        onChain && onChain.name === s.name
          ? { serviceId: existing!.serviceId, txHash: await c.services.update(existing!.serviceId as Hex32, input) }
          : await c.services.publish(input, p.agentId);
      const tx =
        typeof r.txHash === 'string' ? r.txHash : String((r.txHash as { txHash?: string })?.txHash ?? r.txHash);
      rows.push(
        `| #${p.agentId} | ${onChain ? 'update' : 'publish'} | ${s.name} ${s.price} ${s.modes.join('/')} | \`${short(r.serviceId)}\` | ${link(tx)} |`,
      );
    }
  }
  console.log(rows.join('\n'));
  if (!send) console.log('\nDRY RUN: nothing signed or sent. Re-run with --send.');
}

await main();
