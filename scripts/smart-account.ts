/**
 * the demo buyer is owned by a Kernel v3.1 smart account. Operations go through EntryPoint v0.7, either through QDay's public bundler
 * (--bundler: bundler.qday.info, Rundler; no paymaster, the account pays from its EntryPoint deposit) or sent by our own wallet
 * (--self-send, the default: chainpe-owner calls handleOps). Addresses and the bundler URL: packages/shared infra.erc4337.
 *
 *   npx tsx scripts/smart-account.ts address                             # the account address and balances (read only)
 *   npx tsx scripts/smart-account.ts setup --demo 0x… --attack 0x…       # one operation: create the account, register the buyer agent,
 *                                                                        #   create both Concierge mandates with their allowlists
 *   npx tsx scripts/smart-account.ts mandate --mcp 0x…                   # one more mandate, for an MCP client
 *   npx tsx scripts/smart-account.ts judging --demo 0x…                  # the judging-window demo mandate (JUDGING below)
 *   npx tsx scripts/smart-account.ts recipients --session 0x…            # re-allow the sellers already allowed: no state change, an event
 *   npx tsx scripts/smart-account.ts attack-proof --session 0x…          # a session for prove-onchain-refusal.ts (attack caps, 2026-12-31)
 *   npx tsx scripts/smart-account.ts approval-proof --session 0x…        # B-2: judging caps, owner approval above 0.005
 *   npx tsx scripts/smart-account.ts approve --intent <uuid>             # B-2: the account co-signs one waiting payment (ERC-1271)
 *   npx tsx scripts/smart-account.ts outside --session 0x… --agent <id>  # B-5: one new seller only, trust gate off, 0.01/0.02/0.02, escrow only
 *   npx tsx scripts/smart-account.ts freeze | unfreeze                   # every session of the account stops (OwnerFrozen) / resumes
 *   npx tsx scripts/smart-account.ts demo-gate                           # Concierge demo and MCP mandates stop refusing WASH_PATTERN
 *   npx tsx scripts/smart-account.ts revoke --session 0x…
 *   npx tsx scripts/smart-account.ts deposit --amount 0.3                # MOVES tUSD8: account → its own PaymentPolicy vault
 *   npx tsx scripts/smart-account.ts withdraw --amount 0.3               # MOVES tUSD8: vault → account
 *   npx tsx scripts/smart-account.ts gas-deposit --amount 0.01           # tQDAY from chainpe-owner → EntryPoint.depositTo(account)
 * Add --bundler to any operation to send it through the bundler. Everything is simulated first; nothing is sent without --send-live
 * (Aevum) or --send-fork (refused unless AEVUM_RPC_URL is a local fork; --bundler is refused on a fork). The RPC and its chain id are
 * checked before anything else. All calls of one operation succeed or revert together.
 * Keys: keystores chainpe-smart-owner (signs) and chainpe-owner (pays the gas when self-sending), decrypted in memory, never printed.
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
  hashTypedData,
  http,
  isAddress,
  parseAbi,
  parseAbiParameters,
  parseEther,
  parseEventLogs,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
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
/** Judging window (Dec 12–14): the /try demo mandate. Same per-payment cap, allowlist and trust gate as `setup`; more room per day and in total. */
const JUDGING = {
  perTx: '0.05',
  day: '2',
  total: '10',
  expiry: BigInt(Date.UTC(2026, 11, 31) / 1000),
  // the live demo gate since `demo-gate` (KNOWN_LIMITS L-7): WASH_PATTERN is accepted so that a busy judging day does not refuse hires
  blocked: ['COLLUSION_RING'] as const,
};
const isFork = ['127.0.0.1', 'localhost'].includes(new URL(cfg.rpcUrl).hostname);
const [sendFork, sendLive] = ['--send-fork', '--send-live'].map((f) => process.argv.includes(f));
if ((sendFork && !isFork) || (sendLive && isFork) || process.argv.includes('--send'))
  throw new Error(`use --send-fork on a local fork or --send-live on Aevum; this RPC is ${cfg.rpcUrl} (AEVUM_RPC_URL)`);
const send = sendFork || sendLive;
const viaBundler = process.argv.includes('--bundler');
if (viaBundler && process.argv.includes('--self-send')) throw new Error('--bundler or --self-send, not both');
if (viaBundler && isFork) throw new Error('--bundler sends to the public bundler: not on a local fork');
// The RPC check comes first: a rehearsal with a misnamed override variable once sent real transactions.
const rpcChainId = await createPublicClient({ transport: http(cfg.rpcUrl) }).getChainId();
console.log(`RPC ${cfg.rpcUrl} (AEVUM_RPC_URL ${process.env.AEVUM_RPC_URL ? 'set' : 'unset'}), chain id ${rpcChainId}`);
if (rpcChainId !== cfg.chainId || (!isFork && cfg.rpcUrl !== 'https://rpc-test.qday.info'))
  throw new Error(`refusing: expected https://rpc-test.qday.info (chain ${cfg.chainId}) or a local fork`);

const EP = parseAbi([
  'struct Op { address sender; uint256 nonce; bytes initCode; bytes callData; bytes32 accountGasLimits; uint256 preVerificationGas; bytes32 gasFees; bytes paymasterAndData; bytes signature; }',
  'function getNonce(address sender, uint192 key) view returns (uint256)',
  'function getUserOpHash(Op op) view returns (bytes32)',
  'function handleOps(Op[] ops, address beneficiary)',
  'function balanceOf(address) view returns (uint256)',
  'function depositTo(address account) payable',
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
  // handleOps does not revert when the account's own calls fail, so those are simulated separately, as the account itself
  if (deployed) await pub.call({ account: entryPoint, to: me, data: callData });
  const base = {
    sender: me,
    nonce: await pub.readContract({ address: entryPoint, abi: EP, functionName: 'getNonce', args: [me, 0n] }),
    factoryData: deployed
      ? undefined
      : encodeFunctionData({ abi: KERNEL, functionName: 'createAccount', args: [initData, zeroHash] }),
    callData,
  };
  return viaBundler ? runViaBundler(base) : runSelfSent(base);
}

const pair = (a: bigint, b: bigint) => toHex((a << 128n) | b, { size: 32 });

interface UserOp {
  sender: Address;
  nonce: bigint;
  factoryData?: Hex; // undefined: the account exists (no initCode)
  callData: Hex;
  verificationGasLimit: bigint;
  callGasLimit: bigint;
  preVerificationGas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  signature: Hex;
}
type OpBase = Pick<UserOp, 'sender' | 'nonce' | 'factoryData' | 'callData'>;

/** The packed v0.7 form that EntryPoint.handleOps and getUserOpHash take. */
const packed = (u: UserOp) => ({
  sender: u.sender,
  nonce: u.nonce,
  initCode: u.factoryData ? concatHex([kernelFactory, u.factoryData]) : ('0x' as Hex),
  callData: u.callData,
  accountGasLimits: pair(u.verificationGasLimit, u.callGasLimit),
  preVerificationGas: u.preVerificationGas,
  gasFees: pair(u.maxPriorityFeePerGas, u.maxFeePerGas),
  paymasterAndData: '0x' as Hex,
  signature: u.signature,
});

/** The unpacked v0.7 JSON-RPC form that bundlers take (ERC-7769). */
const unpacked = (u: UserOp) => ({
  sender: u.sender,
  nonce: toHex(u.nonce),
  ...(u.factoryData ? { factory: kernelFactory, factoryData: u.factoryData } : {}),
  callData: u.callData,
  callGasLimit: toHex(u.callGasLimit),
  verificationGasLimit: toHex(u.verificationGasLimit),
  preVerificationGas: toHex(u.preVerificationGas),
  maxFeePerGas: toHex(u.maxFeePerGas),
  maxPriorityFeePerGas: toHex(u.maxPriorityFeePerGas),
  signature: u.signature,
});

async function sign(u: UserOp): Promise<Hex> {
  const hash = await pub.readContract({
    address: entryPoint,
    abi: EP,
    functionName: 'getUserOpHash',
    args: [packed(u)],
  });
  u.signature = await signer.signMessage({ message: { raw: hash } });
  return hash;
}

/** The old path: our own wallet (chainpe-owner) calls handleOps and is the beneficiary. */
async function runSelfSent(b: OpBase) {
  const maxFee = (await pub.getGasPrice()) * 2n;
  const [verificationGas, callGas, preGas] = [1_000_000n, 3_000_000n, 200_000n];
  const need = (verificationGas + callGas + preGas) * maxFee;
  const op: UserOp = {
    ...b,
    verificationGasLimit: verificationGas,
    callGasLimit: callGas,
    preVerificationGas: preGas,
    maxFeePerGas: maxFee,
    maxPriorityFeePerGas: maxFee,
    signature: '0x',
  };
  const hash = await sign(op);
  const have =
    (await pub.getBalance({ address: me })) +
    (await pub.readContract({ address: entryPoint, abi: EP, functionName: 'balanceOf', args: [me] }));
  const topUp = have < need ? need - have : 0n;
  console.log(
    `  self-send: userOpHash ${hash}; gas deposit needed ${formatEther(need)} tQDAY, top-up ${formatEther(topUp)}`,
  );
  if (topUp > 2n * 10n ** 16n) throw new Error('gas top-up above 0.02 tQDAY: refusing');
  if (!send) return console.log('DRY RUN: nothing sent. Re-run with --send-live (Aevum) or --send-fork.');
  if (topUp > 0n) {
    const tx = await wallet.sendTransaction({ to: me, value: topUp });
    if ((await pub.waitForTransactionReceipt({ hash: tx })).status !== 'success')
      throw new Error(`top-up failed ${tx}`);
    console.log(`  gas top-up ${tx}`);
  }
  const args = [[packed(op)], bundler.address] as const;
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

/** One JSON-RPC call; an error answer becomes an exception with the bundler's own code and message. */
async function jsonRpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  const j = (await r.json().catch(() => null)) as {
    result?: T;
    error?: { code: number; message: string; data?: unknown };
  } | null;
  if (!j) throw new Error(`${method}: HTTP ${r.status}, no JSON`);
  if (j.error)
    throw new Error(
      `${method}: ${j.error.code} ${j.error.message}${j.error.data ? ` ${JSON.stringify(j.error.data)}` : ''}`,
    );
  return j.result as T;
}

/**
 * A real 65-byte ECDSA signature for the estimate, by a throwaway key: it recovers to a stranger, so Kernel's validator answers "invalid
 * signature" (the estimate tolerates that) instead of reverting, and it costs the same verification gas as the owner's.
 */
const dummySignature = () => privateKeyToAccount(generatePrivateKey()).signMessage({ message: { raw: zeroHash } });

/** QDay's bundler: gas limits from eth_estimateUserOperationGas, fees from the RPC and the bundler's minimum, no paymaster. */
async function runViaBundler(b: OpBase) {
  const url = cfg.infra.erc4337?.bundlerUrl;
  if (!url) throw new Error('no infra.erc4337.bundlerUrl in packages/shared');
  const [bChain, eps] = await Promise.all([
    jsonRpc<Hex>(url, 'eth_chainId', []),
    jsonRpc<Address[]>(url, 'eth_supportedEntryPoints', []),
  ]);
  console.log(`  bundler ${url}: chain id ${Number(bChain)}, entry points ${eps.join(',')}`);
  if (Number(bChain) !== cfg.chainId || !eps.some((e) => e.toLowerCase() === entryPoint.toLowerCase()))
    throw new Error('the bundler is on another chain or does not support our EntryPoint');

  const [bundlerMin, rpcPrio, block] = await Promise.all([
    jsonRpc<Hex>(url, 'rundler_maxPriorityFeePerGas', []).then(BigInt),
    jsonRpc<Hex>(cfg.rpcUrl, 'eth_maxPriorityFeePerGas', []).then(BigInt),
    pub.getBlock(),
  ]);
  const prio = ((bundlerMin > rpcPrio ? bundlerMin : rpcPrio) * 12n) / 10n; // 20% over the bundler's stated minimum
  const maxFee = (block.baseFeePerGas ?? 0n) * 2n + prio;
  console.log(
    `  fees: base ${block.baseFeePerGas} wei, bundler min priority ${bundlerMin}, RPC priority ${rpcPrio} -> priority ${prio}, max ${maxFee}`,
  );

  const op: UserOp = {
    ...b,
    verificationGasLimit: 0n,
    callGasLimit: 0n,
    preVerificationGas: 0n,
    maxFeePerGas: 0n, // zero fees: the estimate does not depend on the account's deposit
    maxPriorityFeePerGas: 0n,
    signature: await dummySignature(),
  };
  const est = await jsonRpc<Record<string, Hex>>(url, 'eth_estimateUserOperationGas', [unpacked(op), entryPoint]);
  console.log(`  bundler estimate ${JSON.stringify(est)}`);
  const bump = (h: Hex | undefined, pct: bigint) => {
    if (!h) throw new Error('incomplete gas estimate');
    return (BigInt(h) * (100n + pct)) / 100n;
  };
  op.verificationGasLimit = bump(est.verificationGasLimit, 20n);
  op.callGasLimit = bump(est.callGasLimit, 20n);
  op.preVerificationGas = bump(est.preVerificationGas, 10n);
  op.maxFeePerGas = maxFee;
  op.maxPriorityFeePerGas = prio;

  const need = (op.verificationGasLimit + op.callGasLimit + op.preVerificationGas) * maxFee;
  const deposit = await pub.readContract({ address: entryPoint, abi: EP, functionName: 'balanceOf', args: [me] });
  console.log(
    `  EntryPoint deposit of ${me}: ${formatEther(deposit)} tQDAY; this operation may charge up to ${formatEther(need)}`,
  );
  const hash = await sign(op);
  console.log(`  userOpHash ${hash}`);
  console.log(`  UserOperation ${JSON.stringify(unpacked(op))}`);
  if (deposit < need) {
    const amount = formatEther(((need - deposit) * 3n) / 2n);
    console.log(
      `STOP: the deposit is short. Top it up (gas only, from chainpe-owner), after a go:\n` +
        `  npx tsx scripts/smart-account.ts gas-deposit --amount ${amount} --send-live\n` +
        `  (EntryPoint ${entryPoint}.depositTo(${me}) with ${amount} tQDAY)`,
    );
    return;
  }
  if (!send)
    return console.log('DRY RUN: nothing sent. Re-run with --bundler --send-live to send it through the bundler.');

  const sent = await jsonRpc<Hex>(url, 'eth_sendUserOperation', [unpacked(op), entryPoint]);
  if (sent.toLowerCase() !== hash.toLowerCase()) throw new Error(`the bundler returned another userOpHash: ${sent}`);
  console.log(`  accepted by the bundler: ${sent}; waiting for the bundle (60 s max)`);
  type Receipt = { success: boolean; reason?: string; receipt: { transactionHash: Hex; from: Address } };
  let r: Receipt | null = null;
  for (const t0 = Date.now(); !r && Date.now() - t0 < 60_000;) {
    r = await jsonRpc<Receipt | null>(url, 'eth_getUserOperationReceipt', [sent]);
    if (!r) await new Promise((res) => setTimeout(res, 2_000));
  }
  if (!r)
    throw new Error(
      `no receipt within 60 s for ${sent}. It may still be mined: query eth_getUserOperationReceipt again before retrying (same nonce).`,
    );
  const tx = r.receipt.transactionHash;
  const rc = await pub.waitForTransactionReceipt({ hash: tx });
  const ev = parseEventLogs({ abi: EP, logs: rc.logs, eventName: 'UserOperationEvent' }).find(
    (e) => e.args.userOpHash.toLowerCase() === hash.toLowerCase(),
  );
  console.log(
    `  bundle tx ${cfg.explorerUrl}/tx/${tx}, sent by the bundler ${rc.from}, gasUsed ${rc.gasUsed}, status ${rc.status}`,
  );
  if (rc.status !== 'success' || !ev) throw new Error(`no UserOperationEvent for ${hash} in ${tx}`);
  if (ev.args.sender.toLowerCase() !== me.toLowerCase())
    throw new Error(`the event is for ${ev.args.sender}, not ${me}`);
  if (!ev.args.success || !r.success)
    throw new Error(`THE OPERATION FAILED INSIDE (UserOperationEvent.success = false): ${tx} ${r.reason ?? ''}`);
  if ([bundler.address, signer.address].some((a) => a.toLowerCase() === rc.from.toLowerCase()))
    console.log('  NOTE: the bundle was sent by one of our own addresses');
  console.log(
    `  operation success: UserOperationEvent.success = true, actualGasCost ${formatEther(ev.args.actualGasCost)} tQDAY`,
  );
  return rc;
}

const policyCall = (label: string, functionName: string, args: unknown[]): Call => ({
  label,
  to: POLICY,
  data: encodeFunctionData({ abi: paymentPolicyAbi, functionName, args } as never),
});

/** The limits of scripts/create-concierge-sessions.ts: sellers = provider and market agents c–g, never the labelled attacker h. */
/** a scoped API key for `who` by SIWE (POST /auth/nonce, /auth/verify, /keys); printed nowhere */
async function apiKey(api: string, who: ReturnType<typeof privateKeyToAccount>, name: string): Promise<string> {
  const post = async (path: string, body: unknown, cookie?: string) => {
    const r = await fetch(`${api}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
    return { json: (await r.json()) as Record<string, string>, cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const n = await post('/auth/nonce', { address: who.address });
  const v = await post('/auth/verify', {
    message: n.json.message,
    signature: await who.signMessage({ message: n.json.message! }),
  });
  return (await post('/keys', { name, scopes: ['read', 'intents:write'] }, v.cookie)).json.key!;
}

async function mandate(
  label: string,
  key: Address,
  agentId: bigint,
  perTx: string,
  day: string,
  total: string,
  expiry = EXPIRY,
  blocked: readonly ('COLLUSION_RING' | 'WASH_PATTERN')[] = ['COLLUSION_RING', 'WASH_PATTERN'],
  extra: { approvalThreshold?: bigint } = {},
) {
  const c = {
    ...presetConfig('custom', {
      agentId,
      maxPerTx: toAtomic(perTx),
      dailyCap: toAtomic(day),
      totalCap: toAtomic(total),
      expiry,
      escrowOnly: false,
      recipientAllowlistOnly: true,
      categoryAllowlistOnly: false,
    }),
    minTrustScore: 30,
    fullTrustScore: 30,
    maxScoreAge: 86_400,
    blockedRiskFlags: riskMask(blocked),
    ...extra,
  };
  const bad = validateSessionConfig(c, (await pub.getBlock()).timestamp);
  if (bad) throw new Error(`${label}: invalid config ${bad}`);
  const approval =
    extra.approvalThreshold !== undefined ? `, owner approval above ${fromAtomic(extra.approvalThreshold)}` : '';
  const sellers = (['provider', 'c', 'd', 'e', 'f', 'g'] as const).map((r) => teamAgent(r));
  return [
    policyCall(
      `createSession ${label} ${key} (${perTx}/tx, ${day}/day, ${total} total, expiry ${new Date(Number(expiry) * 1000).toISOString()}, blocked flags ${c.blockedRiskFlags}${approval})`,
      'createSession',
      [key, c],
    ),
    policyCall(`setRecipients ${label} ${sellers.join(',')}`, 'setRecipients', [key, sellers, true]),
  ];
}

console.log(
  `smart account ${me} on ${cfg.rpcUrl}, signer ${signer.address}, sent by ${viaBundler ? `the bundler (${cfg.infra.erc4337.bundlerUrl})` : bundler.address}`,
);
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
} else if (command === 'judging') {
  const { perTx, day, total, expiry, blocked } = JUDGING;
  await run(await mandate('judging', addressArg('demo'), teamAgent('buyer'), perTx, day, total, expiry, blocked));
} else if (command === 'attack-proof') {
  // the same caps as the attack mandate: a 5 tUSD8 pay() from this key must revert with OverPerTxCap
  await run(
    await mandate('attack-proof', addressArg('session'), teamAgent('buyer'), '0.01', '0.05', '0.1', JUDGING.expiry),
  );
} else if (command === 'approval-proof') {
  // B-2: judging caps, but every payment above 0.005 tUSD8 waits for the owner's OwnerApproval (approve below)
  await run(
    await mandate(
      'approval-proof',
      addressArg('session'),
      teamAgent('buyer'),
      '0.05',
      '0.1',
      '0.1',
      JUDGING.expiry,
      JUDGING.blocked,
      {
        approvalThreshold: toAtomic('0.005'),
      },
    ),
  );
} else if (command === 'approve') {
  // B-2: the smart account co-signs one waiting payment. Kernel checks it with ERC-1271: the signer signs Kernel's wrapped EIP-712 hash,
  // prefixed by 0x00 (the root validator). The API and PaymentPolicy verify it against the session owner on chain, not the caller.
  // No transaction from here: once the API holds the OwnerApproval, the relayer submits the payment (that is the money move).
  const intentId = arg('intent') ?? '';
  if (!/^[0-9a-f-]{36}$/.test(intentId)) throw new Error('--intent <uuid> (printed by chainpe pay … --wait-approval)');
  const api = getNetwork('aevum-testnet', { env: {} }).apiUrl!;
  const key = await apiKey(api, signer, 'approval-proof');
  const auth = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const i = (await (await fetch(`${api}/payments/intents/${intentId}`, { headers: auth })).json()) as {
    status: string;
    viaPolicy: boolean;
    intent: { amount: string; payeeAgentId: string };
    typedData?: { owner?: string; ownerApproval?: Parameters<typeof hashTypedData>[0] };
  };
  const td = i.typedData?.ownerApproval;
  if (!i.viaPolicy || !td) throw new Error(`intent ${intentId} is not a vault payment`);
  if (i.typedData?.owner?.toLowerCase() !== me.toLowerCase())
    throw new Error(`the session owner is ${i.typedData?.owner}, not ${me}`);
  console.log(
    `  intent ${intentId}: ${i.status}, ${fromAtomic(BigInt(i.intent.amount))} tUSD8 to agent #${i.intent.payeeAgentId}`,
  );
  if (i.status !== 'awaiting_approval') throw new Error(`intent is ${i.status}, not awaiting approval`);
  const digest = hashTypedData(td);
  const d = await pub.readContract({
    address: me,
    abi: parseAbi(['function eip712Domain() view returns (bytes1,string,string,uint256,address,bytes32,uint256[])']),
    functionName: 'eip712Domain',
  });
  const wrapped = hashTypedData({
    domain: { name: d[1], version: d[2], chainId: d[3], verifyingContract: d[4] },
    types: { Kernel: [{ name: 'hash', type: 'bytes32' }] },
    primaryType: 'Kernel',
    message: { hash: digest },
  });
  const ownerSignature = concatHex(['0x00', await signer.sign({ hash: wrapped })]);
  const magic = await pub.readContract({
    address: me,
    abi: parseAbi(['function isValidSignature(bytes32, bytes) view returns (bytes4)']),
    functionName: 'isValidSignature',
    args: [digest, ownerSignature],
  });
  console.log(
    `  OwnerApproval ${digest}: Kernel isValidSignature → ${magic}${magic === '0x1626ba7e' ? ' (valid)' : ''}`,
  );
  if (magic !== '0x1626ba7e') throw new Error('Kernel does not accept this signature');
  if (!send)
    console.log(
      'DRY RUN: nothing sent. Re-run with --send-live to hand the approval to the API (the relayer then pays).',
    );
  else {
    const r = await fetch(`${api}/payments/intents/${intentId}/authorize`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ ownerSignature }),
    });
    console.log(`  authorize: HTTP ${r.status} ${JSON.stringify(await r.json())}`);
    if (!r.ok) throw new Error('the API refused the approval');
  }
} else if (command === 'outside') {
  // B-5: a mandate for one new, unscored seller (an outside API sold with `chainpe wrap`). A new agent has confidence 0, so a trust
  // gate would refuse it (TrustScoreMissing); here the owner allows that one agent by id instead, with the gate off and tiny caps.
  const key = addressArg('session');
  const agentId = BigInt(arg('agent') ?? '0');
  if (agentId <= 0n) throw new Error('--agent <the new seller agent id>');
  const c = presetConfig('custom', {
    agentId: teamAgent('buyer'),
    maxPerTx: toAtomic('0.01'),
    dailyCap: toAtomic('0.02'),
    totalCap: toAtomic('0.02'),
    expiry: JUDGING.expiry,
    escrowOnly: true,
    recipientAllowlistOnly: true,
    categoryAllowlistOnly: false,
  });
  const bad = validateSessionConfig(c, (await pub.getBlock()).timestamp);
  if (bad) throw new Error(`outside: invalid config ${bad}`);
  await run([
    policyCall(
      `createSession outside ${key} (0.01/tx, 0.02/day, 0.02 total, escrow only, trust gate off, expiry ${new Date(Number(JUDGING.expiry) * 1000).toISOString()})`,
      'createSession',
      [key, c],
    ),
    policyCall(`setRecipients outside ${agentId} (this seller only)`, 'setRecipients', [key, [agentId], true]),
  ]);
} else if (command === 'freeze' || command === 'unfreeze') {
  await run([policyCall(`${command}() for every session of ${me}`, command, [])]);
} else if (command === 'recipients') {
  // re-allows the sellers the session already allows: storage unchanged, one RecipientsSet event (a harmless, visible operation)
  const key = addressArg('session');
  const sellers = (['provider', 'c', 'd', 'e', 'f', 'g'] as const).map((r) => teamAgent(r));
  for (const id of sellers) {
    const ok = await pub.readContract({
      address: POLICY,
      abi: parseAbi(['function recipientAllowed(address, uint256) view returns (bool)']),
      functionName: 'recipientAllowed',
      args: [key, id],
    });
    if (ok !== true) throw new Error(`agent ${id} is not allowed on ${key} yet: this would change the allowlist`);
  }
  await run([
    policyCall(`setRecipients ${key} ${sellers.join(',')} (already allowed: no change)`, 'setRecipients', [
      key,
      sellers,
      true,
    ]),
  ]);
} else if (command === 'gas-deposit') {
  const amount = parseEther(arg('amount') ?? '0');
  if (amount <= 0n || amount > parseEther('0.05')) throw new Error('--amount <tQDAY>, at most 0.05');
  const deposit = await pub.readContract({ address: entryPoint, abi: EP, functionName: 'balanceOf', args: [me] });
  console.log(
    `  EntryPoint ${entryPoint}.depositTo(${me}) with ${formatEther(amount)} tQDAY from ${bundler.address}; deposit now ${formatEther(deposit)}`,
  );
  if (!send) console.log('DRY RUN: nothing sent. Re-run with --send-live.');
  else {
    const tx = await wallet.writeContract({
      address: entryPoint,
      abi: EP,
      functionName: 'depositTo',
      args: [me],
      value: amount,
    });
    const rc = await pub.waitForTransactionReceipt({ hash: tx });
    if (rc.status !== 'success') throw new Error(`depositTo failed ${tx}`);
    const after = await pub.readContract({ address: entryPoint, abi: EP, functionName: 'balanceOf', args: [me] });
    console.log(`  sent: ${cfg.explorerUrl}/tx/${tx}; deposit now ${formatEther(after)} tQDAY`);
  }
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
  throw new Error(
    'usage: smart-account.ts address|setup|mandate|judging|attack-proof|approval-proof|approve|outside|recipients|freeze|unfreeze|demo-gate|revoke|deposit|withdraw|gas-deposit',
  );
