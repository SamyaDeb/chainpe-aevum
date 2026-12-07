/**
 * Post-deployment check for the M2 deployment. Read-only: it sends nothing.
 *
 * Reads contracts/deployments/<network>.json (written by write-deployment.mjs --stage full) and verifies on-chain:
 *   - assertChain (chain id, token decimals and EIP-712 domain) and code at every address;
 *   - ERC-8004 proxies: ERC-1967 implementation slot = the recorded implementation, owner = admin, getVersion() = 2.0.0,
 *     Reputation/Validation point at Identity, agentId 0 parked at 0x…dEaD, no Cancun opcode in any runtime code. A shared identity
 * registry (`external` in the file) is not ours: code, implementation slot and version are checked, not size or agent 0;
 *   - ChainPe wiring: ServiceRegistry(identity, token), ChainPePayment(token, serviceRegistry, identity),
 *     AgentPaymentEscrow(token, serviceRegistry, identity, validation);
 * - roles: admin holds DEFAULT_ADMIN_ROLE everywhere; every recorded pauser/arbiter holds its role; off the local chain
 *     admin, pauser, arbiter and scorer are four distinct addresses and the admin holds no PAUSER_ROLE;
 * - : ChainPePayment.policyContract = AgentPaymentEscrow.policyContract = the PaymentPolicy;
 * -: modelSpecHash(2) equals the deployment file's trustModels[2] when one was registered;
 * - TrustScoreRegistry: MAX_BATCH = 50, admin role, every recorded scorer holds SCORER_ROLE and is neither the
 *     admin/deployer nor the relayer (RELAYER_ADDRESS, if given), and modelSpecHash(1) = keccak256(canonical
 *     packages/trust-engine/models/v1.json) re-derived from the file here;
 * - PaymentPolicy: wiring (token, payment, escrow, serviceRegistry, trustRegistry, identityRegistry), EIP-712 domain
 *     {ChainPePaymentPolicy, 1, chainId, address} and the three typehashes equal packages/shared, constants, admin + pauser roles,
 *     not paused, no standing allowance to either target, and an empty vault (Σ balances = token balance = 0 right after deploy,
 *     checked only with --fresh).
 *
 * tsx contracts/script/postcheck.ts [--deployment contracts/deployments/aevum-testnet.json] [--rpc <url>] [--fresh]
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  getAddress,
  http,
  keccak256,
  parseAbi,
  toBytes,
  type Abi,
  type Address,
  type Hex,
} from 'viem';
import { findForbiddenOpcodes, instructionCount, parseBytecode } from '../../scripts/check-opcodes.ts';
import { assertChain, getNetwork, readDeploymentFile, toViemChain } from '../../packages/shared/src/index.ts';
import {
  CONSUMER_ACTION_TYPEHASH,
  NO_APPROVAL,
  OWNER_APPROVAL_TYPEHASH,
  POLICY_DOMAIN_NAME,
  POLICY_DOMAIN_VERSION,
  SPEND_TYPEHASH,
} from '../../packages/shared/src/index.ts';
import { MODEL_V1, MODEL_V2, specHash } from '../../packages/trust-engine/src/index.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const abi = (name: string) =>
  JSON.parse(readFileSync(join(root, 'packages/shared/abi', `${name}.json`), 'utf8')) as Abi;
const ERC8004 = parseAbi([
  'function owner() view returns (address)',
  'function getVersion() view returns (string)',
  'function getIdentityRegistry() view returns (address)',
  'function ownerOf(uint256) view returns (address)',
]);
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const DEFAULT_ADMIN_ROLE = `0x${'00'.repeat(32)}` as Hex;
const PAUSER_ROLE = keccak256(toBytes('PAUSER_ROLE'));
const ARBITER_ROLE = keccak256(toBytes('ARBITER_ROLE'));
const SCORER_ROLE = keccak256(toBytes('SCORER_ROLE'));
const RESERVED_AGENT_OWNER = getAddress('0x000000000000000000000000000000000000dead');

interface Entry {
  address?: Address;
  proxy?: Address;
  implementation?: Address;
  contract: string;
  external?: boolean;
}

/** The forge artifact of a deployed contract (runtime length + source map), from contracts/out. */
function artifact(contract: string): { length: number; instructions: number | null } {
  const file =
    contract === 'ERC1967Proxy'
      ? 'ERC1967Proxy.sol/ERC1967Proxy.json' // the vendored re-export (out/ERC1967/… is OpenZeppelin's own)
      : `${contract}.sol/${contract}.json`;
  const a = JSON.parse(readFileSync(join(root, 'contracts/out', file), 'utf8')) as {
    deployedBytecode: { object: string; sourceMap?: string };
  };
  return {
    length: parseBytecode(a.deployedBytecode.object).length,
    instructions: instructionCount(a.deployedBytecode.sourceMap),
  };
}
interface Doc {
  network: string;
  admin: Address;
  token: { address: Address };
  erc8004Canonical: boolean;
  identityShared?: boolean;
  contracts: Record<string, Entry>;
  deployer: Address;
  roles: { pauser: Address[]; arbiter: Address[]; scorer?: Address[] };
  trustModels?: Record<string, Hex>;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const path = resolve(arg('deployment') ?? join(root, 'contracts/deployments/aevum-testnet.json'));
  const file = readDeploymentFile(path);
  if (!file) throw new Error(`no deployment file at ${path}`);
  const doc = JSON.parse(readFileSync(path, 'utf8')) as Doc;
  const env = arg('rpc') ? { AEVUM_RPC_URL: arg('rpc')!, LOCAL_RPC_URL: arg('rpc')! } : {};
  const cfg = getNetwork(file.network, {
    env,
    deployment: file,
    require: [
      'identityRegistry',
      'reputationRegistry',
      'validationRegistry',
      'serviceRegistry',
      'chainPePayment',
      'agentPaymentEscrow',
      'trustScoreRegistry',
      'paymentPolicy',
    ],
  });
  const client = createPublicClient({ chain: toViemChain(cfg), transport: http(cfg.rpcUrl) });
  const failures: string[] = [];
  let checks = 0;
  const check = (ok: boolean, what: string) => {
    checks++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
    if (!ok) failures.push(what);
  };
  const read = <T>(address: Address, a: Abi, functionName: string, args: unknown[] = []) =>
    client.readContract({ address, abi: a, functionName, args }) as Promise<T>;
  const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

  await assertChain(cfg, client);
  check(true, `assertChain ${cfg.id} (chain ${cfg.chainId}) at ${cfg.rpcUrl}`);
  check(doc.erc8004Canonical === false, 'erc8004Canonical = false (not the canonical 0x8004… registries)');
  const shared = doc.identityShared === true;
  check(shared === (doc.contracts.identityRegistry!.external === true), `identityShared = ${shared} matches the entry`);
  if (shared && cfg.infra.identityRegistry)
    check(
      doc.contracts.identityRegistry!.proxy!.toLowerCase() === cfg.infra.identityRegistry.toLowerCase(),
      `identity registry = the one in packages/shared ${cfg.infra.identityRegistry}`,
    );
  const c = cfg.contracts;
  const id = c.identityRegistry!;
  const admin = getAddress(doc.admin);

  // code + opcodes: decode only the instructions the artifact's source map describes (bytes after them are data, e.g.
  // string constants, which a strict decoder misreads; same rule as scripts/check-opcodes.ts). The runtime length must
  // match the artifact built from this tree.
  for (const [name, e] of Object.entries(doc.contracts)) {
    const targets: Array<[Address | undefined, string]> = [
      [e.proxy, 'ERC1967Proxy'],
      [e.implementation, e.contract],
      [e.address, e.contract],
    ];
    for (const [a, contract] of targets) {
      if (!a) continue;
      const code = await client.getCode({ address: a });
      check(Boolean(code && code !== '0x'), `${name}: code at ${a} (${contract})`);
      if (!code || code === '0x' || e.external) continue;
      const art = artifact(contract);
      const bytes = parseBytecode(code);
      check(
        bytes.length === art.length,
        `${name}: runtime size ${bytes.length} = artifact ${contract} (${art.length})`,
      );
      const hits = findForbiddenOpcodes(bytes, art.instructions);
      check(hits.length === 0, `${name}: no TLOAD/TSTORE/MCOPY/BLOB* in the runtime code of ${a}`);
    }
  }

  // ERC-8004 registries
  for (const name of ['identityRegistry', 'reputationRegistry', 'validationRegistry']) {
    const e = doc.contracts[name]!;
    const proxy = getAddress(e.proxy!);
    const slot = await client.getStorageAt({ address: proxy, slot: IMPL_SLOT });
    check(eq(`0x${slot!.slice(26)}`, e.implementation!), `${name}: ERC-1967 implementation = ${e.implementation}`);
    const owner = await read<Address>(proxy, ERC8004, 'owner');
    if (e.external) check(!eq(owner, admin), `${name}: not ours, upgradeable by its owner ${owner}`);
    else check(eq(owner, admin), `${name}: owner (UUPS upgrade power) = admin ${admin}`);
    check((await read<string>(proxy, ERC8004, 'getVersion')) === '2.0.0', `${name}: getVersion() = 2.0.0`);
    if (name !== 'identityRegistry') {
      check(eq(await read<Address>(proxy, ERC8004, 'getIdentityRegistry'), id), `${name}: identity registry = ${id}`);
    }
  }
  if (!shared)
    check(eq(await read<Address>(id, ERC8004, 'ownerOf', [0n]), RESERVED_AGENT_OWNER), 'agentId 0 reserved at 0x…dEaD');

  // ChainPe wiring
  const SR = abi('ServiceRegistry');
  const PAY = abi('ChainPePayment');
  const ESC = abi('AgentPaymentEscrow');
  const token = getAddress(doc.token.address);
  check(eq(await read<Address>(c.serviceRegistry!, SR, 'identityRegistry'), id), 'ServiceRegistry.identityRegistry');
  check(eq(await read<Address>(c.serviceRegistry!, SR, 'paymentToken'), token), 'ServiceRegistry.paymentToken');
  check(eq(await read<Address>(c.chainPePayment!, PAY, 'token'), token), 'ChainPePayment.token');
  check(
    eq(await read<Address>(c.chainPePayment!, PAY, 'serviceRegistry'), c.serviceRegistry!),
    'ChainPePayment.serviceRegistry',
  );
  check(eq(await read<Address>(c.chainPePayment!, PAY, 'identityRegistry'), id), 'ChainPePayment.identityRegistry');
  check(eq(await read<Address>(c.agentPaymentEscrow!, ESC, 'token'), token), 'AgentPaymentEscrow.token');
  check(
    eq(await read<Address>(c.agentPaymentEscrow!, ESC, 'serviceRegistry'), c.serviceRegistry!),
    'AgentPaymentEscrow.serviceRegistry',
  );
  check(
    eq(await read<Address>(c.agentPaymentEscrow!, ESC, 'identityRegistry'), id),
    'AgentPaymentEscrow.identityRegistry',
  );
  check(
    eq(await read<Address>(c.agentPaymentEscrow!, ESC, 'validationRegistry'), c.validationRegistry!),
    'AgentPaymentEscrow.validationRegistry',
  );

  // roles (§0.1)
  const POL = abi('PaymentPolicy');
  for (const [name, a, at] of [
    ['ServiceRegistry', SR, c.serviceRegistry!],
    ['ChainPePayment', PAY, c.chainPePayment!],
    ['AgentPaymentEscrow', ESC, c.agentPaymentEscrow!],
    ['PaymentPolicy', POL, c.paymentPolicy!],
  ] as const) {
    check(await read<boolean>(at, a, 'hasRole', [DEFAULT_ADMIN_ROLE, admin]), `${name}: admin has DEFAULT_ADMIN_ROLE`);
    for (const p of doc.roles.pauser) {
      check(await read<boolean>(at, a, 'hasRole', [PAUSER_ROLE, getAddress(p)]), `${name}: ${p} has PAUSER_ROLE`);
    }
  }
  for (const arb of doc.roles.arbiter) {
    check(
      await read<boolean>(c.agentPaymentEscrow!, ESC, 'hasRole', [ARBITER_ROLE, getAddress(arb)]),
      `escrow: ${arb} has ARBITER_ROLE`,
    );
  }
  check(doc.roles.arbiter.length > 0, 'at least one arbiter');
  if (cfg.chainId !== 31337) {
    // four distinct role holders, the admin is not a pauser
    const holders = [admin, ...doc.roles.pauser, ...doc.roles.arbiter, ...(doc.roles.scorer ?? [])].map((a) =>
      getAddress(a),
    );
    check(new Set(holders).size === holders.length, `role holders are distinct (${holders.join(', ')})`);
    for (const [name, a, at] of [
      ['ServiceRegistry', SR, c.serviceRegistry!],
      ['ChainPePayment', PAY, c.chainPePayment!],
      ['AgentPaymentEscrow', ESC, c.agentPaymentEscrow!],
      ['PaymentPolicy', POL, c.paymentPolicy!],
    ] as const) {
      check(!(await read<boolean>(at, a, 'hasRole', [PAUSER_ROLE, admin])), `${name}: admin has no PAUSER_ROLE`);
    }
  }
  // the policy is the trusted payer on both targets
  check(
    eq(await read<Address>(c.chainPePayment!, PAY, 'policyContract'), c.paymentPolicy!),
    'ChainPePayment.policyContract',
  );
  check(
    eq(await read<Address>(c.agentPaymentEscrow!, ESC, 'policyContract'), c.paymentPolicy!),
    'AgentPaymentEscrow.policyContract',
  );

  // TrustScoreRegistry (M4)
  const TSR = abi('TrustScoreRegistry');
  const tsr = c.trustScoreRegistry!;
  const v1 = specHash(MODEL_V1);
  check((await read<bigint>(tsr, TSR, 'MAX_BATCH')) === 50n, 'TrustScoreRegistry.MAX_BATCH = 50');
  check(
    await read<boolean>(tsr, TSR, 'hasRole', [DEFAULT_ADMIN_ROLE, admin]),
    'TrustScoreRegistry: admin has DEFAULT_ADMIN_ROLE',
  );
  check(
    eq(await read<Hex>(tsr, TSR, 'modelSpecHash', [1]), v1),
    `TrustScoreRegistry.modelSpecHash(1) = models/v1.json ${v1}`,
  );
  check(eq(doc.trustModels?.['1'] ?? '', v1), 'deployment file trustModels[1] = models/v1.json specHash');
  const v2 = doc.trustModels?.['2'];
  if (v2) {
    check(
      eq(await read<Hex>(tsr, TSR, 'modelSpecHash', [2]), v2),
      `TrustScoreRegistry.modelSpecHash(2) = deployment file ${v2}`,
    );
    check(eq(v2, specHash(MODEL_V2)), `deployment file trustModels[2] = models/v2.json specHash ${specHash(MODEL_V2)}`);
  }
  const scorers = doc.roles.scorer ?? [];
  check(scorers.length > 0, 'at least one scorer');
  const relayer = process.env.RELAYER_ADDRESS;
  for (const sc of scorers) {
    check(
      await read<boolean>(tsr, TSR, 'hasRole', [SCORER_ROLE, getAddress(sc)]),
      `TrustScoreRegistry: ${sc} has SCORER_ROLE`,
    );
    check(!eq(sc, admin) && !eq(sc, doc.deployer), `scorer ${sc} is a separate key (not the admin/deployer)`);
    if (relayer) check(!eq(sc, relayer), `scorer ${sc} is not the relayer key`);
    check(
      !(await read<boolean>(tsr, TSR, 'hasRole', [DEFAULT_ADMIN_ROLE, getAddress(sc)])),
      `scorer ${sc} has no admin role`,
    );
  }

  // PaymentPolicy
  const pol = c.paymentPolicy!;
  for (const [fnName, want] of [
    ['token', token],
    ['payment', c.chainPePayment!],
    ['escrow', c.agentPaymentEscrow!],
    ['serviceRegistry', c.serviceRegistry!],
    ['trustRegistry', tsr],
    ['identityRegistry', id],
  ] as const) {
    check(eq(await read<Address>(pol, POL, fnName), want), `PaymentPolicy.${fnName} = ${want}`);
  }
  const dom = await read<readonly [Hex, string, string, bigint, Address, Hex, readonly bigint[]]>(
    pol,
    POL,
    'eip712Domain',
  );
  check(
    dom[1] === POLICY_DOMAIN_NAME &&
      dom[2] === POLICY_DOMAIN_VERSION &&
      dom[3] === BigInt(cfg.chainId) &&
      eq(dom[4], pol),
    `PaymentPolicy EIP-712 domain = {${POLICY_DOMAIN_NAME}, ${POLICY_DOMAIN_VERSION}, ${cfg.chainId}, ${pol}}`,
  );
  check(
    eq(await read<Hex>(pol, POL, 'SPEND_TYPEHASH'), SPEND_TYPEHASH),
    'PaymentPolicy.SPEND_TYPEHASH = packages/shared',
  );
  check(
    eq(await read<Hex>(pol, POL, 'APPROVAL_TYPEHASH'), OWNER_APPROVAL_TYPEHASH),
    'PaymentPolicy.APPROVAL_TYPEHASH = packages/shared',
  );
  check(
    eq(await read<Hex>(pol, POL, 'CONSUMER_ACTION_TYPEHASH'), CONSUMER_ACTION_TYPEHASH),
    'PaymentPolicy.CONSUMER_ACTION_TYPEHASH = packages/shared',
  );
  check((await read<bigint>(pol, POL, 'MAX_ALLOWLIST_BATCH')) === 50n, 'PaymentPolicy.MAX_ALLOWLIST_BATCH = 50');
  check((await read<bigint>(pol, POL, 'NO_APPROVAL')) === NO_APPROVAL, 'PaymentPolicy.NO_APPROVAL = uint128 max');
  check(!(await read<boolean>(pol, POL, 'paused')), 'PaymentPolicy is not paused');
  const ALLOWANCE = parseAbi(['function allowance(address,address) view returns (uint256)']);
  for (const t of [c.chainPePayment!, c.agentPaymentEscrow!]) {
    check(
      (await read<bigint>(token, ALLOWANCE, 'allowance', [pol, t])) === 0n,
      `PaymentPolicy has no standing allowance to ${t}`,
    );
  }
  if (process.argv.includes('--fresh')) {
    const BAL = parseAbi(['function balanceOf(address) view returns (uint256)']);
    check((await read<bigint>(token, BAL, 'balanceOf', [pol])) === 0n, 'fresh deploy: the vault holds no tUSD8');
  }

  console.log(`postcheck: ${checks - failures.length}/${checks} checks passed`);
  return failures.length === 0 ? 0 : 1;
}

main().then(
  (code) => (process.exitCode = code),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  },
);
