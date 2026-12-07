/**
 * Record Blockscout verification in contracts/deployments/<network>.json (`verified` map). Read-only on chain.
 * Run after `forge verify-contract`. Never edit the map by hand.
 *
 * For every contract in the file it asks the explorer API (packages/shared network config) whether the recorded address is verified;
 * for proxies the implementation must be verified too. Only then `verified[name] = <explorer>/address/<address>#code`.
 * The ERC-8004 bootstrap is checked and printed but has no ContractName, so it is not written to the map.
 *
 *   npx tsx contracts/script/record-verification.ts [--network aevum-testnet] [--deployment contracts/deployments/<network>.json] [--check]
 * --check: print only, write nothing; exit 1 if any contract is not verified.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getNetwork } from '../../packages/shared/src/index.ts';

const root = resolve(fileURLToPath(import.meta.url), '../../..');
const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const network = arg('network', 'aevum-testnet')! as Parameters<typeof getNetwork>[0];
const path = resolve(arg('deployment', join(root, 'contracts/deployments', `${network}.json`))!);
const checkOnly = process.argv.includes('--check');

const net = getNetwork(network, { env: {}, deployment: null });
if (!net.explorerUrl) throw new Error(`record-verification: ${network} has no explorer`);
const apiV2 = net.explorerUrl.replace(/\/$/, '') + '/api/v2';

interface Entry {
  address?: string;
  proxy?: string;
  implementation?: string;
  external?: boolean;
}
const file = JSON.parse(readFileSync(path, 'utf8')) as {
  contracts: Record<string, Entry>;
  erc8004Bootstrap?: { address: string };
  verified?: Record<string, string>;
};

async function isVerified(address: string): Promise<{ ok: boolean; name: string | null }> {
  const res = await fetch(`${apiV2}/smart-contracts/${address}`);
  if (!res.ok) return { ok: false, name: null };
  const body = (await res.json()) as { is_verified?: boolean | null; name?: string | null };
  return { ok: body.is_verified === true, name: body.name ?? null };
}

const verified: Record<string, string> = {};
let missing = 0;
for (const [name, e] of Object.entries(file.contracts)) {
  const address = e.proxy ?? e.address;
  if (!address) continue;
  const main = await isVerified(address);
  const impl = e.proxy && e.implementation ? await isVerified(e.implementation) : null;
  const ok = main.ok && (impl === null || impl.ok);
  console.log(
    `${ok ? 'ok  ' : 'MISS'} ${name.padEnd(20)} ${address} ${main.name ?? '-'}` +
      (impl ? `  impl ${e.implementation} ${impl.name ?? '-'} ${impl.ok ? 'verified' : 'NOT verified'}` : ''),
  );
  if (ok) verified[name] = `${net.explorerUrl}/address/${address}#code`;
  else if (!e.external) missing++; // a registry ChainPe did not deploy: verifying it is up to its owner
}
if (file.erc8004Bootstrap?.address) {
  const b = await isVerified(file.erc8004Bootstrap.address);
  console.log(
    `${b.ok ? 'ok  ' : 'MISS'} ${'erc8004Bootstrap'.padEnd(20)} ${file.erc8004Bootstrap.address} ${b.name ?? '-'} (not in the map)`,
  );
  if (!b.ok) missing++;
}
console.log(
  `record-verification: ${Object.keys(verified).length}/${Object.keys(file.contracts).length} contracts verified`,
);
if (!checkOnly) {
  file.verified = verified;
  writeFileSync(path, JSON.stringify(file, null, 2) + '\n');
  console.log(`record-verification: wrote verified map -> ${path}`);
}
if (checkOnly && missing > 0) process.exit(1);
