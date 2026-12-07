/**
 * Export the ABIs of the deployable ChainPe contracts from contracts/out into packages/shared/abi/<Name>.json
 * ("generated ABIs"). `--check` fails when a committed ABI differs from the current build.
 *
 * Usage: tsx scripts/export-abis.ts [--check]     (run `forge build` first)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Contracts whose ABI the off-chain code uses. Add a contract here when it lands. */
export const CONTRACTS = [
  'ServiceRegistry',
  'ChainPePayment',
  'AgentPaymentEscrow',
  'TrustScoreRegistry', // M4
  'PaymentPolicy', // M5
  'M1TestIdentityRegistry',
  // unmodified upstream ERC-8004 registries (contracts/src/vendor/erc8004), read by the indexer, SDK and scripts (M3)
  'IdentityRegistryUpgradeable',
  'ReputationRegistryUpgradeable',
  'ValidationRegistryUpgradeable',
  // the tUSD8-shaped test token (same selector set as tUSD8): the indexer's token stream and local dev chain
  'MockFiatToken',
] as const;

export function abiJson(abi: unknown): string {
  return JSON.stringify(abi, null, 2) + '\n';
}

function main(): number {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const check = process.argv.includes('--check');
  const outDir = join(root, 'packages/shared/abi');
  mkdirSync(outDir, { recursive: true });
  let problems = 0;
  for (const name of CONTRACTS) {
    const artifact = join(root, 'contracts/out', `${name}.sol`, `${name}.json`);
    if (!existsSync(artifact)) {
      console.error(`FAIL ${name}: no artifact at contracts/out/${name}.sol (run forge build)`);
      problems++;
      continue;
    }
    const abi = (JSON.parse(readFileSync(artifact, 'utf8')) as { abi: unknown }).abi;
    const target = join(outDir, `${name}.json`);
    const next = abiJson(abi);
    if (check) {
      const current = existsSync(target) ? readFileSync(target, 'utf8') : '';
      if (current !== next) {
        console.error(`FAIL packages/shared/abi/${name}.json is out of date: run npm run abi:export`);
        problems++;
      } else console.log(`abi ok      ${name}`);
    } else {
      writeFileSync(target, next);
      console.log(`abi export  ${name} -> packages/shared/abi/${name}.json`);
    }
  }
  return problems === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
