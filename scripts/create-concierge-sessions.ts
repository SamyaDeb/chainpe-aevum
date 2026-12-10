/**
 * the owner (chainpe-owner, the team's buyer agent) creates the Concierge's two PaymentPolicy sessions for session keys that were
 * generated ON THE VPS (only their addresses come here). Gas only: creating a session needs no vault deposit.
 *
 *   npx tsx scripts/create-concierge-sessions.ts --demo 0x… --attack 0x…           # dry run: prints both configs
 *   … --mcp 0x…   a session for a Claude Desktop / MCP client (0.05/tx, 0.15/day, 0.15 total, same allowlist)
 *   npx tsx scripts/create-concierge-sessions.ts --demo 0x… --attack 0x… --send    # createSession + setRecipients from the owner
 *
 * Demo mandate: 0.05/tx, 0.5/day, 2 total, allowlist = the provider and market agents c–g (not the labelled attacker h), trust gate score ≥ 30 with a
 * fresh on-chain score, collusion/wash flags blocked. SYBIL_CLUSTER is NOT blocked: model v2 flags our own team-run market cluster
 * (disclosed), and blocking it would refuse every demo hire. Attack mandate: 0.01/tx, 0.05/day, 0.1 total, same allowlist.
 * Both have a fixed expiry date.
 *
 * The buyer agent (team-agents.json `buyer`) now belongs to the Kernel smart account, so chainpe-owner may no longer create its
 * sessions (createSession would revert NotAgentOperator): the script checks that first and refuses. Use the smart account instead:
 *   npx tsx scripts/smart-account.ts judging --demo 0x… [--bundler] [--send-live]   # judging mandate: 0.05/tx, 2/day, 10 total,
 *                                                                                    #   expiry 2026-12-31, same allowlist and gate
 */
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateKeyToAccount } from 'viem/accounts';
import { parseAbi, type Address, type Hex } from 'viem';
import { ChainPe } from '../packages/sdk/src/index.ts';
import {
  getNetwork,
  readDeploymentFile,
  requireContract,
  riskMask,
  toAtomic,
  validateSessionConfig,
} from '../packages/shared/src/index.ts';
import { teamAgent } from './team-agents.ts';

const root = resolve(fileURLToPath(import.meta.url), '../..');
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const send = process.argv.includes('--send');
const EXPIRY = BigInt(Date.UTC(2026, 11, 20) / 1000);
const ALLOW = (['provider', 'c', 'd', 'e', 'f', 'g'] as const).map((r) => teamAgent(r));
const BUYER = teamAgent('buyer');
const GATE = {
  minTrustScore: 30,
  fullTrustScore: 30,
  maxScoreAge: 86_400,
  blockedRiskFlags: riskMask(['COLLUSION_RING', 'WASH_PATTERN']),
};

async function main() {
  const demo = arg('demo') as Address | undefined;
  const attack = arg('attack') as Address | undefined;
  const mcp = arg('mcp') as Address | undefined;
  if (!demo && !attack && !mcp) throw new Error('pass --demo, --attack and/or --mcp <address>');
  const cfg = getNetwork('aevum-testnet', {
    deployment: readDeploymentFile(join(root, 'contracts/deployments/aevum-testnet.json')),
  });
  const pk = execFileSync(
    'cast',
    [
      'wallet',
      'private-key',
      '--account',
      'chainpe-owner',
      '--password-file',
      join(homedir(), '.foundry/chainpe-aevum.password'),
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  ).trim() as Hex;
  const owner = privateKeyToAccount(pk);
  const cp = await new ChainPe({ network: cfg, account: owner, agentId: BUYER, submit: 'self' }).init();
  const authorized = await cp.publicClient.readContract({
    address: requireContract(cfg, 'identityRegistry'),
    abi: parseAbi(['function isAuthorizedOrOwner(address spender, uint256 agentId) view returns (bool)']),
    functionName: 'isAuthorizedOrOwner',
    args: [owner.address, BUYER],
  });
  if (!authorized)
    throw new Error(
      `${owner.address} is not an operator of buyer agent ${BUYER} (its owner is the Kernel smart account): use scripts/smart-account.ts`,
    );
  const now = (await cp.publicClient.getBlock()).timestamp;
  const plans = [
    { label: 'mcp', key: mcp, maxPerTx: '0.05', daily: '0.15', total: '0.15' },
    { label: 'demo', key: demo, maxPerTx: '0.05', daily: '0.5', total: '2' },
    { label: 'attack', key: attack, maxPerTx: '0.01', daily: '0.05', total: '0.1' },
  ];
  for (const p of plans) {
    if (!p.key) continue;
    const input = {
      sessionKey: p.key,
      agentId: BUYER,
      preset: 'custom' as const,
      maxPerTx: toAtomic(p.maxPerTx),
      dailyCap: toAtomic(p.daily),
      totalCap: toAtomic(p.total),
      expiresInS: EXPIRY - now,
      recipients: ALLOW,
      config: GATE,
    };
    const built = await cp.policy.buildConfig(input);
    const bad = validateSessionConfig(built, now);
    console.log(
      `${p.label}: key ${p.key} owner ${owner.address} agent ${BUYER}, ${p.maxPerTx}/tx ${p.daily}/day ${p.total} total, expiry ${new Date(Number(EXPIRY) * 1000).toISOString()}, allowlist ${ALLOW.join(',')}, gate ${JSON.stringify({ ...GATE, recipientAllowlistOnly: built.recipientAllowlistOnly })}${bad ? `, INVALID: ${bad}` : ''}`,
    );
    if (bad) throw new Error(bad);
    const existing = await cp.policy.getSession(p.key);
    if (existing) {
      console.log(`  already exists (active ${existing.active})`);
      continue;
    }
    if (!send) continue;
    const r = await cp.policy.createSession(input);
    console.log(`  createSession ${JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
  }
  if (!send) console.log('DRY RUN: nothing signed or sent. Re-run with --send.');
}

await main();
