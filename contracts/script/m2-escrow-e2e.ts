/**
 * M2 end-to-end escrow run: against the M2 deployment (ERC-8004 registries + ServiceRegistry + AgentPaymentEscrow),
 *   1. the provider registers an ERC-8004 agent (if it has none) and publishes a 0.05 tUSD8 ESCROW service (60 s windows);
 *   2. escrow A: the payer signs tUSD8 ReceiveWithAuthorization (to = escrow, nonce = intentHash); the provider relays
 *      fundWithAuthorization -> submitCompletion(evidenceHash of a schema-valid evidence bundle) -> the payer confirmCompletion;
 *   3. escrow B: funded the same way, nobody delivers, and after completionDeadline the provider (as a keeper) calls refundExpired.
 *
 * Keys never enter this process: every signature and transaction goes through `cast` with keystore flags.
 * The payer signs both authorizations and sends one tx (confirmCompletion), so it needs a little tQDAY (~0.001).
 * Without --send this is a DRY RUN: it reads state, prints the plan and stops. Nothing is signed or sent.
 *
 * tsx contracts/script/m2-escrow-e2e.ts --deployment contracts/deployments/aevum-testnet.json \
 *     --provider "--account chainpe-provider" --payer "--account chainpe-payer" [--send] [--legacy] [--rpc <url>] \
 * [--evidence ]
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
  validateDocument,
  MODE,
  type PaymentIntent,
} from '../../packages/shared/src/index.ts';
import { getLogsChunked } from './logs.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const abi = (name: string) =>
  JSON.parse(readFileSync(join(root, 'packages/shared/abi', `${name}.json`), 'utf8')) as Abi;
const SR_ABI = abi('ServiceRegistry');
const ESC_ABI = abi('AgentPaymentEscrow');
const ID_ABI = parseAbi([
  'struct MetadataEntry { string metadataKey; bytes metadataValue; }',
  'function register(string agentURI, MetadataEntry[] metadata) returns (uint256)',
  'function ownerOf(uint256) view returns (address)',
  'function getAgentWallet(uint256) view returns (address)',
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
]);
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const REGISTERED = parseAbiItem('event Registered(uint256 indexed agentId, string agentURI, address indexed owner)');

const SERVICE_NAME = 'm2-escrow-e2e';
const PRICE = toAtomic('0.05');
const WINDOW = 60; // completionWindow = reviewWindow = the contract minimum, so refundExpired is reachable in ~1 minute
const AGENT_URI = 'https://chainpe-aevum.example/agents/m2-provider.json'; // placeholder registration file
const ENDPOINT = 'https://chainpe-aevum.example/m2/echo'; // placeholder; M2 proves escrow settlement, not delivery

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flags = (s: string | undefined, who: string): string[] => {
  if (!s) throw new Error(`--${who} "<cast signer flags>" is required, e.g. --${who} "--account chainpe-${who}"`);
  if (/--private-key|--mnemonic/.test(s)) throw new Error('raw keys are not allowed: use a cast keystore (--account)');
  return s.split(/\s+/).filter(Boolean);
};
/** Runs cast; a password prompt (if any) uses the terminal. Output is returned, never echoed. */
const cast = (args: string[]) =>
  execFileSync('cast', args, { encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'] }).trim();

const log: string[] = [];
const say = (s: string) => {
  console.log(s);
  log.push(s);
};

interface Receipt {
  transactionHash: Hex;
  status: string;
  blockNumber: string;
  gasUsed: string;
  logs: Array<{ address: Address; data: Hex; topics: Hex[] }>;
}

async function main(): Promise<number> {
  const send = process.argv.includes('--send');
  const legacy = process.argv.includes('--legacy');
  const deploymentPath = resolve(arg('deployment') ?? join(root, 'contracts/deployments/aevum-testnet.json'));
  const deployment = readDeploymentFile(deploymentPath);
  if (!deployment) throw new Error(`no deployment file at ${deploymentPath}: run the M2 deploy first`);
  const env = arg('rpc') ? { AEVUM_RPC_URL: arg('rpc')!, LOCAL_RPC_URL: arg('rpc')! } : {};
  const cfg = getNetwork(deployment.network, {
    env,
    deployment,
    require: ['identityRegistry', 'serviceRegistry', 'agentPaymentEscrow'],
  });
  if (cfg.contracts.identityTemporary) throw new Error('this is the M1 temporary identity: use the M2 deployment');
  const ID = requireContract(cfg, 'identityRegistry');
  const SR = requireContract(cfg, 'serviceRegistry');
  const ESC = requireContract(cfg, 'agentPaymentEscrow');
  const token = paymentToken(cfg);
  const client = createPublicClient({ chain: toViemChain(cfg), transport: http(cfg.rpcUrl) });
  const providerFlags = flags(arg('provider'), 'provider');
  const payerFlags = flags(arg('payer'), 'payer');
  const txFlags = [...(legacy ? ['--legacy'] : []), '--rpc-url', cfg.rpcUrl, '--json'];
  const usd = (a: Address) =>
    client.readContract({ address: token.address, abi: ERC20, functionName: 'balanceOf', args: [a] });
  const gasUsed: Record<string, bigint> = {};

  await assertChain(cfg, client);
  say(`network ${cfg.id} (chain ${cfg.chainId}), rpc ${cfg.rpcUrl}: assertChain OK`);
  say(
    `identity (ERC-8004, non-canonical) ${ID}, ServiceRegistry ${SR}, AgentPaymentEscrow ${ESC}, token ${token.address}`,
  );
  const provider = cast(['wallet', 'address', ...providerFlags]) as Address;
  const payer = cast(['wallet', 'address', ...payerFlags]) as Address;
  say(`provider (agent owner = payTo, relays and keeps) ${provider}; payer (signs, confirms) ${payer}`);

  const gasPrice = await client.getGasPrice();
  const providerGas = await client.getBalance({ address: provider });
  const payerGas = await client.getBalance({ address: payer });
  const payerUsd = await usd(payer);
  say(
    `provider tQDAY ${formatEther(providerGas)}; payer tQDAY ${formatEther(payerGas)}, tUSD8 ${fromAtomic(payerUsd)}`,
  );
  const missing: string[] = [];
  if (providerGas < 10n ** 16n) missing.push(`tQDAY for the provider ${provider} (need ~0.01; ${cfg.faucetUrl})`);
  if (payerGas < 10n ** 15n) missing.push(`tQDAY for the payer ${payer} (need ~0.001 for confirmCompletion)`);
  if (payerUsd < 2n * PRICE) missing.push(`tUSD8 for the payer ${payer} (need 0.1; ${cfg.faucetUrl}, tUSD8 tab)`);
  if (missing.length) {
    for (const m of missing) say(`STOP missing ${m}`);
    return 2;
  }

  const sendTx = async (label: string, to: Address, data: Hex, from: Address, who: string[]): Promise<Receipt> => {
    await client.call({ account: from, to, data }); // pre-flight: reverts here, not on-chain
    const gas = await client.estimateGas({ account: from, to, data });
    say(`TX ${label} -> ${to} from ${from}: estimate ${gas} gas (~${formatEther(gas * gasPrice)} tQDAY)`);
    const rc = JSON.parse(cast(['send', to, data, ...who, ...txFlags])) as Receipt;
    if (rc.status !== '0x1') throw new Error(`${label} failed: ${rc.transactionHash}`);
    gasUsed[label] = BigInt(rc.gasUsed);
    say(`  -> tx ${rc.transactionHash}, block ${BigInt(rc.blockNumber)}, gasUsed ${BigInt(rc.gasUsed)}`);
    return rc;
  };
  /** Decoded logs of `at` that `a` knows (other events, e.g. ERC-721 Transfer, are skipped). */
  const events = (rc: Receipt, at: Address, a: Abi) =>
    rc.logs
      .filter((l) => l.address.toLowerCase() === at.toLowerCase())
      .flatMap((l) => {
        try {
          return [decodeEventLog({ abi: a, data: l.data, topics: l.topics as [Hex, ...Hex[]] })];
        } catch {
          return [];
        }
      });

  // ---- 1. provider agent + escrow service
  const regs = await getLogsChunked(
    (fromBlock, toBlock) =>
      client.getLogs({ address: ID, event: REGISTERED, args: { owner: provider }, fromBlock, toBlock }),
    BigInt(deployment.deployedAtBlock ?? 0),
    await client.getBlockNumber(),
  );
  let agentId: bigint | undefined;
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
  if (agentId === undefined) {
    if (!send) return dryRunEnd('register(agentURI, [chainpe.version=1]) on the identity registry');
    const data = encodeFunctionData({
      abi: ID_ABI,
      functionName: 'register',
      args: [AGENT_URI, [{ metadataKey: 'chainpe.version', metadataValue: '0x31' }]],
    });
    const rc = await sendTx('register', ID, data, provider, providerFlags);
    const ev = events(rc, ID, ID_ABI as Abi).find((e) => e.eventName === 'Registered');
    agentId = (ev!.args as unknown as { agentId: bigint }).agentId;
    say(`  -> agentId ${agentId}`);
  } else say(`provider agent exists: agentId ${agentId}`);
  if (agentId === 0n) throw new Error('agentId 0 is reserved: the deployment did not park it');

  const serviceId = (await client.readContract({
    address: SR,
    abi: SR_ABI,
    functionName: 'computeServiceId',
    args: [agentId, SERVICE_NAME],
  })) as Hex;
  type Service = { name: string; payTo: Address; price: bigint; active: boolean; modes: number };
  let service = (await client.readContract({
    address: SR,
    abi: SR_ABI,
    functionName: 'getService',
    args: [serviceId],
  })) as Service;
  if (service.name === '') {
    if (!send)
      return dryRunEnd(`publishService(${agentId}, "${SERVICE_NAME}", 0.05 tUSD8, ESCROW, ${WINDOW} s windows)`);
    const input = {
      name: SERVICE_NAME,
      price: PRICE,
      category: keccak256(toBytes('demo')),
      modes: 2,
      requiredValidator: '0x0000000000000000000000000000000000000000' as Address,
      minValidationScore: 0,
      completionWindow: WINDOW,
      reviewWindow: WINDOW,
      endpoint: ENDPOINT,
      metadataURI: '',
      metadataHash: `0x${'00'.repeat(32)}` as Hex,
    };
    await sendTx(
      'publishService',
      SR,
      encodeFunctionData({ abi: SR_ABI, functionName: 'publishService', args: [agentId, input] }),
      provider,
      providerFlags,
    );
    service = (await client.readContract({
      address: SR,
      abi: SR_ABI,
      functionName: 'getService',
      args: [serviceId],
    })) as Service;
  } else say(`service exists: ${serviceId}`);
  if (service.payTo !== provider || service.price !== PRICE || !service.active || (service.modes & 2) === 0)
    throw new Error('unexpected service state');

  // ---- 2./3. escrow A (deliver + confirm) and escrow B (refundExpired)
  const fund = async (label: string): Promise<{ paymentId: Hex; intent: PaymentIntent; deadline: bigint }> => {
    const now = (await client.getBlock()).timestamp;
    const clientNonce = randomBytes32();
    const intent: PaymentIntent = {
      requestId: computeRequestId({
        chainId: cfg.chainId,
        payerAgentId: 0n,
        payeeAgentId: agentId!,
        serviceId,
        payer,
        clientNonce,
      }),
      payerAgentId: 0n, // the payer has no identity here (allowed); the consumer is then the payer itself
      payeeAgentId: agentId!,
      serviceId,
      payer,
      payTo: service.payTo, // read from chain, never from an API
      amount: service.price,
      mode: MODE.ESCROW,
      validAfter: now - 60n,
      validBefore: now + 600n,
      salt: randomBytes32(),
    };
    const local = hashIntent(intent, { chainId: cfg.chainId, verifyingContract: ESC });
    const onchain = (await client.readContract({
      address: ESC,
      abi: ESC_ABI,
      functionName: 'hashIntent',
      args: [intent],
    })) as Hex;
    if (local !== onchain) throw new Error(`hashIntent mismatch: TS ${local} vs escrow ${onchain}`);
    say(`escrow ${label}: intent ${local} (TS hashIntent == escrow hashIntent), requestId ${intent.requestId}`);
    const signature = signTyped(receiveAuthorizationFromConfig(cfg, intent, ESC), payerFlags);
    const rc = await sendTx(
      `fundWithAuthorization ${label}`,
      ESC,
      encodeFunctionData({ abi: ESC_ABI, functionName: 'fundWithAuthorization', args: [intent, signature] }),
      provider,
      providerFlags,
    );
    const ev = events(rc, ESC, ESC_ABI).find((e) => e.eventName === 'EscrowFunded');
    const args = ev!.args as unknown as { paymentId: Hex; completionDeadline: bigint };
    if (args.paymentId !== local) throw new Error('EscrowFunded paymentId != intent hash');
    say(`  EscrowFunded ${args.paymentId}, completionDeadline ${args.completionDeadline}`);
    return { paymentId: local, intent, deadline: args.completionDeadline };
  };

  if (!send) {
    say(
      `TX fundWithAuthorization A (payer signs ReceiveWithAuthorization to ${ESC}), submitCompletion, confirmCompletion`,
    );
    say(`TX fundWithAuthorization B, wait > ${WINDOW} s, refundExpired`);
    return dryRunEnd();
  }
  const escrowBefore = await usd(ESC);
  const payToBefore = await usd(service.payTo);

  const a = await fund('A');
  const evidence = {
    schema: 'chainpe.evidence.v1',
    requestId: a.intent.requestId,
    paymentId: a.paymentId,
    serviceId,
    providerAgentId: agentIdJson(agentId),
    consumerAgentId: 0,
    outputHash: keccak256(toBytes('m2 escrow rehearsal output')),
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  };
  const valid = validateDocument('evidence', evidence);
  if (!valid.ok) throw new Error(`evidence bundle invalid: ${valid.errors.join('; ')}`);
  const evidenceHash = keccak256(toBytes(JSON.stringify(evidence)));
  say(`evidence bundle valid against evidence.schema.json, evidenceHash ${evidenceHash}`);
  await sendTx(
    'submitCompletion A',
    ESC,
    encodeFunctionData({
      abi: ESC_ABI,
      functionName: 'submitCompletion',
      args: [a.paymentId, evidenceHash, 'data:application/json,evidence', `0x${'00'.repeat(32)}`],
    }),
    provider,
    providerFlags,
  );
  const confirm = await sendTx(
    'confirmCompletion A',
    ESC,
    encodeFunctionData({ abi: ESC_ABI, functionName: 'confirmCompletion', args: [a.paymentId] }),
    payer,
    payerFlags,
  );
  for (const e of events(confirm, ESC, ESC_ABI))
    say(`  event ${e.eventName} ${JSON.stringify(e.args, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);

  const b = await fund('B');
  say(`escrow B: waiting until block.timestamp > completionDeadline ${b.deadline} (nobody delivers)`);
  const stop = Date.now() + 180_000;
  while ((await client.getBlock()).timestamp <= b.deadline) {
    if (Date.now() > stop) throw new Error('completionDeadline not reached after 180 s');
    await new Promise((r) => setTimeout(r, 2000));
  }
  const refund = await sendTx(
    'refundExpired B',
    ESC,
    encodeFunctionData({ abi: ESC_ABI, functionName: 'refundExpired', args: [b.paymentId] }),
    provider,
    providerFlags,
  );
  for (const e of events(refund, ESC, ESC_ABI))
    say(`  event ${e.eventName} ${JSON.stringify(e.args, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);

  const status = async (id: Hex) =>
    (
      (await client.readContract({ address: ESC, abi: ESC_ABI, functionName: 'getEscrow', args: [id] })) as {
        status: number;
      }
    ).status;
  const names = ['NONE', 'FUNDED', 'SUBMITTED', 'RELEASED', 'REFUNDED', 'DISPUTED', 'RESOLVED'];
  say(`final: A ${names[await status(a.paymentId)]}, B ${names[await status(b.paymentId)]}`);
  say(
    `tUSD8: payer ${fromAtomic(payerUsd)} -> ${fromAtomic(await usd(payer))}; payTo ${fromAtomic(payToBefore)} -> ${fromAtomic(await usd(service.payTo))}; ` +
      `escrow holds ${fromAtomic(escrowBefore)} -> ${fromAtomic(await usd(ESC))} (I-2: no open escrows from this run)`,
  );
  say(
    `gasUsed: ${Object.entries(gasUsed)
      .map(([k, v]) => `${k} ${v}`)
      .join('; ')}`,
  );
  const out = arg('evidence');
  if (out) writeFileSync(resolve(out), ['```', ...log, '```', ''].join('\n'), { flag: 'a' });
  return 0;
}

/** An agent id (not money) as the JSON integer the evidence schema expects; refuses ids beyond 2^53. */
function agentIdJson(id: bigint): number {
  if (id > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`agentId ${id} does not fit a JSON integer`);
  return parseInt(id.toString(), 10);
}

/** EIP-712 signing through `cast wallet sign --data` (the key stays in the keystore). */
function signTyped(typed: ReturnType<typeof receiveAuthorizationFromConfig>, who: string[]): Hex {
  const dir = mkdtempSync(join(tmpdir(), 'chainpe-typed-'));
  const file = join(dir, 'typed.json');
  writeFileSync(
    file,
    JSON.stringify({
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
    }),
  );
  try {
    return cast(['wallet', 'sign', '--data', '--from-file', file, ...who]) as Hex;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function dryRunEnd(next?: string): number {
  if (next) say(`next: ${next}`);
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
