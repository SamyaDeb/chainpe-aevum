/**
 * Change which risk flags the DEMO mandates refuse (gas only). After the disclosed team-run seeding our own detector flags
 * the team's market agents WASH_PATTERN, so a mandate that blocks that flag refuses every paid demo question. Caps, allowlist, minimum
 * score, score age, expiry and COLLUSION_RING stay exactly as they are.
 *   npx tsx scripts/update-demo-gate.ts            # dry run: current and proposed config
 *   npx tsx scripts/update-demo-gate.ts --send     # updateSession from chainpe-owner for the two sessions below
 */
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ChainPe } from '../packages/sdk/src/index.ts';
import { getNetwork, readDeploymentFile, riskMask } from '../packages/shared/src/index.ts';
import { teamAgent } from './team-agents.ts';

const SESSIONS: Record<string, Address> = {
  'Concierge demo': '0x0fE901644eF0F4080197b11dD5e01bC6A56160AD',
  'MCP demo': '0x5bfd2a28e1a0bf44e0794fc6e2d66fa9db0962ed',
};
const root = resolve(fileURLToPath(import.meta.url), '../..');
const send = process.argv.includes('--send');
const network = getNetwork('aevum-testnet', {
  deployment: readDeploymentFile(join(root, 'contracts/deployments/aevum-testnet.json')),
});
const account = send
  ? privateKeyToAccount(
      execFileSync(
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
      ).trim() as Hex,
    )
  : undefined;
const cp = await new ChainPe({
  network,
  submit: 'self',
  ...(account ? { account, agentId: teamAgent('buyer') } : {}),
}).init();
const blockedRiskFlags = riskMask(['COLLUSION_RING']);
for (const [name, key] of Object.entries(SESSIONS)) {
  const s = await cp.policy.getSession(key);
  if (!s?.active) throw new Error(`${name}: no active session`);
  console.log(
    `${name} ${key}: blockedRiskFlags ${s.config.blockedRiskFlags} → ${blockedRiskFlags}; everything else unchanged`,
  );
  if (send && s.config.blockedRiskFlags !== blockedRiskFlags)
    console.log(`  updateSession ${(await cp.policy.updateSession(key, { blockedRiskFlags })).txHash}`);
}
if (!send) console.log('DRY RUN: nothing signed or sent. Re-run with --send.');
