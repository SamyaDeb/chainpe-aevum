/**
 * seed the market agents C–H on Aevum testnet with small real jobs (0.05 tUSD8), spread over days (
 * market histories, scaled to the testnet budget). Run by the ChainPe team: every client and every provider below is a team wallet,
 * and the evidence file says so.
 *
 *   npx tsx scripts/seed-market.ts --day 1                 # dry run: prints the plan for day 1 and the balances, sends nothing
 *   npx tsx scripts/seed-market.ts --day 1 --send          # runs day 1 (setup of C–H first, if not done yet)
 *   npx tsx scripts/seed-market.ts --report                # per-agent score / confidence / flags / rank and every tx (markdown)
 * npx tsx scripts/seed-market.ts --republish [--send] # publish C–H's service on the CURRENT ServiceRegistry (after a
 *                                                          # redeploy; same agent ids, same serviceId), dry run without --send
 *
 * Options: --api <url> (default $CHAINPE_API_URL), --state <file> (default ~/.chainpe-aevum/seed-market/aevum-testnet.json),
 *          --password-file <file> (default ~/.foundry/chainpe-aevum.password), --provider-password-file <file>.
 *
 * Plan (scaled from §1: C 4 validated, D 3 validated, E 2 confirmed, F 2 confirmed, G 1 refundExpired, H 1 refundExpired):
 *   day 1: C D E F G     day 2: C D E F H     day 3: C D     day 4: C
 * Clients: chainpe-payer and chainpe-owner (EOAs), alternating; payments are gasless through the hosted relayer.
 * Validated jobs: the service names the ChainPe validator; the provider stores the output and the evidence in the ChainPe store and
 * calls submitCompletion (which opens the validationRequest); the HOSTED validator service checks and answers (nothing here signs a
 * validation answer). Then the client confirms (or the keeper has already released after the review window) and gives feedback.
 * refundExpired jobs: the provider never delivers; the hosted keeper (or the client, if the keeper has not) refunds after the deadline.
 *
 * Resumable and idempotent: every finished step is written to the state file (ids and tx hashes only, never a key) and is skipped on
 * the next run; a step that was sent but not recorded is re-detected from chain state (escrow status, validation status).
 * Keys: Foundry keystores (`chainpe-market-<x>`, `chainpe-payer`, `chainpe-owner`, `chainpe-provider` for funding), decrypted with
 * `cast` into memory only; nothing prints them. Money is bigint atomic units.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http, parseAbiItem, type Address, type Hex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import {
  agentPaymentEscrowAbi,
  fromAtomic,
  getNetwork,
  paymentToken,
  readDeploymentFile,
  requireContract,
  serviceRegistryAbi,
  toAtomic,
  toViemChain,
  validationRegistryAbi,
  type Hex32,
  type NetworkConfig,
} from '../packages/shared/src/index.ts';
import { ChainPe } from '../packages/sdk/src/index.ts';

export const PRICE = toAtomic('0.05');
/** tQDAY each market owner gets from chainpe-provider for register / publish / submitCompletion (in wei) */
export const OWNER_GAS = 50_000_000_000_000_000n; // 0.05 tQDAY
const MIN_OWNER_GAS = 10_000_000_000_000_000n; // 0.01 tQDAY: below this a market owner is topped up
const MIN_CLIENT_GAS = 2_000_000_000_000_000n; // 0.002 tQDAY: confirm + feedback
export const MARKET = ['C', 'D', 'E', 'F', 'G', 'H'] as const;
export type Market = (typeof MARKET)[number];
export type Outcome =
  { kind: 'validated'; feedback: number } | { kind: 'confirmed'; feedback: number } | { kind: 'expired' };

export const PLAN: Record<Market, { outcome: Outcome; days: number[] }> = {
  C: { outcome: { kind: 'validated', feedback: 95 }, days: [1, 2, 3, 4] },
  D: { outcome: { kind: 'validated', feedback: 90 }, days: [1, 2, 3] },
  E: { outcome: { kind: 'confirmed', feedback: 90 }, days: [1, 2] },
  F: { outcome: { kind: 'confirmed', feedback: 85 }, days: [1, 2] },
  G: { outcome: { kind: 'expired' }, days: [1] },
  H: { outcome: { kind: 'expired' }, days: [2] },
};
export const CLIENTS = ['chainpe-payer', 'chainpe-owner'] as const;

export interface Job {
  key: string;
  agent: Market;
  day: number;
  n: number;
  outcome: Outcome;
  client: (typeof CLIENTS)[number];
}

/** The jobs of one day, in a fixed order; clients alternate over the whole plan so the split does not depend on the day run. */
export function jobsFor(day: number): Job[] {
  const all: Job[] = [];
  for (const d of [1, 2, 3, 4])
    for (const agent of MARKET) {
      const p = PLAN[agent];
      const n = p.days.indexOf(d);
      if (n < 0) continue;
      all.push({
        key: `${agent}${n + 1}`,
        agent,
        day: d,
        n: n + 1,
        outcome: p.outcome,
        client: CLIENTS[all.length % 2]!,
      });
    }
  return all.filter((j) => j.day === day);
}

/** The same metadata document for every market service (equal text relevance). */
export const researchMeta = () => ({
  schema: 'chainpe.service.v1',
  name: 'research',
  category: 'research',
  title: 'Cited research brief',
  description: 'cited research brief with sources',
  pricing: { token: 'tUSD8', amountAtomic: PRICE.toString() },
  paymentModes: ['escrow'],
});

/** The research output of one job: a JSON brief whose citations are public pages that answer 2xx (the validator fetches them). */
export const researchOutput = (agent: Market, key: string) => ({
  schema: 'chainpe.research.v1',
  agent: `Market ${agent} (seeded by the ChainPe team)`,
  job: key,
  question: 'What is QDay Aevum and how do payments settle on it?',
  summary:
    'QDay Aevum is an EVM testnet (chain 44005, cdk-erigon validium). ChainPe settles agent-to-agent payments in tUSD8 with EIP-3009 authorizations, escrow and an ERC-8004 identity registry.',
  citations: [
    'https://explorer-test.qday.info/',
    'https://eips.ethereum.org/EIPS/eip-3009',
    'https://eips.ethereum.org/EIPS/eip-8004',
  ],
});

// ---------------------------------------------------------------------------------------------------------------- state
interface AgentState {
  keystore: string;
  owner: Address;
  fundTx?: Hex;
  agentId?: string;
  registerTx?: Hex;
  uriTx?: Hex | null;
  serviceId?: Hex32;
  publishTx?: Hex;
  /** the publish on the redeployed ServiceRegistry */
  republishTx?: Hex;
}
interface JobState {
  client: Address;
  paymentId?: Hex32;
  requestId?: Hex32;
  payTx?: Hex;
  outputHash?: Hex32;
  evidenceHash?: Hex32;
  submitTx?: Hex;
  validationRequestHash?: Hex32;
  validationRequestTx?: Hex;
  validationResponse?: number;
  validationResponseTx?: Hex;
  releaseTx?: Hex;
  releasedBy?: 'client' | 'keeper';
  refundTx?: Hex;
  refundedBy?: 'client' | 'keeper';
  feedbackTx?: Hex;
  done?: boolean;
}
interface State {
  network: string;
  agents: Partial<Record<Market, AgentState>>;
  jobs: Record<string, JobState>;
  transfers: Array<{ from: string; to: string; what: string; amount: string; tx: Hex; at: string }>;
}

// ---------------------------------------------------------------------------------------------------------------- helpers
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const arg = (n: string, f?: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : f;
};
const log = (s: string) => console.log(s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-4)}`;

function keystoreAddress(name: string, pw: string): Address {
  return execFileSync('cast', ['wallet', 'address', '--account', name, '--password-file', pw], {
    encoding: 'utf8',
  }).trim() as Address;
}
/** decrypted into memory only (never printed, never written) */
function keystoreAccount(name: string, pw: string): PrivateKeyAccount {
  const pk = execFileSync('cast', ['wallet', 'private-key', '--account', name, '--password-file', pw], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim() as Hex;
  return privateKeyToAccount(pk);
}

/** SIWE sign-in and a fresh API key for `account` (kept in memory for this run only). */
async function apiKeyFor(api: string, account: PrivateKeyAccount): Promise<string> {
  const post = async (path: string, body: unknown, cookie?: string) => {
    const r = await fetch(`${api}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    return { json: (await r.json()) as Record<string, string>, cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const n = await post('/auth/nonce', { address: account.address });
  const v = await post('/auth/verify', {
    message: n.json.message,
    signature: await account.signMessage({ message: n.json.message! }),
  });
  const k = await post(
    '/keys',
    { name: 'seed-market', scopes: ['read', 'intents:write', 'evidence:write', 'services:write'] },
    v.cookie,
  );
  return k.json.key!;
}

async function waitUntil<T>(what: string, f: () => Promise<T | null>, timeoutMs: number, everyMs = 5000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await f().catch(() => null);
    if (v !== null && v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timeout (${Math.round(timeoutMs / 1000)} s) waiting for ${what}`);
    await sleep(everyMs);
  }
}

// escrow status enum (AgentPaymentEscrow): 0 NONE, 1 FUNDED, 2 SUBMITTED, 3 RELEASED, 4 REFUNDED, 5 DISPUTED, 6 RESOLVED
const ESCROW = { FUNDED: 1, SUBMITTED: 2, RELEASED: 3, REFUNDED: 4 } as const;
const RELEASED_EV = parseAbiItem(
  'event EscrowReleased(bytes32 indexed paymentId, address payTo, uint256 amount, uint8 reason)',
);
const REFUNDED_EV = parseAbiItem(
  'event EscrowRefunded(bytes32 indexed paymentId, address payer, uint256 amount, uint8 reason)',
);
const VRESP_EV = parseAbiItem(
  'event ValidationResponse(address indexed validatorAddress, uint256 indexed agentId, bytes32 indexed requestHash, uint8 response, string responseURI, bytes32 responseHash, string tag)',
);

// ---------------------------------------------------------------------------------------------------------------- main
async function main() {
  const root = resolve(fileURLToPath(import.meta.url), '../..');
  const network = 'aevum-testnet';
  const api = arg('api', process.env.CHAINPE_API_URL);
  const pw = arg('password-file', join(homedir(), '.foundry/chainpe-aevum.password'))!;
  const providerPw = arg('provider-password-file', join(homedir(), '.foundry/chainpe-provider.password'))!;
  const statePath = arg('state', join(homedir(), '.chainpe-aevum/seed-market', `${network}.json`))!;
  const send = process.argv.includes('--send');
  const report = process.argv.includes('--report');
  const dayArg = arg('day');
  if (!api) throw new Error('set --api or CHAINPE_API_URL (the hosted API, e.g. https://<host>/v1)');
  const republish = process.argv.includes('--republish');
  if (!report && !dayArg && !republish) throw new Error('pass --day <1..4> (dry run), --report or --republish');

  const cfg: NetworkConfig = getNetwork(network, {
    deployment: readDeploymentFile(join(root, 'contracts/deployments', `${network}.json`)),
  });
  const chain = toViemChain(cfg);
  const pub = createPublicClient({ chain, transport: http(cfg.rpcUrl) });
  const token = paymentToken(cfg).address;
  const escrowAddr = requireContract(cfg, 'agentPaymentEscrow');
  const registry = requireContract(cfg, 'validationRegistry');
  const validator = (process.env.SEED_VALIDATOR_ADDRESS ?? keystoreAddress('chainpe-validator', pw)) as Address;

  const state: State = existsSync(statePath)
    ? (JSON.parse(readFileSync(statePath, 'utf8')) as State)
    : { network, agents: {}, jobs: {}, transfers: [] };
  const save = () => {
    mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
    writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  };

  // ----: after a ChainPe redeploy the agents (ERC-8004, unchanged) keep their ids; their service is published again on the
  // new ServiceRegistry. serviceId = keccak(agentId, name), so it is the same id; "not on the current registry" = empty name.
  if (republish) {
    const sr = requireContract(cfg, 'serviceRegistry');
    for (const m of MARKET) {
      const a = state.agents[m];
      if (!a?.agentId || !a.serviceId) {
        log(`  ${m}: not set up yet (run --day 1 first), skipped`);
        continue;
      }
      const cur = (await pub.readContract({
        address: sr,
        abi: serviceRegistryAbi,
        functionName: 'getService',
        args: [a.serviceId],
      })) as { name: string };
      if (cur.name) {
        log(`  ${m}: service ${short(a.serviceId)} already on ServiceRegistry ${sr}`);
        continue;
      }
      if (!send) {
        log(
          `  ${m}: publish research 0.05 escrow 10m/2m for agent ${a.agentId} on ServiceRegistry ${sr} (owner ${a.owner})`,
        );
        continue;
      }
      const account = keystoreAccount(a.keystore, pw);
      const cp = new ChainPe({
        network: cfg,
        account,
        apiUrl: api,
        apiKey: await apiKeyFor(api, account),
        submit: 'relayer',
      });
      const r = await cp.services.publish(
        {
          name: 'research',
          price: PRICE,
          category: 'research',
          modes: ['escrow'],
          endpoint: `${api.replace(/\/v1\/?$/, '')}/market/${m.toLowerCase()}/research`,
          completionWindowS: 600,
          reviewWindowS: 120,
          ...(PLAN[m].outcome.kind === 'validated' ? { validator, minValidationScore: 0 } : {}),
          metadata: researchMeta(),
        },
        BigInt(a.agentId),
      );
      a.republishTx = r.txHash;
      save();
      log(`  ${m}: republished service ${r.serviceId} ${r.txHash}`);
    }
    if (!send) log('DRY RUN: nothing signed or sent. Re-run with --republish --send.');
    return;
  }
  const tokenBal = (a: Address) =>
    pub.readContract({
      address: token,
      abi: [parseAbiItem('function balanceOf(address) view returns (uint256)')],
      functionName: 'balanceOf',
      args: [a],
    }) as Promise<bigint>;
  const escrowOf = async (pid: Hex32) =>
    (await pub.readContract({
      address: escrowAddr,
      abi: agentPaymentEscrowAbi,
      functionName: 'getEscrow',
      args: [pid],
    })) as unknown as {
      status: number;
      completionDeadline: bigint;
      reviewDeadline: bigint;
    };
  const findLog = async (ev: typeof RELEASED_EV | typeof REFUNDED_EV, pid: Hex32): Promise<Hex | undefined> => {
    const head = await pub.getBlockNumber();
    for (let to = head; to > head - 20_000n; to -= 1000n) {
      const logs = await pub.getLogs({
        address: escrowAddr,
        event: ev,
        args: { paymentId: pid },
        fromBlock: to - 999n,
        toBlock: to,
      });
      if (logs.length > 0) return logs[0]!.transactionHash;
    }
    return undefined;
  };
  const findValidationResponse = async (vrh: Hex32): Promise<Hex | undefined> => {
    const head = await pub.getBlockNumber();
    for (let to = head; to > head - 20_000n; to -= 1000n) {
      const logs = await pub.getLogs({
        address: registry,
        event: VRESP_EV,
        args: { requestHash: vrh },
        fromBlock: to - 999n,
        toBlock: to,
      });
      if (logs.length > 0) return logs[logs.length - 1]!.transactionHash;
    }
    return undefined;
  };

  if (report) return printReport(state, api, cfg);

  const day = parseInt(dayArg!, 10);
  const jobs = jobsFor(day);
  if (jobs.length === 0) throw new Error(`no jobs planned for day ${day} (days 1–4)`);
  log(
    `seed-market ${send ? 'SEND' : 'DRY RUN'}: day ${day}, ${jobs.length} jobs (${jobs.map((j) => j.key).join(' ')}), api ${api}`,
  );
  log(`state ${statePath}; validator ${validator}; price ${fromAtomic(PRICE)} tUSD8`);

  // ---- balances and needs
  const owners = Object.fromEntries(
    MARKET.map((m) => [
      m,
      (state.agents[m]?.owner ?? keystoreAddress(`chainpe-market-${m.toLowerCase()}`, pw)) as Address,
    ]),
  ) as Record<Market, Address>;
  const clientAddr = Object.fromEntries(CLIENTS.map((c) => [c, keystoreAddress(c, pw)])) as Record<string, Address>;
  const provider = keystoreAddress('chainpe-provider', providerPw);
  for (const m of MARKET)
    log(`  market ${m} ${owners[m]} tQDAY ${fromAtomic((await pub.getBalance({ address: owners[m] })) / 10n ** 12n)}`);
  const need: Record<string, bigint> = {};
  for (const j of jobs) if (!state.jobs[j.key]?.paymentId) need[j.client] = (need[j.client] ?? 0n) + PRICE;
  for (const c of CLIENTS) {
    const b = await tokenBal(clientAddr[c]!);
    const g = await pub.getBalance({ address: clientAddr[c]! });
    log(
      `  client ${c} ${clientAddr[c]} tUSD8 ${fromAtomic(b)} (needs ${fromAtomic(need[c] ?? 0n)} today), tQDAY ${fromAtomic(g / 10n ** 12n)}`,
    );
    if (b < (need[c] ?? 0n))
      throw new Error(
        `STOP: ${c} ${clientAddr[c]} needs ${fromAtomic((need[c] ?? 0n) - b)} more tUSD8 (recycle from chainpe-provider ${provider})`,
      );
    if (g < MIN_CLIENT_GAS) throw new Error(`STOP: ${c} ${clientAddr[c]} needs tQDAY (≥ 0.002) for confirm + feedback`);
  }
  const provGas = await pub.getBalance({ address: provider });
  log(`  provider (funder) ${provider} tQDAY ${fromAtomic(provGas / 10n ** 12n)}`);
  if (!send) {
    for (const m of MARKET) {
      const a = state.agents[m];
      log(
        `  setup ${m}: ${a?.serviceId ? `done (agent ${a.agentId}, service ${short(a.serviceId)})` : 'fund 0.05 tQDAY, register with card, publish research 0.05 escrow 10m/2m' + (PLAN[m].outcome.kind === 'validated' ? ' with validator' : '')}`,
      );
    }
    for (const j of jobs)
      log(`  job ${j.key} (${j.outcome.kind}) client ${j.client}: ${state.jobs[j.key]?.done ? 'done' : 'to run'}`);
    log('DRY RUN: nothing signed or sent. Re-run with --send.');
    return;
  }

  // ---- accounts and SDKs (keys in memory only)
  const sdkCache = new Map<string, ChainPe>();
  const sdk = async (keystore: string, pwFile = pw) => {
    if (!sdkCache.has(keystore)) {
      const account = keystoreAccount(keystore, pwFile);
      const apiKey = await apiKeyFor(api, account);
      sdkCache.set(keystore, new ChainPe({ network: cfg, account, apiUrl: api, apiKey, submit: 'relayer' }));
    }
    return sdkCache.get(keystore)!;
  };

  // ---- setup C–H (idempotent)
  for (const m of MARKET) {
    const ks = `chainpe-market-${m.toLowerCase()}`;
    const a: AgentState = (state.agents[m] ??= { keystore: ks, owner: owners[m] });
    if (a.serviceId) continue;
    const gas = await pub.getBalance({ address: a.owner });
    if (gas < MIN_OWNER_GAS && !a.fundTx) {
      const funder = keystoreAccount('chainpe-provider', providerPw);
      const w = createWalletClient({ account: funder, chain, transport: http(cfg.rpcUrl) });
      const tx = await w.sendTransaction({ account: funder, chain, to: a.owner, value: OWNER_GAS });
      const rc = await pub.waitForTransactionReceipt({ hash: tx });
      if (rc.status !== 'success') throw new Error(`funding ${m} reverted: ${tx}`);
      a.fundTx = tx;
      state.transfers.push({
        from: 'chainpe-provider',
        to: ks,
        what: 'tQDAY',
        amount: '0.05',
        tx,
        at: new Date().toISOString(),
      });
      save();
      log(`  fund ${m}: 0.05 tQDAY ${tx}`);
    }
    const cp = await sdk(ks);
    if (!a.agentId) {
      const r = await cp.agents.register({
        name: `Market ${m}`,
        description: 'research agent with a seeded history (run by the ChainPe team)',
        capabilities: ['research.summarize'],
        endpoint: `${api.replace(/\/v1\/?$/, '')}/market/${m.toLowerCase()}`,
      });
      a.agentId = r.agentId.toString();
      a.registerTx = r.txHash;
      a.uriTx = r.uriTxHash;
      save();
      log(`  register ${m}: agent ${a.agentId} ${r.txHash} (card ${r.uriTxHash})`);
    }
    const r = await cp.services.publish(
      {
        name: 'research',
        price: PRICE,
        category: 'research',
        modes: ['escrow'],
        endpoint: `${api.replace(/\/v1\/?$/, '')}/market/${m.toLowerCase()}/research`,
        completionWindowS: 600,
        reviewWindowS: 120,
        ...(PLAN[m].outcome.kind === 'validated' ? { validator, minValidationScore: 0 } : {}),
        metadata: researchMeta(),
      },
      BigInt(a.agentId),
    );
    a.serviceId = r.serviceId;
    a.publishTx = r.txHash;
    save();
    log(`  publish ${m}: service ${r.serviceId} ${r.txHash}`);
  }

  // ---- jobs (each one resumable)
  const expiring: Job[] = [];
  for (const j of jobs) {
    const a = state.agents[j.agent]!;
    const s: JobState = (state.jobs[j.key] ??= { client: clientAddr[j.client]! });
    if (s.done) {
      log(`  job ${j.key}: done`);
      continue;
    }
    const client = await sdk(j.client);
    if (!s.paymentId) {
      const r = await client.payments.pay(a.serviceId!, { maxAmount: PRICE, mode: 'escrow', submit: 'relayer' });
      s.paymentId = r.paymentId;
      s.requestId = r.intent.requestId;
      s.payTx = r.txHash as Hex;
      save();
      log(`  job ${j.key}: escrow funded by ${j.client}, payment ${short(r.paymentId)} tx ${r.txHash}`);
    }
    if (j.outcome.kind === 'expired') {
      expiring.push(j);
      continue;
    }
    const provider = await sdk(a.keystore);
    if ((await escrowOf(s.paymentId)).status === ESCROW.FUNDED) {
      const output = researchOutput(j.agent, j.key);
      const stored = await provider.requireApi().post<{ uri: string; hash: Hex32 }>('/evidence', output);
      const started = new Date(Date.now() - 30_000);
      const ev = provider.requests.buildEvidence({
        requestId: s.requestId!,
        paymentId: s.paymentId,
        serviceId: a.serviceId!,
        providerAgentId: BigInt(a.agentId!),
        output,
        startedAt: started,
        finishedAt: new Date(),
      });
      if (ev.doc.outputHash.toLowerCase() !== stored.hash.toLowerCase())
        throw new Error(
          `job ${j.key}: stored output hash ${stored.hash} differs from the evidence's ${ev.doc.outputHash}`,
        );
      s.outputHash = stored.hash;
      const sub = await provider.requests.submitCompletion(s.paymentId, { doc: ev.doc, hash: ev.hash });
      s.evidenceHash = ev.hash;
      s.submitTx = sub.txHash as Hex;
      if (sub.validationRequestHash) s.validationRequestHash = sub.validationRequestHash;
      if (sub.validationTx) s.validationRequestTx = sub.validationTx;
      save();
      log(
        `  job ${j.key}: submitCompletion ${sub.txHash}${sub.validationTx ? `, validationRequest ${sub.validationTx}` : ''}`,
      );
    }
    if (j.outcome.kind === 'validated' && s.validationRequestHash && s.validationResponse === undefined) {
      const vrh = s.validationRequestHash;
      const resp = await waitUntil(
        `the hosted validator's answer for ${j.key}`,
        async () => {
          const v = (await pub.readContract({
            address: registry,
            abi: validationRegistryAbi,
            functionName: 'getValidationStatus',
            args: [vrh],
          })) as unknown as readonly [Address, bigint, number, Hex32, string, bigint];
          return v[3] !== `0x${'00'.repeat(32)}` ? Number(v[2]) : null;
        },
        15 * 60_000,
      );
      s.validationResponse = resp;
      s.validationResponseTx = await findValidationResponse(vrh);
      save();
      log(`  job ${j.key}: validator answered ${resp} (tx ${s.validationResponseTx ?? '?'})`);
    }
    const e = await escrowOf(s.paymentId);
    if (!s.releaseTx) {
      if (e.status === ESCROW.SUBMITTED) {
        try {
          s.releaseTx = (await client.requests.confirm(s.paymentId, 'escrow')) as Hex;
          s.releasedBy = 'client';
        } catch (err) {
          // the keeper may have released after the review window in the meantime
          if ((await escrowOf(s.paymentId)).status !== ESCROW.RELEASED) throw err;
        }
      }
      if (!s.releaseTx) {
        await waitUntil(
          `release of ${j.key}`,
          async () => ((await escrowOf(s.paymentId!)).status === ESCROW.RELEASED ? true : null),
          10 * 60_000,
        );
        s.releaseTx = await findLog(RELEASED_EV, s.paymentId);
        s.releasedBy = 'keeper';
      }
      save();
      log(`  job ${j.key}: released by ${s.releasedBy} ${s.releaseTx ?? '?'}`);
    }
    if (!s.feedbackTx) {
      const value = j.outcome.feedback;
      s.feedbackTx = (await waitUntil(
        `feedback eligibility of ${j.key}`,
        async () => (await client.reputation.give(s.requestId!, value, `seeded job ${j.key} (team-run)`)) as Hex,
        5 * 60_000,
        10_000,
      )) as Hex;
      save();
      log(`  job ${j.key}: feedback ${value} ${s.feedbackTx}`);
    }
    s.done = true;
    save();
  }

  // ---- expiring jobs: wait past the completion deadline; the hosted keeper refunds, else the client does
  for (const j of expiring) {
    const s = state.jobs[j.key]!;
    if (s.done) continue;
    const e = await escrowOf(s.paymentId!);
    if (e.status !== ESCROW.REFUNDED) {
      const wait = Number(e.completionDeadline) * 1000 + 90_000 - Date.now();
      if (wait > 0) {
        log(
          `  job ${j.key}: provider does not deliver; waiting ${Math.ceil(wait / 1000)} s for the deadline + the keeper`,
        );
        await sleep(wait);
      }
      if ((await escrowOf(s.paymentId!)).status === ESCROW.FUNDED) {
        const client = await sdk(j.client);
        s.refundTx = (await client.send(escrowAddr, agentPaymentEscrowAbi, 'refundExpired', [s.paymentId!]))
          .transactionHash as Hex;
        s.refundedBy = 'client';
      }
    }
    if (!s.refundTx) {
      await waitUntil(
        `refund of ${j.key}`,
        async () => ((await escrowOf(s.paymentId!)).status === ESCROW.REFUNDED ? true : null),
        5 * 60_000,
      );
      s.refundTx = await findLog(REFUNDED_EV, s.paymentId!);
      s.refundedBy = 'keeper';
    }
    s.done = true;
    save();
    log(`  job ${j.key}: refunded by ${s.refundedBy} ${s.refundTx ?? '?'}`);
  }
  for (const c of CLIENTS) log(`  client ${c} tUSD8 now ${fromAtomic(await tokenBal(clientAddr[c]!))}`);
  log(`seed-market: day ${day} done`);
}

async function printReport(state: State, api: string, cfg: NetworkConfig) {
  const ex = (h?: string | null) => (h ? `[${short(h)}](${cfg.explorerUrl}/tx/${h})` : '—');
  const get = async (p: string) => {
    const r = await fetch(`${api}${p}`);
    return r.ok ? ((await r.json()) as Record<string, unknown>) : null;
  };
  const services = ((await get('/services?q=research&limit=50'))?.data ?? []) as Array<{
    serviceId: string;
    agentId?: string;
  }>;
  const rank = (sid?: string) => {
    const i = services.findIndex((s) => s.serviceId?.toLowerCase() === sid?.toLowerCase());
    return i < 0 ? 'not listed' : String(i + 1);
  };
  console.log(
    '| Agent | agentId | score / confidence | band | flags | rank in /services?q=research | on-chain commit |',
  );
  console.log('|---|---|---|---|---|---|---|');
  for (const m of MARKET) {
    const a = state.agents[m];
    if (!a?.agentId) continue;
    const t = (await get(`/trust/${a.agentId}`)) as {
      score?: number;
      confidence?: number;
      band?: string;
      flags?: unknown;
      onchain?: { committedTx?: string; fresh?: boolean; score?: number };
    } | null;
    const flags = Array.isArray(t?.flags)
      ? (t!.flags as Array<{ code?: string } | string>).map((f) => (typeof f === 'string' ? f : f.code)).join(', ') ||
        'none'
      : JSON.stringify(t?.flags ?? null);
    console.log(
      `| ${m} | ${a.agentId} | ${t?.score ?? '?'} / ${t?.confidence ?? '?'} | ${t?.band ?? '?'} | ${flags} | ${rank(a.serviceId)} | ${ex(t?.onchain?.committedTx)}${t?.onchain?.fresh ? ' (fresh)' : ''} |`,
    );
  }
  console.log('\n| Agent | setup txs (fund, register, card, publish) |\n|---|---|');
  for (const m of MARKET) {
    const a = state.agents[m];
    if (a) console.log(`| ${m} | ${[a.fundTx, a.registerTx, a.uriTx, a.publishTx].map(ex).join(' · ')} |`);
  }
  console.log(
    '\n| Job | client | pay (relayed) | submitCompletion | validationRequest | validator answer | release / refund | feedback |\n|---|---|---|---|---|---|---|---|',
  );
  for (const [k, s] of Object.entries(state.jobs)) {
    console.log(
      `| ${k} | ${short(s.client)} | ${ex(s.payTx)} | ${ex(s.submitTx)} | ${ex(s.validationRequestTx)} | ${s.validationResponse !== undefined ? `${s.validationResponse} ${ex(s.validationResponseTx)}` : '—'} | ${s.releaseTx ? `released by ${s.releasedBy} ${ex(s.releaseTx)}` : s.refundTx ? `refunded by ${s.refundedBy} ${ex(s.refundTx)}` : '—'} | ${ex(s.feedbackTx)} |`,
    );
  }
  const txs = [
    ...Object.values(state.agents).flatMap((a) => [a?.fundTx, a?.registerTx, a?.uriTx, a?.publishTx]),
    ...Object.values(state.jobs).flatMap((s) => [
      s.payTx,
      s.submitTx,
      s.validationRequestTx,
      s.validationResponseTx,
      s.releaseTx,
      s.refundTx,
      s.feedbackTx,
    ]),
  ].filter(Boolean);
  console.log(`\nreal txs recorded: ${txs.length}`);
}

if (isMain)
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
