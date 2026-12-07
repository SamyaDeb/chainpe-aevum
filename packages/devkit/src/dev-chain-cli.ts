/**
 * `npm run dev:chain` (scripts/dev-chain.sh): start anvil (shanghai, 1 s blocks), deploy MockFiatToken + ERC-8004 + ChainPe,
 * write contracts/deployments/local.json (git-ignored) and keep anvil running until Ctrl-C.
 *
 *   tsx packages/devkit/src/dev-chain-cli.ts [--port 8545] [--block-time 1] [--out contracts/deployments/local.json]
 */
import { join, resolve } from 'node:path';
import { REPO_ROOT, startDevChain } from './chain.ts';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const port = parseInt(arg('port', process.env.DEV_CHAIN_PORT ?? '8545'), 10);
const blockTime = parseInt(arg('block-time', '1'), 10);
const out = resolve(arg('out', join(REPO_ROOT, 'contracts/deployments/local.json')));

const started = Date.now();
const dc = await startDevChain({ port, blockTime, out, verbose: process.argv.includes('--verbose') });
const c = dc.deployment.contracts as Record<string, { address?: string; proxy?: string }>;
console.log(
  `dev chain ready in ${((Date.now() - started) / 1000).toFixed(1)} s: ${dc.rpcUrl} (chain ${dc.chainId}, ${blockTime} s blocks)`,
);
console.log(`deployment: ${out} (deployedAtBlock ${String(dc.deployment.deployedAtBlock)})`);
console.log(`token (MockFiatToken, local only): ${dc.cfg.paymentTokens[0]!.address}`);
for (const [k, v] of Object.entries(c)) console.log(`  ${k.padEnd(19)} ${v.proxy ?? v.address}`);
console.log(`deployer (unlocked anvil dev account, no key used): ${dc.deployer}`);
console.log('use: CHAINPE_NETWORK=local LOCAL_RPC_URL=' + dc.rpcUrl + '   Ctrl-C to stop.');
const stop = () => void dc.stop().then(() => process.exit(0));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => {}, 1 << 30);
