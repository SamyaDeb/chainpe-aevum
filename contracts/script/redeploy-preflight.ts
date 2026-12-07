/**
 * redeploy pre-flight (READ-ONLY: it sends nothing and loads no key). Against the CURRENT deployment file (the contracts that the
 * redeploy retires) it reports:
 *   1. open escrows on the old AgentPaymentEscrow (status FUNDED / SUBMITTED / DISPUTED) with their deadlines and the exit that frees each;
 *   2. old PaymentPolicy vault balances per owner (`balanceOf`) and sessions still active (not revoked, not expired);
 *   3. native (tQDAY) and tUSD8 balances of the role wallets (deployer/admin, pauser, arbiter, scorer, relayer, validator).
 * The old escrow is read with a minimal 18-field `getEscrow` decoder: packages/shared/abi describes the NEW escrow (19 fields).
 *
 * tsx contracts/script/redeploy-preflight.ts [--deployment contracts/deployments/aevum-testnet.json] [--rpc <url>]
 *   [--wallet name=0x… ...] [--json out.json]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  decodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAbiItem,
  getAddress,
  http,
  parseAbi,
  parseAbiItem,
  type AbiEvent,
  type Address,
  type Hex,
} from 'viem';
import {
  getNetwork,
  paymentPolicyAbi,
  paymentToken,
  readDeploymentFile,
  toViemChain,
} from '../../packages/shared/src/index.ts';

const STATUS = ['NONE', 'FUNDED', 'SUBMITTED', 'RELEASED', 'REFUNDED', 'DISPUTED', 'RESOLVED'] as const;
const OPEN = new Set(['FUNDED', 'SUBMITTED', 'DISPUTED']);
const RANGE = 1000n; // Aevum RPC: max 1000 blocks per eth_getLogs

const EscrowFunded = parseAbiItem(
  'event EscrowFunded(bytes32 indexed paymentId, bytes32 indexed requestId, bytes32 indexed serviceId, uint256 payerAgentId, uint256 payeeAgentId, address payer, address payTo, uint256 amount, uint64 completionDeadline, address relayer)',
);
// PaymentPolicy is unchanged by Phase 1: the shared ABI reads the old one as is
const Deposited = getAbiItem({ abi: paymentPolicyAbi, name: 'Deposited' }) as AbiEvent;
const SessionCreated = getAbiItem({ abi: paymentPolicyAbi, name: 'SessionCreated' }) as AbiEvent;
const OLD_ESCROW_TUPLE = [
  {
    type: 'tuple',
    components: [
      { name: 'requestId', type: 'bytes32' },
      { name: 'serviceId', type: 'bytes32' },
      { name: 'payerAgentId', type: 'uint256' },
      { name: 'payeeAgentId', type: 'uint256' },
      { name: 'payer', type: 'address' },
      { name: 'payTo', type: 'address' },
      { name: 'amount', type: 'uint256' },
      { name: 'status', type: 'uint8' },
      { name: 'fundedAt', type: 'uint64' },
      { name: 'completionDeadline', type: 'uint64' },
      { name: 'reviewWindow', type: 'uint32' },
      { name: 'reviewDeadline', type: 'uint64' },
      { name: 'disputeDeadline', type: 'uint64' },
      { name: 'requiredValidator', type: 'address' },
      { name: 'minValidationScore', type: 'uint8' },
      { name: 'evidenceHash', type: 'bytes32' },
      { name: 'validationRequestHash', type: 'bytes32' },
      { name: 'payerShareBps', type: 'uint16' },
    ],
  },
] as const;
const GET_ESCROW = parseAbi(['function getEscrow(bytes32) view returns (bytes)']);

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function args(name: string): string[] {
  const out: string[] = [];
  process.argv.forEach((a, i) => a === `--${name}` && process.argv[i + 1] && out.push(process.argv[i + 1]!));
  return out;
}

async function main(): Promise<number> {
  const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const file = resolve(arg('deployment') ?? join(root, 'contracts/deployments/aevum-testnet.json'));
  const doc = JSON.parse(readFileSync(file, 'utf8')) as {
    network: string;
    contracts: Record<string, { address?: Address; proxy?: Address; block: number }>;
    deployer: Address;
    roles?: { pauser?: Address[]; arbiter?: Address[]; scorer?: Address[] };
  };
  const cfg = getNetwork(doc.network as 'aevum-testnet', {
    deployment: readDeploymentFile(file),
    env: arg('rpc') ? { AEVUM_RPC_URL: arg('rpc')! } : {},
  });
  const client = createPublicClient({ chain: toViemChain(cfg), transport: http(arg('rpc') ?? cfg.rpcUrl) });
  const head = await client.getBlockNumber();
  const now = (await client.getBlock({ blockTag: 'latest' })).timestamp;
  const esc = doc.contracts.agentPaymentEscrow!;
  const pol = doc.contracts.paymentPolicy!;
  const token = paymentToken(cfg).address;

  async function logs<T>(address: Address, event: AbiEvent, from: number): Promise<T[]> {
    const out: T[] = [];
    for (let b = BigInt(from); b <= head; b += RANGE) {
      const to = b + RANGE - 1n > head ? head : b + RANGE - 1n;
      out.push(...((await client.getLogs({ address, event, fromBlock: b, toBlock: to })) as unknown as T[]));
    }
    return out;
  }

  // 1. escrows
  const funded = await logs<{ args: { paymentId: Hex } }>(esc.address!, EscrowFunded, esc.block);
  const escrows = [];
  for (const l of funded) {
    const raw = await client.call({
      to: esc.address!,
      data: encodeFunctionData({ abi: GET_ESCROW, functionName: 'getEscrow', args: [l.args.paymentId] }),
    });
    const [e] = decodeAbiParameters(OLD_ESCROW_TUPLE, raw.data!);
    const status = STATUS[e.status] ?? `?${e.status}`;
    if (!OPEN.has(status)) continue;
    const exit =
      status === 'FUNDED'
        ? `refundExpired after completionDeadline ${new Date(Number(e.completionDeadline) * 1000).toISOString()}`
        : status === 'SUBMITTED'
          ? `releaseAfterReview after reviewDeadline ${new Date(Number(e.reviewDeadline) * 1000).toISOString()} (or the consumer confirms/disputes)`
          : `resolveDisputeTimeout after disputeDeadline ${new Date(Number(e.disputeDeadline) * 1000).toISOString()} (or the arbiter rules)`;
    const due =
      status === 'FUNDED' ? e.completionDeadline : status === 'SUBMITTED' ? e.reviewDeadline : e.disputeDeadline;
    escrows.push({
      paymentId: l.args.paymentId,
      status,
      payer: e.payer,
      amount: formatUnits(e.amount, 6),
      exit,
      exitableNow: now > due,
    });
  }

  // 2. vault balances and sessions
  const deposits = await logs<{ args: { owner: Address } }>(pol.address!, Deposited, pol.block);
  const owners = [...new Set(deposits.map((d) => getAddress(d.args.owner)))].sort();
  const vault = [];
  for (const o of owners) {
    const bal = (await client.readContract({
      address: pol.address!,
      abi: paymentPolicyAbi,
      functionName: 'balanceOf',
      args: [o],
    })) as bigint;
    vault.push({
      owner: o,
      balance: formatUnits(bal, 6),
      withdraw: bal > 0n ? `PaymentPolicy(${pol.address}).withdraw(${bal}) from ${o}` : null,
    });
  }
  const created = await logs<{ args: { owner: Address; sessionKey: Address } }>(
    pol.address!,
    SessionCreated,
    pol.block,
  );
  const sessions = [];
  for (const s of created) {
    const r = (await client.readContract({
      address: pol.address!,
      abi: paymentPolicyAbi,
      functionName: 'getSession',
      args: [s.args.sessionKey],
    })) as unknown as { cfg: { expiry: bigint }; active: boolean };
    const live = r.active && r.cfg.expiry > now;
    sessions.push({
      owner: getAddress(s.args.owner),
      sessionKey: getAddress(s.args.sessionKey),
      active: r.active,
      expiresAt: new Date(Number(r.cfg.expiry) * 1000).toISOString(),
      live,
    });
  }

  // 3. role wallets
  const wallets: Record<string, Address> = {
    'deployer/admin': doc.deployer,
    ...Object.fromEntries((doc.roles?.scorer ?? []).map((a, i) => [`scorer${i || ''}`, a])),
  };
  for (const w of args('wallet')) {
    const [name, a] = w.split('=');
    if (name && a) wallets[name] = getAddress(a);
  }
  const balances = [];
  for (const [name, a] of Object.entries(wallets)) {
    const native = await client.getBalance({ address: a });
    const t = await client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [a] });
    balances.push({ name, address: a, tQDAY: formatUnits(native, 18), tUSD8: formatUnits(t, 6) });
  }

  const report = {
    network: cfg.id,
    chainId: cfg.chainId,
    head: head.toString(),
    at: new Date(Number(now) * 1000).toISOString(),
    oldContracts: { agentPaymentEscrow: esc.address, paymentPolicy: pol.address },
    escrowsFunded: funded.length,
    openEscrows: escrows,
    vault,
    sessions: sessions.filter((s) => s.live),
    sessionsTotal: sessions.length,
    balances,
  };
  console.log(JSON.stringify(report, null, 2));
  const out = arg('json');
  if (out) writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  return 0;
}

process.exitCode = await main();
