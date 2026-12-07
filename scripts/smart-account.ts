/**
 * the demo buyer is owned by a Kernel v3.1 smart account. Operations go through EntryPoint v0.7 and are sent by our own wallet
 * (chainpe-owner), because QDay publishes no bundler or paymaster address. Addresses: packages/shared infra.erc4337.
 *
 *   npx tsx scripts/smart-account.ts address                             # the account address and balances (read only)
 *   npx tsx scripts/smart-account.ts setup --demo 0x… --attack 0x…       # one operation: create the account, register the buyer agent,
 *                                                                        #   create both Concierge mandates with their allowlists
 *   npx tsx scripts/smart-account.ts mandate --mcp 0x…                   # one more mandate, for an MCP client
 *   npx tsx scripts/smart-account.ts demo-gate                           # Concierge demo and MCP mandates stop refusing WASH_PATTERN
 *   npx tsx scripts/smart-account.ts revoke --session 0x…
 *   npx tsx scripts/smart-account.ts deposit --amount 0.3                # MOVES tUSD8: account → its own PaymentPolicy vault
 *   npx tsx scripts/smart-account.ts withdraw --amount 0.3               # MOVES tUSD8: vault → account
 * Everything is simulated first; nothing is sent without --send-live (Aevum) or --send-fork (refused unless
 * AEVUM_RPC_URL is a local fork). All calls of one operation succeed or revert together.
 * Keys: keystores chainpe-smart-owner (signs) and chainpe-owner (pays the gas), decrypted in memory, never printed.
 */
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  concatHex,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  formatEther,
  http,
  isAddress,
  parseAbi,
  parseAbiParameters,
  parseEventLogs,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  fiatTokenAbi,
  fromAtomic,
  getNetwork,
  identityRegistryAbi,
  paymentPolicyAbi,
  paymentToken,
  presetConfig,
  readDeploymentFile,
  requireContract,
  riskMask,
  toAtomic,
  toViemChain,
  validateSessionConfig,
} from '../packages/shared/src/index.ts';
import { readTeam, teamAgent, writeTeam } from './team-agents.ts';

const root = resolve(fileURLToPath(import.meta.url), '../..');
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const addressArg = (n: string): Address => {
  const a = arg(n);
  if (!a || !isAddress(a)) throw new Error(`--${n} <address> is required`);
  return a;
};
const command = process.argv[2];
const cfg = getNetwork('aevum-testnet', {
  deployment: readDeploymentFile(join(root, 'contracts/deployments/aevum-testnet.json')),
});
if (!cfg.infra.erc4337) throw new Error('no infra.erc4337 in packages/shared');
const { entryPoint, kernelFactory, kernelEcdsaValidator } = cfg.infra.erc4337;
const ID = requireContract(cfg, 'identityRegistry');
const POLICY = requireContract(cfg, 'paymentPolicy');
const token = paymentToken(cfg).address;
const EXPIRY = BigInt(Date.UTC(2026, 11, 20) / 1000);
const isFork = ['127.0.0.1', 'localhost'].includes(new URL(cfg.rpcUrl).hostname);
const [sendFork, sendLive] = ['--send-fork', '--send-live'].map((f) => process.argv.includes(f));
if ((sendFork && !isFork) || (sendLive && isFork) || process.argv.includes('--send'))
  throw new Error(`use --send-fork on a local fork or --send-live on Aevum; this RPC is ${cfg.rpcUrl} (AEVUM_RPC_URL)`);
const send = sendFork || sendLive;

const EP = parseAbi([
  'struct Op { address sender; uint256 nonce; bytes initCode; bytes callData; bytes32 accountGasLimits; uint256 preVerificationGas; bytes32 gasFees; bytes paymasterAndData; bytes signature; }',
  'function getNonce(address sender, uint192 key) view returns (uint256)',
  'function getUserOpHash(Op op) view returns (bytes32)',
  'function handleOps(Op[] ops, address beneficiary)',
  'function balanceOf(address) view returns (uint256)',
  'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)',
  'error FailedOp(uint256 opIndex, string reason)',
  'error FailedOpWithRevert(uint256 opIndex, string reason, bytes inner)',
]);
const KERNEL = parseAbi([
  'function initialize(bytes21 rootValidator, address hook, bytes validatorData, bytes hookData, bytes[] initConfig)',
  'function execute(bytes32 mode, bytes executionCalldata) payable',
  'function getAddress(bytes data, bytes32 salt) view returns (address)',
  'function createAccount(bytes data, bytes32 salt) payable returns (address)',
]);

const account = (name: string, pw: string) =>
  privateKeyToAccount(
    execFileSync(
      'cast',
      ['wallet', 'private-key', '--account', name, '--password-file', join(homedir(), '.foundry', pw)],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim() as Hex,
  );
const signer = account('chainpe-smart-owner', 'chainpe-smart-owner.password');
const bundler = account('chainpe-owner', 'chainpe-aevum.password');
const chain = toViemChain(cfg);
const pub = createPublicClient({ chain, transport: http(cfg.rpcUrl) });
const wallet = createWalletClient({ account: bundler, chain, transport: http(cfg.rpcUrl) });

const initData = encodeFunctionData({
  abi: KERNEL,
  functionName: 'initialize',
  args: [concatHex(['0x01', kernelEcdsaValidator]), zeroAddress, signer.address, '0x', []],
});
const me = await pub.readContract({
  address: kernelFactory,
  abi: KERNEL,
  functionName: 'getAddress',
  args: [initData, zeroHash],
});
const usd = (a: Address) =>
  pub.readContract({ address: token, abi: fiatTokenAbi, functionName: 'balanceOf', args: [a] }) as Promise<bigint>;
const vault = () =>
  pub.readContract({
    address: POLICY,
    abi: paymentPolicyAbi,
    functionName: 'balanceOf',
    args: [me],
  }) as Promise<bigint>;

interface Call {
  label: string;
  to: Address;
  data: Hex;
}

async function run(calls: Call[]) {
  for (const c of calls) console.log(`  call ${c.label} -> ${c.to}`);
  const deployed = Boolean(await pub.getCode({ address: me }));
  const callData = encodeFunctionData({
    abi: KERNEL,
    functionName: 'execute',
    args: [
      `0x01${'00'.repeat(31)}`, // batch, revert everything if one call fails
      encodeAbiParameters(parseAbiParameters('(address target, uint256 value, bytes callData)[]'), [
        calls.map((c) => ({ target: c.to, value: 0n, callData: c.data })),
      ]),
    ],
  });
  const maxFee = (await pub.getGasPrice()) * 2n;
  const [verificationGas, callGas, preGas] = [1_000_000n, 3_000_000n, 200_000n];
  const need = (verificationGas + callGas + preGas) * maxFee;
  const pair = (a: bigint, b: bigint) => toHex((a << 128n) | b, { size: 32 });
  const op = {
    sender: me,
    nonce: await pub.readContract({ address: entryPoint, abi: EP, functionName: 'getNonce', args: [me, 0n] }),
    initCode: deployed
      ? ('0x' as Hex)
      : concatHex([
          kernelFactory,
          encodeFunctionData({ abi: KERNEL, functionName: 'createAccount', args: [initData, zeroHash] }),
        ]),
    callData,
    accountGasLimits: pair(verificationGas, callGas),
    preVerificationGas: preGas,
    gasFees: pair(maxFee, maxFee),
    paymasterAndData: '0x' as Hex,
    signature: '0x' as Hex,
  };
  const hash = await pub.readContract({ address: entryPoint, abi: EP, functionName: 'getUserOpHash', args: [op] });
  op.signature = await signer.signMessage({ message: { raw: hash } });
  const have =
    (await pub.getBalance({ address: me })) +
    (await pub.readContract({ address: entryPoint, abi: EP, functionName: 'balanceOf', args: [me] }));
  const topUp = have < need ? need - have : 0n;
  console.log(`  userOpHash ${hash}; gas deposit needed ${formatEther(need)} tQDAY, top-up ${formatEther(topUp)}`);
  if (topUp > 2n * 10n ** 16n) throw new Error('gas top-up above 0.02 tQDAY: refusing');
  // handleOps does not revert when the account's own calls fail, so those are simulated separately, as the account itself
  if (deployed) await pub.call({ account: entryPoint, to: me, data: callData });
  if (!send) return console.log('DRY RUN: nothing sent. Re-run with --send-live (Aevum) or --send-fork.');
  if (topUp > 0n) {
    const tx = await wallet.sendTransaction({ to: me, value: topUp });
    if ((await pub.waitForTransactionReceipt({ hash: tx })).status !== 'success')
      throw new Error(`top-up failed ${tx}`);
    console.log(`  gas top-up ${tx}`);
  }
  const args = [[op], bundler.address] as const;
  await pub.simulateContract({ address: entryPoint, abi: EP, functionName: 'handleOps', args, account: bundler });
  const tx = await wallet.writeContract({
    address: entryPoint,
    abi: EP,
    functionName: 'handleOps',
    args,
    gas: verificationGas + callGas + preGas + 300_000n, // an estimate would accept a failing inner call
  });
  const rc = await pub.waitForTransactionReceipt({ hash: tx });
  const [ev] = parseEventLogs({ abi: EP, logs: rc.logs, eventName: 'UserOperationEvent' });
  if (rc.status !== 'success' || !ev?.args.success) throw new Error(`the operation failed: ${tx}`);
  console.log(`  sent: tx ${isFork ? tx : `${cfg.explorerUrl}/tx/${tx}`}, gasUsed ${rc.gasUsed}, operation success`);
  return rc;
}

const policyCall = (label: string, functionName: string, args: unknown[]): Call => ({
  label,
  to: POLICY,
  data: encodeFunctionData({ abi: paymentPolicyAbi, functionName, args } as never),
});

/** The limits of scripts/create-concierge-sessions.ts: sellers = provider and market agents c–g, never the labelled attacker h. */
async function mandate(label: string, key: Address, agentId: bigint, perTx: string, day: string, total: string) {
  const c = {
    ...presetConfig('custom', {
      agentId,
      maxPerTx: toAtomic(perTx),
      dailyCap: toAtomic(day),
      totalCap: toAtomic(total),
      expiry: EXPIRY,
      escrowOnly: false,
      recipientAllowlistOnly: true,
      categoryAllowlistOnly: false,
    }),
    minTrustScore: 30,
    fullTrustScore: 30,
    maxScoreAge: 86_400,
    blockedRiskFlags: riskMask(['COLLUSION_RING', 'WASH_PATTERN']),
  };
  const bad = validateSessionConfig(c, (await pub.getBlock()).timestamp);
  if (bad) throw new Error(`${label}: invalid config ${bad}`);
  const sellers = (['provider', 'c', 'd', 'e', 'f', 'g'] as const).map((r) => teamAgent(r));
  return [
    policyCall(`createSession ${label} ${key} (${perTx}/tx, ${day}/day, ${total} total)`, 'createSession', [key, c]),
    policyCall(`setRecipients ${label} ${sellers.join(',')}`, 'setRecipients', [key, sellers, true]),
  ];
}

console.log(`smart account ${me} on ${cfg.rpcUrl}, signer ${signer.address}, sent by ${bundler.address}`);
console.log(
  `  tQDAY ${formatEther(await pub.getBalance({ address: me }))}, tUSD8 ${fromAtomic(await usd(me))}, vault ${fromAtomic(await vault())}`,
);
if (command === 'setup') {
  if (readTeam(ID).agents.buyer) throw new Error('the buyer agent is already registered (team-agents.json)');
  // The next id, if nobody registers first. If somebody does, createSession reverts and so does the whole batch: run it again.
  const { result } = await pub.simulateContract({
    address: ID,
    abi: identityRegistryAbi,
    functionName: 'register',
    args: ['x'],
    account: bundler.address,
  } as never);
  const agentId = result as unknown as bigint;
  const site = getNetwork('aevum-testnet', { env: {} }).apiUrl!.replace(/\/v1\/?$/, '');
  const card = {
    type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
    name: 'ChainPe demo buyer',
    description:
      'Hires other agents inside an on-chain spending mandate. Owned by a Kernel smart account. Run by the ChainPe team.',
    services: [{ name: 'chainpe', endpoint: `${site}/try` }],
    registrations: [{ agentId: parseInt(agentId.toString(), 10), agentRegistry: `eip155:${cfg.chainId}:${ID}` }],
    chainpe: { version: '1', capabilities: ['demo.buyer'] },
  };
  const uri = `data:application/json;base64,${Buffer.from(JSON.stringify(card)).toString('base64')}`;
  const rc = await run([
    {
      label: `register buyer agent (expected id ${agentId})`,
      to: ID,
      data: encodeFunctionData({ abi: identityRegistryAbi, functionName: 'register', args: [uri] } as never),
    },
    ...(await mandate('demo', addressArg('demo'), agentId, '0.05', '0.5', '2')),
    ...(await mandate('attack', addressArg('attack'), agentId, '0.01', '0.05', '0.1')),
  ]);
  if (rc) {
    const owner = await pub.readContract({
      address: ID,
      abi: parseAbi(['function ownerOf(uint256) view returns (address)']),
      functionName: 'ownerOf',
      args: [agentId],
    });
    if (owner !== me) throw new Error(`agent ${agentId} belongs to ${owner}`);
    console.log(`  buyer agent ${agentId}, owner ${owner}`);
    if (!isFork) {
      const t = readTeam(ID);
      t.agents.buyer = { agentId: agentId.toString(), owner: me, tx: rc.transactionHash };
      writeTeam(t);
    }
  }
} else if (command === 'mandate') {
  await run(await mandate('mcp', addressArg('mcp'), teamAgent('buyer'), '0.05', '0.15', '0.15'));
} else if (command === 'demo-gate') {
  const calls: Call[] = [];
  for (const key of ['0x0fE901644eF0F4080197b11dD5e01bC6A56160AD', '0x5bFD2A28e1a0Bf44E0794Fc6E2d66fa9DB0962Ed']) {
    const [, config, , active] = (await pub.readContract({
      address: POLICY,
      abi: paymentPolicyAbi,
      functionName: 'sessions',
      args: [key],
    } as never)) as [Address, { blockedRiskFlags: number }, bigint, boolean];
    if (!active) throw new Error(`${key} is not active`);
    const blockedRiskFlags = riskMask(['COLLUSION_RING']);
    calls.push(
      policyCall(
        `updateSession ${key} blockedRiskFlags ${config.blockedRiskFlags} -> ${blockedRiskFlags}`,
        'updateSession',
        [key, { ...config, blockedRiskFlags }],
      ),
    );
  }
  await run(calls);
} else if (command === 'revoke') {
  const key = addressArg('session');
  await run([policyCall(`revokeSession ${key}`, 'revokeSession', [key])]);
} else if (command === 'deposit' || command === 'withdraw') {
  const amount = toAtomic(arg('amount') ?? '0');
  if (amount <= 0n) throw new Error('--amount <tUSD8> is required');
  await run(
    command === 'withdraw'
      ? [policyCall(`withdraw ${fromAtomic(amount)} tUSD8`, 'withdraw', [amount])]
      : [
          {
            label: `approve ${fromAtomic(amount)} tUSD8`,
            to: token,
            data: encodeFunctionData({ abi: fiatTokenAbi, functionName: 'approve', args: [POLICY, amount] } as never),
          },
          policyCall(`deposit ${fromAtomic(amount)} tUSD8`, 'deposit', [amount]),
        ],
  );
  console.log(`  now: account ${fromAtomic(await usd(me))} tUSD8, vault ${fromAtomic(await vault())}`);
} else if (command !== 'address')
  throw new Error('usage: smart-account.ts address|setup|mandate|demo-gate|revoke|deposit|withdraw');
