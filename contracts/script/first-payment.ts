/**
 * First real tUSD8 payment, on the M2 deployment: register a provider
 * agent on the ERC-8004 IdentityRegistry (`register(agentURI, metadata)`), publish a 0.05 tUSD8 DIRECT service on
 * ServiceRegistry, have the payer
 * sign ReceiveWithAuthorization (nonce = intentHash), and settle with settleWithAuthorization (gasless for the payer:
 * the provider account submits and pays the tQDAY gas).
 *
 * Keys never enter this process: every signature and transaction goes through `cast` with keystore flags
 * (`--account <name>` from ~/.foundry/keystores, which prompts for the password).
 *
 * Without --send this is a DRY RUN: it reads balances and state, prints every transaction it would send with a gas
 * estimate, and stops. Nothing is signed or sent.
 *
 * The deployment file must be the M2 `--stage full` file (DeployErc8004 + DeployChainPe); the M1 temporary identity
 * (`identityTemporary: true`) is refused. DeployM1 / M1TestIdentityRegistry are history only.
 *
 * tsx contracts/script/first-payment.ts --deployment contracts/deployments/aevum-testnet.json \
 *     --provider "--account chainpe-provider" --payer "--account chainpe-payer" [--send] [--legacy] \
 * [--rpc <url>] [--evidence ]
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  decodeEventLog,
  encodeFunctionData,
  formatEther,
  http,
  keccak256,
  parseAbi,
  parseAbiItem,
  toBytes,
  type Abi,
  type Address,
  type Hex,
} from 'viem';
import {
  assertChain,
  computeRequestId,
  explorerLink,
  fromAtomic,
  getNetwork,
  hashIntent,
  paymentToken,
  randomBytes32,
  readDeploymentFile,
  receiveAuthorizationFromConfig,
  requireContract,
  toAtomic,
  toViemChain,
  MODE,
  type PaymentIntent,
} from '../../packages/shared/src/index.ts';
import { getLogsChunked } from './logs.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const abi = (name: string) =>
  JSON.parse(readFileSync(join(root, 'packages/shared/abi', `${name}.json`), 'utf8')) as Abi;
const ID_ABI = abi('IdentityRegistryUpgradeable'); // upstream ERC-8004 (unmodified vendor code)
const SR_ABI = abi('ServiceRegistry');
const PAY_ABI = abi('ChainPePayment');
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const REGISTERED = parseAbiItem('event Registered(uint256 indexed agentId, string agentURI, address indexed owner)');

const SERVICE_NAME = 'first-payment';
const PRICE = toAtomic('0.05');
const AGENT_URI = 'https://chainpe-aevum.example/agents/first-payment-provider.json'; // placeholder registration file
const ENDPOINT = 'https://chainpe-aevum.example/first-payment/echo'; // placeholder; proves settlement, not delivery

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flags = (s: string | undefined, who: string): string[] => {
  if (!s) throw new Error(`--${who} "<cast signer flags>" is required, e.g. --${who} "--account chainpe-${who}"`);
  if (/--private-key|--mnemonic/.test(s)) throw new Error('raw keys are not allowed: use a cast keystore (--account)');
  return s.split(/\s+/).filter(Boolean);
};

/** Runs cast; the password prompt (if any) uses the terminal. Output is returned, never echoed. */
function cast(args: string[]): string {
  return execFileSync('cast', args, { encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'] }).trim();
}

const log: string[] = [];
const say = (s: string) => {
  console.log(s);
  log.push(s);
};

async function main(): Promise<number> {
  const send = process.argv.includes('--send');
  const legacy = process.argv.includes('--legacy');
  const deploymentPath = resolve(arg('deployment') ?? join(root, 'contracts/deployments/aevum-testnet.json'));
  const deployment = readDeploymentFile(deploymentPath);
  if (!deployment)
    throw new Error(
      `no deployment file at ${deploymentPath}: deploy first (DeployErc8004 + DeployChainPe + write-deployment)`,
    );
  if (deployment.identityTemporary)
    throw new Error(
      'this is the M1 temporary-identity deployment; first-payment.ts now needs the M2 (ERC-8004) deployment',
    );
  const env = arg('rpc') ? { AEVUM_RPC_URL: arg('rpc')!, LOCAL_RPC_URL: arg('rpc')! } : {};
  const cfg = getNetwork(deployment.network, {
    env,
    deployment,
    require: ['identityRegistry', 'serviceRegistry', 'chainPePayment'],
  });
  const ID = requireContract(cfg, 'identityRegistry');
  const SR = requireContract(cfg, 'serviceRegistry');
  const PAY = requireContract(cfg, 'chainPePayment');
  const token = paymentToken(cfg);
  const rpc = cfg.rpcUrl;
  const client = createPublicClient({ chain: toViemChain(cfg), transport: http(rpc) });
  // --rpc points at a local anvil or a fork: its tx hashes do not exist on the explorer, so never print explorer links for them
  const link = (tx: string) => (arg('rpc') ? '(fork/local only, no explorer link)' : explorerLink(cfg, 'tx', tx));
  const providerFlags = flags(arg('provider'), 'provider');
  const payerFlags = flags(arg('payer'), 'payer');
  const txFlags = [...(legacy ? ['--legacy'] : []), '--rpc-url', rpc, '--json'];

  await assertChain(cfg, client);
  say(`network ${cfg.id} (chain ${cfg.chainId}), rpc ${rpc}: assertChain OK`);
  say(
    `identity (ERC-8004 IdentityRegistry, non-canonical) ${ID}, ServiceRegistry ${SR}, ChainPePayment ${PAY}, token ${token.address}`,
  );

  const provider = cast(['wallet', 'address', ...providerFlags]) as Address;
  const payer = cast(['wallet', 'address', ...payerFlags]) as Address;
  say(`provider (submits txs, pays gas) ${provider}; payer (signs only, no gas) ${payer}`);

  // ---- balances: stop with a faucet hint when something is missing
  const gasPrice = await client.getGasPrice();
  const providerGas = await client.getBalance({ address: provider });
  const payerUsd = await client.readContract({
    address: token.address,
    abi: ERC20,
    functionName: 'balanceOf',
    args: [payer],
  });
  say(`provider tQDAY ${formatEther(providerGas)}; payer tUSD8 ${fromAtomic(payerUsd)}; gas price ${gasPrice} wei`);
  const missing: string[] = [];
  if (providerGas < 10n ** 16n)
    missing.push(`tQDAY for the provider ${provider} (need ~0.01; claim 5 tQDAY at ${cfg.faucetUrl})`);
  if (payerUsd < PRICE)
    missing.push(`tUSD8 for the payer ${payer} (need 0.05; claim 1 tUSD8 at ${cfg.faucetUrl}, tUSD8 tab)`);
  if (missing.length) {
    for (const m of missing) say(`STOP missing ${m}`);
    return 2;
  }

  // ---- 1. provider agent (reuse the provider's first agent if it already registered one)
  // ERC-8004 has no agent counter: find the provider's agents from Registered(agentId, uri, owner) logs, then re-check ownerOf
  const regs = await getLogsChunked(
    (fromBlock, toBlock) =>
      client.getLogs({ address: ID, event: REGISTERED, args: { owner: provider }, fromBlock, toBlock }),
    BigInt(deployment.deployedAtBlock ?? 0),
    await client.getBlockNumber(),
  );
  let agentId = 0n;
  for (const r of regs) {
    const id = r.args.agentId!;
    if (
      ((await client.readContract({ address: ID, abi: ID_ABI, functionName: 'ownerOf', args: [id] })) as Address) ===
      provider
    ) {
      agentId = id;
      break;
    }
  }
  const registerData = encodeFunctionData({
    abi: ID_ABI,
    functionName: 'register',
    args: [AGENT_URI, [{ metadataKey: 'chainpe.version', metadataValue: '0x31' }]],
  });
  if (agentId === 0n) {
    const gas = await client.estimateGas({ account: provider, to: ID, data: registerData });
    say(
      `TX 1 register(agentURI, [chainpe.version=1]) on ERC-8004 identity ${ID} from ${provider}: gas ~${gas} (~${formatEther(gas * gasPrice)} tQDAY)`,
    );
    if (!send) return dryRunEnd();
    const rc = JSON.parse(cast(['send', ID, registerData, ...providerFlags, ...txFlags])) as Receipt;
    agentId = decodeRegistered(rc);
    if (agentId === 0n) throw new Error('agentId 0 is reserved: the deployment did not park it');
    say(`  -> agentId ${agentId}, tx ${rc.transactionHash} ${link(rc.transactionHash)}`);
  } else say(`provider agent exists: agentId ${agentId}`);

  // ---- 2. service (0.05 tUSD8, DIRECT only)
  const serviceId = (await client.readContract({
    address: SR,
    abi: SR_ABI,
    functionName: 'computeServiceId',
    args: [agentId, SERVICE_NAME],
  })) as Hex;
  let service = (await client.readContract({
    address: SR,
    abi: SR_ABI,
    functionName: 'getService',
    args: [serviceId],
  })) as { name: string; payTo: Address; price: bigint; active: boolean };
  if (service.name === '') {
    const input = {
      name: SERVICE_NAME,
      price: PRICE,
      category: keccak256(toBytes('demo')),
      modes: 1,
      requiredValidator: '0x0000000000000000000000000000000000000000' as Address,
      minValidationScore: 0,
      completionWindow: 600,
      reviewWindow: 120,
      endpoint: ENDPOINT,
      metadataURI: '',
      metadataHash: `0x${'00'.repeat(32)}` as Hex,
    };
    const data = encodeFunctionData({ abi: SR_ABI, functionName: 'publishService', args: [agentId, input] });
    const gas = agentId === 0n ? 0n : await client.estimateGas({ account: provider, to: SR, data });
    say(
      `TX 2 publishService(${agentId}, "${SERVICE_NAME}", 0.05 tUSD8, DIRECT) on ${SR} from ${provider}: gas ~${gas} (~${formatEther(gas * gasPrice)} tQDAY)`,
    );
    if (!send) return dryRunEnd();
    const rc = JSON.parse(cast(['send', SR, data, ...providerFlags, ...txFlags])) as Receipt;
    say(`  -> serviceId ${serviceId}, tx ${rc.transactionHash} ${link(rc.transactionHash)}`);
    service = (await client.readContract({
      address: SR,
      abi: SR_ABI,
      functionName: 'getService',
      args: [serviceId],
    })) as typeof service;
  } else say(`service exists: ${serviceId} (price ${fromAtomic(service.price)}, active ${service.active})`);
  if (service.payTo !== provider || service.price !== PRICE || !service.active)
    throw new Error('unexpected service state');

  // ---- 3. intent + payer signature (EIP-3009 ReceiveWithAuthorization, nonce = intentHash)
  const now = (await client.getBlock()).timestamp;
  const clientNonce = randomBytes32();
  const intent: PaymentIntent = {
    requestId: computeRequestId({
      chainId: cfg.chainId,
      payerAgentId: 0n,
      payeeAgentId: agentId,
      serviceId,
      payer,
      clientNonce,
    }),
    payerAgentId: 0n, // the payer needs no identity for a direct payment (allowed)
    payeeAgentId: agentId,
    serviceId,
    payer,
    payTo: service.payTo, // read from chain, never from an API
    amount: service.price,
    mode: MODE.DIRECT,
    validAfter: now - 60n,
    validBefore: now + 600n,
    salt: randomBytes32(),
  };
  const local = hashIntent(intent, { chainId: cfg.chainId, verifyingContract: PAY });
  const onchain = (await client.readContract({
    address: PAY,
    abi: PAY_ABI,
    functionName: 'hashIntent',
    args: [intent],
  })) as Hex;
  if (local !== onchain) throw new Error(`hashIntent mismatch: TS ${local} vs contract ${onchain}`);
  say(`intent ${local} (TS hashIntent == contract hashIntent), requestId ${intent.requestId}`);
  say(`TX 3 settleWithAuthorization(intent, payer signature) on ${PAY} from ${provider} (payer pays no gas)`);
  if (!send) return dryRunEnd();

  const typed = receiveAuthorizationFromConfig(cfg, intent, PAY);
  const dir = mkdtempSync(join(tmpdir(), 'chainpe-typed-'));
  const file = join(dir, 'typed.json');
  writeFileSync(
    file,
    JSON.stringify(
      {
        types: {
          EIP712Domain: [
            { name: 'name', type: 'string' },
            { name: 'version', type: 'string' },
            { name: 'chainId', type: 'uint256' },
            { name: 'verifyingContract', type: 'address' },
          ],
          ...typed.types,
        },
        primaryType: typed.primaryType,
        domain: typed.domain,
        message: Object.fromEntries(
          Object.entries(typed.message).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]),
        ),
      },
      null,
      2,
    ),
  );
  let signature: Hex;
  try {
    signature = cast(['wallet', 'sign', '--data', '--from-file', file, ...payerFlags]) as Hex;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const settleData = encodeFunctionData({
    abi: PAY_ABI,
    functionName: 'settleWithAuthorization',
    args: [intent, signature],
  });
  await client.call({ account: provider, to: PAY, data: settleData }); // pre-flight: reverts here, not on-chain
  const gas = await client.estimateGas({ account: provider, to: PAY, data: settleData });
  say(`  pre-flight ok, gas ~${gas} (~${formatEther(gas * gasPrice)} tQDAY)`);
  const before = {
    payer: payerUsd,
    payTo: await client.readContract({
      address: token.address,
      abi: ERC20,
      functionName: 'balanceOf',
      args: [service.payTo],
    }),
  };
  const rc = JSON.parse(cast(['send', PAY, settleData, ...providerFlags, ...txFlags])) as Receipt;
  const settled = rc.logs
    .filter((l) => l.address.toLowerCase() === PAY.toLowerCase())
    .map((l) => decodeEventLog({ abi: PAY_ABI, data: l.data, topics: l.topics as [Hex, ...Hex[]] }))
    .find((e) => e.eventName === 'PaymentSettled');
  if (!settled || rc.status !== '0x1') throw new Error(`settlement failed: tx ${rc.transactionHash}`);
  const block = BigInt(rc.blockNumber);
  const deadline = Date.now() + 120_000; // ≈ 1 s blocks on Aevum: fail loudly instead of hanging
  while ((await client.getBlockNumber()) < block + BigInt(cfg.confirmations)) {
    if (Date.now() > deadline)
      throw new Error(`no ${cfg.confirmations} confirmations after 120 s: ${rc.transactionHash}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  const after = {
    payer: await client.readContract({ address: token.address, abi: ERC20, functionName: 'balanceOf', args: [payer] }),
    payTo: await client.readContract({
      address: token.address,
      abi: ERC20,
      functionName: 'balanceOf',
      args: [service.payTo],
    }),
    contract: await client.readContract({ address: token.address, abi: ERC20, functionName: 'balanceOf', args: [PAY] }),
  };
  say(
    `PaymentSettled paymentId ${local} in block ${block} (${cfg.confirmations} confirmations): tx ${rc.transactionHash}`,
  );
  say(`  ${link(rc.transactionHash)}`);
  say(
    `  payer tUSD8 ${fromAtomic(before.payer)} -> ${fromAtomic(after.payer)}; payTo ${fromAtomic(before.payTo)} -> ${fromAtomic(after.payTo)}; ChainPePayment holds ${fromAtomic(after.contract)} (I-1)`,
  );
  const evidence = arg('evidence');
  if (evidence) writeFileSync(resolve(evidence), ['```', ...log, '```', ''].join('\n'), { flag: 'a' });
  return 0;
}

interface Receipt {
  transactionHash: Hex;
  status: string;
  blockNumber: string;
  logs: Array<{ address: Address; data: Hex; topics: Hex[] }>;
}

function decodeRegistered(rc: Receipt): bigint {
  for (const l of rc.logs) {
    try {
      const e = decodeEventLog({ abi: ID_ABI, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
      if (e.eventName === 'Registered') return (e.args as unknown as { agentId: bigint }).agentId;
    } catch {
      // another contract's log
    }
  }
  throw new Error(`no Registered event in ${rc.transactionHash}`);
}

function dryRunEnd(): number {
  say('DRY RUN: nothing was signed or sent. Re-run with --send after approval.');
  return 0;
}

main().then(
  (c) => (process.exitCode = c),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  },
);
