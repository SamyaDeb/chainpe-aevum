/**
 * M5 end-to-end PaymentPolicy run (local part): against the full deployment (ERC-8004 + ChainPe + TrustScoreRegistry + PaymentPolicy),
 *   1. the provider (reusing its ERC-8004 agent, or registering one) publishes a 0.05 tUSD8 DIRECT|ESCROW service with 60 s windows;
 *   2. the owner registers its own ERC-8004 agent (the payer agent) and deposits 0.3 tUSD8 gaslessly: it signs tUSD8
 *      ReceiveWithAuthorization(to = vault) and the relayer (the provider key here) submits depositWithAuthorization;
 *   3. the owner creates a session for a fresh session key (0.1 per tx, 0.2 per day, 0.3 total, 7 days) bound to its agent;
 *   4. A, DIRECT: previewPay ok -> the session key signs Spend -> the relayer submits pay -> PaymentSettled(payer = vault), PolicySpend;
 *   5. the owner sets approvalThreshold = 0; B, ESCROW: previewPay = (true, OwnerApprovalRequired); pay without the owner's
 *      approval reverts in pre-flight (OwnerApprovalRequired); with the OwnerApproval signature it funds the escrow;
 *   6. C, ESCROW: funded, the provider submits evidence, the session key signs ConsumerAction(1) and the relayer submits confirmEscrow -> RELEASED;
 *   7. D, ESCROW: the day's spend reaches the 0.2 cap; E: previewPay names the reason (OverDailyCap);
 *   8. B is never delivered: after completionDeadline the relayer calls refundExpired, then claimRefund credits the owner;
 *   9. the owner withdraws everything; I-3 holds (vault token balance = Σ owner balances = 0 for this run's owner).
 *
 * Keys never enter this process: every signature and transaction goes through `cast` with keystore flags. The session key only signs.
 * Without --send this is a DRY RUN that reads state and stops.
 *
 * tsx contracts/script/m5-policy-e2e.ts --deployment <file> --provider "<cast flags>" --owner "<cast flags>" --session "<cast flags>" \
 *     [--send] [--legacy] [--rpc <url>]
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BaseError,
  createPublicClient,
  decodeEventLog,
  encodeFunctionData,
  formatEther,
  http,
  keccak256,
  parseAbi,
  parseAbiItem,
  toBytes,
  toFunctionSelector,
  type Abi,
  type Address,
  type Hex,
} from 'viem';
import {
  CONFIRM_ESCROW_DATA_HASH,
  ConsumerActionKind,
  NO_APPROVAL,
  assertChain,
  computeRequestId,
  consumerActionTypedData,
  fromAtomic,
  getNetwork,
  hashIntent,
  ownerApprovalTypedData,
  paymentToken,
  randomBytes32,
  readDeploymentFile,
  RECEIVE_WITH_AUTHORIZATION_TYPES,
  requireContract,
  spendTypedData,
  toAtomic,
  toViemChain,
  MODE,
  type PaymentIntent,
} from '../../packages/shared/src/index.ts';
import { getLogsChunked } from './logs.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const abi = (name: string) =>
  JSON.parse(readFileSync(join(root, 'packages/shared/abi', `${name}.json`), 'utf8')) as Abi;
const SR_ABI = abi('ServiceRegistry');
const ESC_ABI = abi('AgentPaymentEscrow');
const PAY_ABI = abi('ChainPePayment');
const POL_ABI = abi('PaymentPolicy');
const ID_ABI = parseAbi([
  'struct MetadataEntry { string metadataKey; bytes metadataValue; }',
  'function register(string agentURI, MetadataEntry[] metadata) returns (uint256)',
  'function ownerOf(uint256) view returns (address)',
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
]);
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const REGISTERED = parseAbiItem('event Registered(uint256 indexed agentId, string agentURI, address indexed owner)');
const ZERO32 = `0x${'00'.repeat(32)}` as Hex;

const SERVICE_NAME = 'm5-policy-e2e';
const PRICE = toAtomic('0.05');
const WINDOW = 60;
const AGENT_URI = 'https://chainpe-aevum.example/agents/m5-agent.json'; // placeholder registration file
const ENDPOINT = 'https://chainpe-aevum.example/m5/echo'; // placeholder; M5 proves the vault, not delivery

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flags = (s: string | undefined, who: string): string[] => {
  if (!s) throw new Error(`--${who} "<cast signer flags>" is required, e.g. --${who} "--account chainpe-${who}"`);
  if (/--private-key|--mnemonic/.test(s)) throw new Error('raw keys are not allowed: use a cast keystore (--account)');
  return s.split(/\s+/).filter(Boolean);
};
const cast = (args: string[]) =>
  execFileSync('cast', args, { encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'] }).trim();
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
const say = (s: string) => console.log(s);

/** selector -> error name, from the PaymentPolicy ABI (previewPay returns a bytes4). */
type ErrorItem = { type: string; name: string; inputs: Array<{ type: string }> };
const ERROR_NAMES = new Map(
  (POL_ABI as unknown as ErrorItem[])
    .filter((x) => x.type === 'error')
    .map((e) => [toFunctionSelector(`${e.name}(${e.inputs.map((i) => i.type).join(',')})`), e.name]),
);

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
  if (!deployment) throw new Error(`no deployment file at ${deploymentPath}`);
  const env = arg('rpc') ? { AEVUM_RPC_URL: arg('rpc')!, LOCAL_RPC_URL: arg('rpc')! } : {};
  const cfg = getNetwork(deployment.network, {
    env,
    deployment,
    require: ['identityRegistry', 'serviceRegistry', 'chainPePayment', 'agentPaymentEscrow', 'paymentPolicy'],
  });
  const ID = requireContract(cfg, 'identityRegistry');
  const SR = requireContract(cfg, 'serviceRegistry');
  const PAY = requireContract(cfg, 'chainPePayment');
  const ESC = requireContract(cfg, 'agentPaymentEscrow');
  const POL = requireContract(cfg, 'paymentPolicy');
  const token = paymentToken(cfg);
  const client = createPublicClient({ chain: toViemChain(cfg), transport: http(cfg.rpcUrl) });
  const providerFlags = flags(arg('provider'), 'provider');
  const ownerFlags = flags(arg('owner'), 'owner');
  const sessionFlags = flags(arg('session'), 'session');
  const txFlags = [...(legacy ? ['--legacy'] : []), '--rpc-url', cfg.rpcUrl, '--json'];
  const usd = (a: Address) =>
    client.readContract({ address: token.address, abi: ERC20, functionName: 'balanceOf', args: [a] });
  const read = <T>(address: Address, a: Abi, functionName: string, args: unknown[] = []) =>
    client.readContract({ address, abi: a, functionName, args }) as Promise<T>;
  const gasUsed: Record<string, bigint> = {};
  const vault = { chainId: cfg.chainId, paymentPolicy: POL };

  await assertChain(cfg, client);
  say(`network ${cfg.id} (chain ${cfg.chainId}), rpc ${cfg.rpcUrl}: assertChain OK`);
  say(`PaymentPolicy ${POL}, ChainPePayment ${PAY}, AgentPaymentEscrow ${ESC}, token ${token.address}`);
  const provider = cast(['wallet', 'address', ...providerFlags]) as Address;
  const owner = cast(['wallet', 'address', ...ownerFlags]) as Address;
  const sessionKey = cast(['wallet', 'address', ...sessionFlags]) as Address;
  say(
    `provider (payTo; also acts as the relayer) ${provider}; owner ${owner}; session key ${sessionKey} (signs only, no gas)`,
  );
  const ownerUsd = await usd(owner);
  say(
    `owner tQDAY ${formatEther(await client.getBalance({ address: owner }))}, tUSD8 ${fromAtomic(ownerUsd)}; ` +
      `session key tQDAY ${formatEther(await client.getBalance({ address: sessionKey }))}`,
  );
  if (ownerUsd < toAtomic('0.3')) {
    say(`STOP the owner needs 0.3 tUSD8 (${cfg.faucetUrl})`);
    return 2;
  }
  if (!send) {
    say('DRY RUN: nothing signed or sent (pass --send)');
    return 0;
  }

  const sendTx = async (label: string, to: Address, data: Hex, from: Address, who: string[]): Promise<Receipt> => {
    await client.call({ account: from, to, data }); // pre-flight
    const rc = JSON.parse(cast(['send', to, data, ...who, ...txFlags])) as Receipt;
    if (rc.status !== '0x1') throw new Error(`${label} failed: ${rc.transactionHash}`);
    gasUsed[label] = BigInt(rc.gasUsed);
    say(`TX ${label}: ${rc.transactionHash}, block ${BigInt(rc.blockNumber)}, gasUsed ${BigInt(rc.gasUsed)}`);
    return rc;
  };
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
  const agentOf = async (who: Address, whoFlags: string[], label: string): Promise<bigint> => {
    const regs = await getLogsChunked(
      (fromBlock, toBlock) =>
        client.getLogs({ address: ID, event: REGISTERED, args: { owner: who }, fromBlock, toBlock }),
      BigInt(deployment.deployedAtBlock ?? 0),
      await client.getBlockNumber(),
    );
    for (const r of regs) {
      const id = r.args.agentId!;
      if ((await read<Address>(ID, ID_ABI as Abi, 'ownerOf', [id])) === who) return id;
    }
    const rc = await sendTx(
      `register ${label}`,
      ID,
      encodeFunctionData({
        abi: ID_ABI,
        functionName: 'register',
        args: [AGENT_URI, [{ metadataKey: 'chainpe.version', metadataValue: '0x31' }]],
      }),
      who,
      whoFlags,
    );
    const ev = events(rc, ID, ID_ABI as Abi).find((e) => e.eventName === 'Registered');
    return (ev!.args as unknown as { agentId: bigint }).agentId;
  };

  // ---- 1. provider service
  const providerAgent = await agentOf(provider, providerFlags, 'provider');
  const serviceId = await read<Hex>(SR, SR_ABI, 'computeServiceId', [providerAgent, SERVICE_NAME]);
  type Service = { name: string; payTo: Address; price: bigint; category: Hex };
  let service = await read<Service>(SR, SR_ABI, 'getService', [serviceId]);
  if (service.name === '') {
    await sendTx(
      'publishService',
      SR,
      encodeFunctionData({
        abi: SR_ABI,
        functionName: 'publishService',
        args: [
          providerAgent,
          {
            name: SERVICE_NAME,
            price: PRICE,
            category: keccak256(toBytes('demo')),
            modes: 3,
            requiredValidator: '0x0000000000000000000000000000000000000000',
            minValidationScore: 0,
            completionWindow: WINDOW,
            reviewWindow: WINDOW,
            endpoint: ENDPOINT,
            metadataURI: '',
            metadataHash: ZERO32,
          },
        ],
      }),
      provider,
      providerFlags,
    );
    service = await read<Service>(SR, SR_ABI, 'getService', [serviceId]);
  }
  say(`provider agent ${providerAgent}, service ${serviceId} (0.05 tUSD8, DIRECT|ESCROW, ${WINDOW} s windows)`);

  // ---- 2. owner agent + gasless deposit
  const ownerAgent = await agentOf(owner, ownerFlags, 'owner');
  say(`owner agent (payer agent of the session) ${ownerAgent}`);
  const now0 = (await client.getBlock()).timestamp;
  const dep = {
    from: owner,
    value: toAtomic('0.3'),
    validAfter: now0 - 60n,
    validBefore: now0 + 600n,
    nonce: randomBytes32(),
  };
  const depTyped = {
    domain: {
      name: token.eip712.name,
      version: token.eip712.version,
      chainId: cfg.chainId,
      verifyingContract: token.address,
    },
    types: RECEIVE_WITH_AUTHORIZATION_TYPES,
    primaryType: 'ReceiveWithAuthorization',
    message: {
      from: owner,
      to: POL,
      value: dep.value,
      validAfter: dep.validAfter,
      validBefore: dep.validBefore,
      nonce: dep.nonce,
    },
  };
  const depSig = signTyped(depTyped, ownerFlags);
  await sendTx(
    'depositWithAuthorization (relayed)',
    POL,
    encodeFunctionData({
      abi: POL_ABI,
      functionName: 'depositWithAuthorization',
      args: [owner, dep.value, dep.validAfter, dep.validBefore, dep.nonce, depSig],
    }),
    provider,
    providerFlags,
  );
  say(`vault balanceOf(owner) = ${fromAtomic(await read<bigint>(POL, POL_ABI, 'balanceOf', [owner]))} tUSD8`);

  // ---- 3. session
  const cfgOf = (approvalThreshold: bigint, expiry: bigint) => ({
    agentId: ownerAgent,
    maxPerTx: toAtomic('0.1'),
    dailyCap: toAtomic('0.2'),
    totalCap: toAtomic('0.3'),
    approvalThreshold,
    validAfter: 0n,
    expiry,
    minTrustScore: 0,
    minConfidence: 0,
    maxScoreAge: 0,
    blockedRiskFlags: 0,
    fullTrustScore: 0,
    reducedMaxPerTx: 0n,
    approvalBelowScore: 0,
    approvalBelowConfidence: 0,
    recipientAllowlistOnly: false,
    categoryAllowlistOnly: true,
    escrowOnly: false,
  });
  const expiry = now0 + 7n * 86_400n;
  await sendTx(
    'createSession',
    POL,
    encodeFunctionData({ abi: POL_ABI, functionName: 'createSession', args: [sessionKey, cfgOf(NO_APPROVAL, expiry)] }),
    owner,
    ownerFlags,
  );
  await sendTx(
    'setCategories(demo)',
    POL,
    encodeFunctionData({ abi: POL_ABI, functionName: 'setCategories', args: [sessionKey, [service.category], true] }),
    owner,
    ownerFlags,
  );

  // ---- helpers for vault payments
  const intentFor = async (mode: number): Promise<PaymentIntent> => {
    const now = (await client.getBlock()).timestamp;
    return {
      requestId: computeRequestId({
        chainId: cfg.chainId,
        payerAgentId: ownerAgent,
        payeeAgentId: providerAgent,
        serviceId,
        payer: POL,
        clientNonce: randomBytes32(),
      }),
      payerAgentId: ownerAgent,
      payeeAgentId: providerAgent,
      serviceId,
      payer: POL,
      payTo: service.payTo,
      amount: service.price,
      mode: mode as PaymentIntent['mode'],
      validAfter: now - 60n,
      validBefore: now + 600n,
      salt: randomBytes32(),
    };
  };
  const preview = async (i: PaymentIntent) => {
    const [ok, reason] = await read<[boolean, Hex]>(POL, POL_ABI, 'previewPay', [i, sessionKey]);
    return { ok, reason: reason === '0x00000000' ? 'none' : (ERROR_NAMES.get(reason) ?? reason) };
  };
  const payVia = async (label: string, i: PaymentIntent, withOwner: boolean) => {
    const target = i.mode === MODE.ESCROW ? ESC : PAY;
    const intentHash = hashIntent(i, { chainId: cfg.chainId, verifyingContract: target });
    const onchain = await read<Hex>(target, i.mode === MODE.ESCROW ? ESC_ABI : PAY_ABI, 'hashIntent', [i]);
    if (onchain !== intentHash) throw new Error('hashIntent mismatch');
    const deadline = (await client.getBlock()).timestamp + 300n;
    const sessionSig = signTyped(spendTypedData(vault, { sessionKey, intentHash, target, deadline }), sessionFlags);
    const ownerSig = withOwner
      ? signTyped(ownerApprovalTypedData(vault, { owner, sessionKey, intentHash, deadline }), ownerFlags)
      : '0x';
    const rc = await sendTx(
      label,
      POL,
      encodeFunctionData({ abi: POL_ABI, functionName: 'pay', args: [i, sessionKey, deadline, sessionSig, ownerSig] }),
      provider,
      providerFlags,
    );
    const spend = events(rc, POL, POL_ABI).find((e) => e.eventName === 'PolicySpend');
    say(`  PolicySpend ${json(spend!.args)}`);
    const settled = events(rc, target, i.mode === MODE.ESCROW ? ESC_ABI : PAY_ABI).find((e) =>
      ['PaymentSettled', 'EscrowFunded'].includes(e.eventName!),
    );
    say(`  ${settled!.eventName} payer = ${(settled!.args as unknown as { payer: Address }).payer} (the vault)`);
    return { intentHash, deadline };
  };
  /** The custom error a call reverts with (pre-flight only, nothing is sent). */
  const revertName = async (data: Hex): Promise<string> => {
    try {
      await client.call({ account: provider, to: POL, data });
      return 'no revert';
    } catch (e) {
      // viem wraps the revert (CallExecutionError -> RawContractError); find the revert data, then the selector's name
      const holder =
        e instanceof BaseError ? e.walk((x) => typeof (x as { data?: unknown }).data === 'string') : undefined;
      const data = (holder as { data?: Hex } | null | undefined)?.data;
      const sel = data?.slice(0, 10) ?? /custom error (0x[0-9a-fA-F]{8})/.exec(String(e))?.[1];
      return sel ? (ERROR_NAMES.get(sel.toLowerCase() as Hex) ?? sel) : String(e).slice(0, 120);
    }
  };

  // ---- 4. A: DIRECT, no approval
  const a = await intentFor(MODE.DIRECT);
  say(`A previewPay: ${json(await preview(a))}`);
  await payVia('pay A (DIRECT)', a, false);

  // ---- 5. B: ESCROW with owner approval
  await sendTx(
    'updateSession(approvalThreshold = 0)',
    POL,
    encodeFunctionData({ abi: POL_ABI, functionName: 'updateSession', args: [sessionKey, cfgOf(0n, expiry)] }),
    owner,
    ownerFlags,
  );
  const b = await intentFor(MODE.ESCROW);
  say(`B previewPay: ${json(await preview(b))}`);
  {
    const ih = hashIntent(b, { chainId: cfg.chainId, verifyingContract: ESC });
    const deadline = (await client.getBlock()).timestamp + 300n;
    const s = signTyped(spendTypedData(vault, { sessionKey, intentHash: ih, target: ESC, deadline }), sessionFlags);
    const name = await revertName(
      encodeFunctionData({ abi: POL_ABI, functionName: 'pay', args: [b, sessionKey, deadline, s, '0x'] }),
    );
    say(`B pay without the owner's approval (eth_call only): reverts ${name}`);
    if (name !== 'OwnerApprovalRequired') throw new Error('expected OwnerApprovalRequired');
  }
  const pb = await payVia('pay B (ESCROW, owner-approved)', b, true);

  // ---- 6. C: ESCROW, delivered, confirmed by the session key through the vault
  const c = await intentFor(MODE.ESCROW);
  const pc = await payVia('pay C (ESCROW, owner-approved)', c, true);
  await sendTx(
    'submitCompletion C',
    ESC,
    encodeFunctionData({
      abi: ESC_ABI,
      functionName: 'submitCompletion',
      args: [pc.intentHash, keccak256(toBytes('m5 output')), 'data:application/json,evidence', ZERO32],
    }),
    provider,
    providerFlags,
  );
  {
    const deadline = (await client.getBlock()).timestamp + 300n;
    const s = signTyped(
      consumerActionTypedData(vault, {
        sessionKey,
        paymentId: pc.intentHash,
        action: ConsumerActionKind.CONFIRM_ESCROW,
        dataHash: CONFIRM_ESCROW_DATA_HASH,
        deadline,
      }),
      sessionFlags,
    );
    await sendTx(
      'confirmEscrow C (session-signed, relayed)',
      POL,
      encodeFunctionData({ abi: POL_ABI, functionName: 'confirmEscrow', args: [pc.intentHash, deadline, s] }),
      provider,
      providerFlags,
    );
  }

  // ---- 7. the caps: A + B + C = 0.15 of 0.2 today; a fourth 0.05 fits, a fifth does not
  const d = await intentFor(MODE.ESCROW);
  say(`D previewPay (0.15 spent of 0.2 today): ${json(await preview(d))}`);
  await payVia('pay D (ESCROW, owner-approved)', d, true);
  const e = await intentFor(MODE.ESCROW);
  const pe = await preview(e);
  say(`E previewPay (0.2 spent of 0.2 today): ${json(pe)}`);
  if (pe.ok || pe.reason !== 'OverDailyCap') throw new Error('expected OverDailyCap');
  say(
    `dailyRemaining ${fromAtomic(await read<bigint>(POL, POL_ABI, 'dailyRemaining', [sessionKey]))}, ` +
      `totalRemaining ${fromAtomic(await read<bigint>(POL, POL_ABI, 'totalRemaining', [sessionKey]))}`,
  );

  // ---- 8. B expires undelivered: refundExpired -> claimRefund
  const escB = await read<{ completionDeadline: bigint }>(ESC, ESC_ABI, 'getEscrow', [pb.intentHash]);
  say(`B: waiting until block.timestamp > completionDeadline ${escB.completionDeadline}`);
  const stop = Date.now() + 180_000;
  while ((await client.getBlock()).timestamp <= escB.completionDeadline) {
    if (Date.now() > stop) throw new Error('completionDeadline not reached after 180 s');
    await new Promise((r) => setTimeout(r, 2000));
  }
  await sendTx(
    'refundExpired B',
    ESC,
    encodeFunctionData({ abi: ESC_ABI, functionName: 'refundExpired', args: [pb.intentHash] }),
    provider,
    providerFlags,
  );
  const before = await read<bigint>(POL, POL_ABI, 'balanceOf', [owner]);
  const claim = await sendTx(
    'claimRefund B (permissionless keeper)',
    POL,
    encodeFunctionData({ abi: POL_ABI, functionName: 'claimRefund', args: [pb.intentHash] }),
    provider,
    providerFlags,
  );
  for (const ev of events(claim, POL, POL_ABI)) say(`  event ${ev.eventName} ${json(ev.args)}`);
  const afterClaim = await read<bigint>(POL, POL_ABI, 'balanceOf', [owner]);
  say(`owner vault balance ${fromAtomic(before)} -> ${fromAtomic(afterClaim)} (refund credited once)`);
  const again = await revertName(
    encodeFunctionData({ abi: POL_ABI, functionName: 'claimRefund', args: [pb.intentHash] }),
  );
  say(`claimRefund B again (eth_call only): reverts ${again}`);
  if (again !== 'NothingToClaim') throw new Error('expected NothingToClaim');

  // ---- 9. withdraw + I-3
  const vaultBefore = await usd(POL);
  say(`I-3 before withdraw: vault tUSD8 ${fromAtomic(vaultBefore)}, balanceOf(owner) ${fromAtomic(afterClaim)}`);
  await sendTx(
    'withdraw (all)',
    POL,
    encodeFunctionData({ abi: POL_ABI, functionName: 'withdraw', args: [afterClaim] }),
    owner,
    ownerFlags,
  );
  const vaultAfter = await usd(POL);
  say(`I-3 after withdraw: vault tUSD8 ${fromAtomic(vaultAfter)} (fresh deployment, one owner: must be 0)`);
  const statusNames = ['NONE', 'FUNDED', 'SUBMITTED', 'RELEASED', 'REFUNDED', 'DISPUTED', 'RESOLVED'];
  const st = async (id: Hex) => statusNames[(await read<{ status: number }>(ESC, ESC_ABI, 'getEscrow', [id])).status];
  say(
    `final escrows: B ${await st(pb.intentHash)}, C ${await st(pc.intentHash)}; owner tUSD8 ${fromAtomic(await usd(owner))}`,
  );
  say(
    `gasUsed: ${Object.entries(gasUsed)
      .map(([k, v]) => `${k} ${v}`)
      .join('; ')}`,
  );
  return vaultBefore === afterClaim && vaultAfter === 0n ? 0 : 1;
}

interface Typed {
  domain: unknown;
  types: Record<string, readonly { name: string; type: string }[]>;
  primaryType: string;
  message: object;
}

/** EIP-712 signing through `cast wallet sign --data` (the key stays in the keystore). */
function signTyped(typed: Typed, who: string[]): Hex {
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
        Object.entries(typed.message as Record<string, unknown>).map(([k, v]) => [
          k,
          typeof v === 'bigint' ? v.toString() : v,
        ]),
      ),
    }),
  );
  try {
    return cast(['wallet', 'sign', '--data', '--from-file', file, ...who]) as Hex;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().then(
  (code) => (process.exitCode = code),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  },
);
