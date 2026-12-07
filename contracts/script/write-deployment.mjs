#!/usr/bin/env node
/**
 * Write contracts/deployments/<network>.json from forge broadcast output. Never by hand.
 * Read by packages/shared getNetwork().
 *
 * M2, M4 TrustScoreRegistry, M5 PaymentPolicy:
 *   node script/write-deployment.mjs --network <id> --stage erc8004   after DeployErc8004.s.sol (registries only; DeployChainPe reads it)
 *   node script/write-deployment.mjs --network <id> --stage full      after DeployChainPe.s.sol (everything, §7)
 * M1 (temporary identity):
 *   node script/write-deployment.mjs --network <id> --script DeployM1.s.sol
 *
 * Options: [--broadcast-dir broadcast] [--out deployments/<network>.json] [--chain-id <id>]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress } from 'viem';
import { mergeWithPrevious } from './deployment-history.mjs';

const CHAIN_IDS = { 'aevum-testnet': 44005, local: 31337 };
const ROLE = {
  // keccak256("PAUSER_ROLE"), keccak256("ARBITER_ROLE")
  '0x65d7a28e3265b37a6474929f336521b332c1681b933f6cb9f3376673440d862a': 'pauser',
  '0xbb08418a67729a078f87bbc8d02a770929bb68f5bfdf134ae2ead6ed38e2f4ae': 'arbiter',
  // keccak256("SCORER_ROLE") (TrustScoreRegistry, M4)
  '0x7f3f5c26f2e002e717c4feeca3fac851759df70cd9d703d83098f12a7ad024ca': 'scorer',
};

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
function fail(msg) {
  console.error(`write-deployment: ${msg}`);
  process.exit(1);
}

const contractsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(contractsDir, '..');
const network = arg('network');
if (!network || !(network in CHAIN_IDS)) {
  console.error(
    `usage: --network ${Object.keys(CHAIN_IDS).join('|')} [--stage erc8004|full | --script DeployM1.s.sol]`,
  );
  process.exit(2);
}
const chainId = Number(arg('chain-id', String(CHAIN_IDS[network])));
const stage = arg('stage');
const broadcastDir = resolve(contractsDir, arg('broadcast-dir', 'broadcast'));
const out = resolve(contractsDir, arg('out', `deployments/${network}.json`));

/** run-latest.json of a script, with a receipt lookup that refuses failed txs. */
function readRun(script) {
  const file = join(broadcastDir, script, String(chainId), 'run-latest.json');
  if (!existsSync(file)) fail(`no broadcast at ${file}: run the forge script with --broadcast first`);
  const run = JSON.parse(readFileSync(file, 'utf8'));
  const receipts = new Map((run.receipts ?? []).map((r) => [r.transactionHash.toLowerCase(), r]));
  for (const tx of run.transactions) {
    const rc = receipts.get(tx.hash.toLowerCase());
    if (!rc || rc.status !== '0x1')
      fail(`${script}: no successful receipt for ${tx.hash} (${tx.contractName ?? tx.function})`);
  }
  const block = (hash) => parseInt(receipts.get(hash.toLowerCase()).blockNumber, 16);
  const from = run.transactions[0]?.transaction.from;
  const deployer = from ? getAddress(from) : undefined;
  return { file, run, block, deployer };
}

/** Addresses from the script's return value (a tuple string), in declaration order. */
function returnedAddresses(run, script) {
  const v = run.returns?.r?.value;
  if (!v) fail(`${script}: broadcast has no return value "r"`);
  return [...v.matchAll(/0x[0-9a-fA-F]{40}/g)].map((m) => getAddress(m[0]));
}

/** The tx that created `address` (CREATE or CREATE2 through the factory), or undefined if it was reused. */
function creation(r, address) {
  const tx = r.run.transactions.find(
    (t) => /^CREATE2?$/.test(t.transactionType) && t.contractAddress?.toLowerCase() === address.toLowerCase(),
  );
  return tx ? { tx: tx.hash, block: r.block(tx.hash) } : undefined;
}

function gitCommit() {
  try {
    return execFileSync('git', ['-C', contractsDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'unknown'; // no commit yet (the owner commits manually)
  }
}

const compiler = {
  solc: '0.8.28',
  evmVersion: 'shanghai',
  optimizerRuns: 200,
  viaIR: { chainpe: false, erc8004Vendor: true },
};

function erc8004Section() {
  const script = 'DeployErc8004.s.sol';
  const r = readRun(script);
  const a = returnedAddresses(r.run, script);
  if (a.length !== 7) fail(`${script}: expected 7 returned addresses, got ${a.length}`);
  const [minimal, idP, idI, repP, repI, valP, valI] = a;
  // no creation tx for the identity proxy = the script ran on an existing registry (it refuses to reuse its own proxies)
  const shared = !creation(r, idP);
  const entry = (proxy, impl, contract) => {
    const p = creation(r, proxy);
    if (!p) fail(`${script}: no creation tx for proxy ${proxy}`);
    const i = creation(r, impl);
    return {
      proxy,
      implementation: impl,
      tx: p.tx,
      block: p.block,
      contract,
      ...(i ? { implementationTx: i.tx } : { implementationReused: true }),
    };
  };
  const upstream = JSON.parse(readFileSync(join(root, 'scripts/erc8004-upstream.json'), 'utf8'));
  const contracts = {
    identityRegistry: shared
      ? { proxy: idP, implementation: idI, contract: 'IdentityRegistryUpgradeable', external: true }
      : entry(idP, idI, 'IdentityRegistryUpgradeable'),
    reputationRegistry: entry(repP, repI, 'ReputationRegistryUpgradeable'),
    validationRegistry: entry(valP, valI, 'ValidationRegistryUpgradeable'),
  };
  const firstBlock = Math.min(
    ...Object.values(contracts)
      .filter((c) => !c.external)
      .map((c) => c.block),
  );
  return {
    r,
    contracts,
    firstBlock,
    bootstrap: { contract: 'HardhatMinimalUUPS', address: minimal, ...(creation(r, minimal) ?? { reused: true }) },
    erc8004: {
      erc8004Canonical: false,
      ...(shared ? { identityShared: true } : {}),
      erc8004Label: shared
        ? 'ERC-8004 identity registry deployed by the tUSD8 deployer; reputation and validation registries deployed by ChainPe (upstream code)'
        : 'ChainPe-deployed ERC-8004 reference registries (non-canonical)',
      erc8004Upstream: { repo: upstream.repo, commit: upstream.commit },
      ...(shared ? {} : { reservedAgentIds: { 0: '0x000000000000000000000000000000000000dEaD' } }),
    },
  };
}

function chainPeSection(deployer) {
  const script = 'DeployChainPe.s.sol';
  const r = readRun(script);
  const a = returnedAddresses(r.run, script);
  if (a.length !== 8)
    fail(
      `${script}: expected 8 returned addresses (incl. TrustScoreRegistry, scorer and PaymentPolicy), got ${a.length}`,
    );
  const [sr, pay, esc, , , tsr, , pol] = a;
  const contracts = {};
  for (const [key, address, name] of [
    ['serviceRegistry', sr, 'ServiceRegistry'],
    ['chainPePayment', pay, 'ChainPePayment'],
    ['agentPaymentEscrow', esc, 'AgentPaymentEscrow'],
    ['trustScoreRegistry', tsr, 'TrustScoreRegistry'],
    ['paymentPolicy', pol, 'PaymentPolicy'], // M5
  ]) {
    const c = creation(r, address);
    if (!c) fail(`${script}: no creation tx for ${name} ${address}`);
    contracts[key] = { address, tx: c.tx, block: c.block, contract: name };
  }
  if (r.deployer?.toLowerCase() !== deployer?.toLowerCase()) {
    fail(`DeployErc8004 (${deployer}) and DeployChainPe (${r.deployer}) were sent by different deployers`);
  }
  // roles: the deployer holds DEFAULT_ADMIN_ROLE + PAUSER_ROLE (constructor); grantRole calls add the rest and renounceRole
  // removes the deployer's PAUSER_ROLE when a separate pauser was set (four distinct holders)
  const roles = { admin: deployer, pauser: [deployer], arbiter: [], scorer: [] };
  const trustModels = {};
  const renounced = new Set();
  for (const tx of r.run.transactions) {
    if (tx.transactionType === 'CALL' && tx.function?.startsWith('registerModel(')) {
      trustModels[String(Number(tx.arguments[0]))] = tx.arguments[1].toLowerCase();
      continue;
    }
    if (tx.transactionType !== 'CALL') continue;
    const grant = tx.function?.startsWith('grantRole(');
    const renounce = tx.function?.startsWith('renounceRole(');
    if (!grant && !renounce) continue;
    const [role, who] = tx.arguments;
    const name = ROLE[role.toLowerCase()];
    if (!name) fail(`${script}: ${grant ? 'grantRole' : 'renounceRole'} with an unknown role ${role}`);
    if (grant && !roles[name].includes(getAddress(who))) roles[name].push(getAddress(who));
    if (renounce) renounced.add(`${name}:${getAddress(who)}`);
  }
  // a role counts as renounced only if it was renounced on every contract that granted it (4 pausable contracts)
  for (const key of renounced) {
    const [name, who] = key.split(':');
    const n = r.run.transactions.filter(
      (t) =>
        t.function?.startsWith('renounceRole(') &&
        getAddress(t.arguments[1]) === who &&
        ROLE[t.arguments[0].toLowerCase()] === name,
    ).length;
    if (name === 'pauser' && n < 4) fail(`${script}: ${who} renounced PAUSER_ROLE on ${n} of 4 contracts`);
    roles[name] = roles[name].filter((a) => a !== who);
  }
  const srTx = r.run.transactions.find((t) => t.contractName === 'ServiceRegistry' && t.transactionType === 'CREATE');
  return { r, contracts, roles, trustModels, token: getAddress(srTx.arguments[1]) };
}

function writeDoc(fresh) {
  // a redeploy keeps the retired ChainPe contracts under `history` (and unchanged contracts keep their verification links)
  const prev = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null;
  const doc = mergeWithPrevious(prev, fresh);
  if (doc.history?.length !== prev?.history?.length && doc.history?.length)
    console.log(`write-deployment: previous ChainPe contracts kept as history ${doc.history.at(-1).label}`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(doc, null, 2) + '\n');
  console.log(`write-deployment: ${Object.keys(doc.contracts).length} contracts -> ${out}`);
  for (const [k, v] of Object.entries(doc.contracts)) {
    console.log(
      `  ${k.padEnd(19)} ${v.proxy ?? v.address}  ${v.external ? '(existing, not deployed by ChainPe)' : `(block ${v.block})`}`,
    );
  }
}

const meta = (scripts) => ({
  source: {
    scripts,
    broadcastDir: broadcastDir.startsWith(contractsDir)
      ? broadcastDir.slice(contractsDir.length + 1)
      : '<outside the repo>',
    gitCommit: gitCommit(),
  },
  generatedBy: 'contracts/script/write-deployment.mjs',
  generatedAt: new Date().toISOString(),
});

if (stage === 'erc8004' || stage === 'full') {
  const e = erc8004Section();
  const deployer = e.r.deployer;
  if (stage === 'erc8004') {
    writeDoc({
      network,
      chainId,
      stage: 'erc8004',
      note: 'Stage 1 of the M2 deployment: ERC-8004 registries only. write-deployment --stage full replaces this file.',
      deployedAtBlock: e.firstBlock,
      deployer,
      admin: deployer,
      ...e.erc8004,
      contracts: e.contracts,
      erc8004Bootstrap: e.bootstrap,
      compiler,
      ...meta(['DeployErc8004.s.sol']),
    });
  } else {
    const c = chainPeSection(deployer);
    writeDoc({
      network,
      chainId,
      deployedAtBlock: Math.min(e.firstBlock, ...Object.values(c.contracts).map((x) => x.block)),
      deployer,
      admin: deployer,
      token: { address: c.token, symbol: 'tUSD8', decimals: 6 },
      ...e.erc8004,
      contracts: { ...e.contracts, ...c.contracts },
      erc8004Bootstrap: e.bootstrap,
      roles: c.roles,
      trustModels: c.trustModels,
      compiler,
      verified: {},
      ...meta(['DeployErc8004.s.sol', 'DeployChainPe.s.sol']),
    });
  }
} else if (stage) {
  fail(`unknown --stage ${stage} (erc8004 | full)`);
} else {
  // ---- M1: DeployM1.s.sol with the temporary identity registry
  const script = arg('script', 'DeployM1.s.sol');
  const KEYS = {
    M1TestIdentityRegistry: 'identityRegistry',
    ServiceRegistry: 'serviceRegistry',
    ChainPePayment: 'chainPePayment',
  };
  const r = readRun(script);
  const contracts = {};
  let firstBlock;
  for (const tx of r.run.transactions) {
    if (tx.transactionType !== 'CREATE' || !KEYS[tx.contractName]) continue;
    const block = r.block(tx.hash);
    firstBlock = firstBlock === undefined ? block : Math.min(firstBlock, block);
    contracts[KEYS[tx.contractName]] = {
      address: getAddress(tx.contractAddress),
      tx: tx.hash,
      block,
      contract: tx.contractName,
    };
  }
  for (const [name, key] of Object.entries(KEYS)) if (!contracts[key]) fail(`${name} not found in ${r.file}`);
  const srTx = r.run.transactions.find((t) => t.contractName === 'ServiceRegistry' && t.transactionType === 'CREATE');
  writeDoc({
    network,
    chainId,
    deployedAtBlock: firstBlock,
    deployer: r.deployer,
    admin: r.deployer,
    token: { address: getAddress(srTx.arguments[1]), symbol: 'tUSD8', decimals: 6 },
    erc8004Canonical: false,
    identityTemporary: true,
    temporary:
      'M1 deployment: identityRegistry is M1TestIdentityRegistry, a TEMPORARY non-ERC-8004 test registry. ' +
      'The M2 deployment with the upstream ERC-8004 registries replaces every address in this file.',
    contracts,
    roles: { pauser: [r.deployer] },
    compiler: { solc: '0.8.28', evmVersion: 'shanghai', optimizerRuns: 200 },
    ...meta([script]),
  });
}
