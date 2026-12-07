/**
 * team-run activity on the v2 contracts: our own payer wallets buy real jobs from the team-run market services, confirm them and
 * rate them. DISCLOSED as team-run (KNOWN_LIMITS L-7); our own Sybil detector flags these agents.
 * It is not usage, and it must never be presented as usage.
 *
 *   npx tsx scripts/seed-activity.ts --jobs 80            # dry run: plan, budget, funding needed
 *   npx tsx scripts/seed-activity.ts --jobs 80 --send     # funds payers below their need from chainpe-provider, then runs the jobs
 *
 * Resumable: state in ~/.chainpe-aevum/seed-activity.json (finished jobs are never repeated). Stops at the first unexpected failure.
 * Keys: Foundry keystores, decrypted in memory, never printed. tUSD8 only moves between team wallets.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWalletClient, http, parseAbi, type Address, type Hex, type PrivateKeyAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ChainPe } from '../packages/sdk/src/index.ts';
import {
  fromAtomic,
  getNetwork,
  paymentToken,
  readDeploymentFile,
  toViemChain,
  type Hex32,
} from '../packages/shared/src/index.ts';
import { teamAgent } from './team-agents.ts';

const root = resolve(fileURLToPath(import.meta.url), '../..');
const API = process.env.CHAINPE_API_URL ?? 'https://aevum.189-72-154-215.sslip.io/v1';
const STATE = join(homedir(), '.chainpe-aevum/seed-activity.json');
const F = (n: string) => join(homedir(), '.foundry', n);
const arg = (n: string, d: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1]! : d;
};
const send = process.argv.includes('--send');
const JOBS = parseInt(arg('jobs', '80'), 10);
const PARALLEL = 1; // one job at a time: a provider wallet must not get two sales at once from us
const MAX_TOTAL = 2_000_000n; // never plan more than 2 tUSD8 of payments in one run

/** payer keystore → its own agent (0 = no agent); it never buys from itself */
const PAYERS: Array<{ key: string; agentId: bigint }> = [
  { key: 'chainpe-payer', agentId: 0n },
  { key: 'chainpe-owner', agentId: teamAgent('buyer') },
  ...(['c', 'd', 'e', 'f', 'g', 'h'] as const).map((l) => ({ key: `chainpe-market-${l}`, agentId: teamAgent(l) })),
];
const WORK: Array<{ name: string; agentId: bigint; weight: number; inputs: string[] }> = [
  {
    name: 'summarize',
    agentId: teamAgent('c'),
    weight: 4,
    inputs: [
      'Summarize: Aevum settles in tUSD8. Agents pay per request. Escrow protects both sides.',
      'Summarize: Blocks take about one second. Three confirmations are final enough for small jobs. Fees are tiny.',
    ],
  },
  {
    name: 'translate',
    agentId: teamAgent('d'),
    weight: 3,
    inputs: ['Translate "good morning, thank you" to French', 'Translate "good evening, agent payment" to French'],
  },
  {
    name: 'sentiment',
    agentId: teamAgent('e'),
    weight: 4,
    inputs: [
      'Is this tweet positive? "Great launch, fast and safe"',
      'Is this review positive? "Slow, weak and a risk"',
    ],
  },
  { name: 'price-feed', agentId: teamAgent('f'), weight: 3, inputs: ['tUSD8 price', 'tQDAY price'] },
  { name: 'research', agentId: teamAgent('g'), weight: 1, inputs: ['What is ERC-8004?'] },
];
interface Job {
  /** paid but not delivered: never bought again; the escrow is refunded by the keeper */
  failed?: string;
  payer: string;
  service: string;
  input: string;
  score: number;
  done?: { payment: Hex32; confirm?: Hex32; feedback?: Hex32; at: string };
}
interface State {
  funding: Array<{ to: string; amount: string; tx: Hex32 }>;
  jobs: Record<string, Job>;
}

const pk = (name: string, pw: string) =>
  privateKeyToAccount(
    execFileSync('cast', ['wallet', 'private-key', '--account', name, '--password-file', pw], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() as Hex,
  );
async function apiKey(a: PrivateKeyAccount) {
  const post = async (p: string, body: unknown, cookie?: string) => {
    const r = await fetch(`${API}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${p}: HTTP ${r.status}`);
    return { json: (await r.json()) as Record<string, string>, cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const n = await post('/auth/nonce', { address: a.address });
  const v = await post('/auth/verify', {
    message: n.json.message,
    signature: await a.signMessage({ message: n.json.message! }),
  });
  return (await post('/keys', { name: 'seed-activity', scopes: ['read', 'intents:write'] }, v.cookie)).json.key!;
}

const cfg = getNetwork('aevum-testnet', {
  deployment: readDeploymentFile(join(root, 'contracts/deployments/aevum-testnet.json')),
});
const token = paymentToken(cfg).address;
const erc20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address,uint256) returns (bool)',
]);
const reader = await new ChainPe({ network: cfg, apiUrl: API }).init();
const listed = await reader.services.discover({ limit: 50 });
const svc = (name: string) => {
  const w = WORK.find((x) => x.name === name)!;
  const s = listed.find((x) => x.name === name && x.agentId === w.agentId);
  if (!s) throw new Error(`service ${name} is not listed`);
  return s;
};

// ---- plan: deterministic, so a second run continues the same list
const state: State = existsSync(STATE) ? (JSON.parse(readFileSync(STATE, 'utf8')) as State) : { funding: [], jobs: {} };
const save = () => {
  mkdirSync(dirname(STATE), { recursive: true, mode: 0o700 });
  writeFileSync(STATE, JSON.stringify(state, null, 1), { mode: 0o600 });
};
const BUYERS = PAYERS.filter((p) => ['chainpe-payer', 'chainpe-owner', 'chainpe-market-h'].includes(p.key));
const bag = WORK.flatMap((w) => Array<(typeof WORK)[number]>(w.weight).fill(w));
for (let i = 0; i < JOBS; i++) {
  // every wallet buys once; after that only wallets that sell nothing, so a seller's own purchase cannot collide with a real sale
  const payer = i < PAYERS.length ? PAYERS[i]! : BUYERS[i % BUYERS.length]!;
  let k = (i * 7 + Math.floor(i / PAYERS.length)) % bag.length;
  while (bag[k]!.agentId === payer.agentId) k = (k + 1) % bag.length;
  const w = bag[k]!;
  state.jobs[`job-${String(i).padStart(4, '0')}`] ??= {
    payer: payer.key,
    service: w.name,
    input: w.inputs[i % w.inputs.length]!,
    score: 70 + ((i * 13) % 31),
  };
}
const todo = Object.entries(state.jobs)
  .filter(([, j]) => !j.done && !j.failed)
  .slice(0, JOBS);
const accounts = new Map(PAYERS.map((p) => [p.key, pk(p.key, F('chainpe-aevum.password'))]));
const need = new Map<string, bigint>();
for (const [, j] of todo) need.set(j.payer, (need.get(j.payer) ?? 0n) + svc(j.service).priceAtomic);
const total = [...need.values()].reduce((a, b) => a + b, 0n);
const bal = (a: Address) =>
  reader.publicClient.readContract({ address: token, abi: erc20, functionName: 'balanceOf', args: [a] });
const fund: Array<{ key: string; to: Address; amount: bigint }> = [];
console.log(
  `${todo.length} jobs to run, payments ${fromAtomic(total)} tUSD8 in all (team wallet to team wallet), about ${todo.length * 4} transactions`,
);
for (const [key, n] of need) {
  const a = accounts.get(key)!.address;
  const have = await bal(a);
  const gas = await reader.publicClient.getBalance({ address: a });
  console.log(
    `  ${key.padEnd(17)} ${todo.filter(([, j]) => j.payer === key).length} jobs, needs ${fromAtomic(n)}, has ${fromAtomic(have)} tUSD8, ${(Number(gas) / 1e18).toFixed(4)} tQDAY`,
  );
  if (have < n) fund.push({ key, to: a, amount: n - have });
}
const fundTotal = fund.reduce((a, f) => a + f.amount, 0n);
console.log(
  `funding from chainpe-provider: ${fund.map((f) => `${f.key} ${fromAtomic(f.amount)}`).join(', ') || 'none'} (total ${fromAtomic(fundTotal)})`,
);
if (total > MAX_TOTAL) throw new Error('over the 2 tUSD8 safety limit: use fewer --jobs');
if (!send) {
  console.log('DRY RUN: nothing signed or sent. Re-run with --send.');
  process.exit(0);
}

if (fund.length) {
  const provider = pk('chainpe-provider', F('chainpe-provider.password'));
  if ((await bal(provider.address)) < fundTotal) throw new Error('chainpe-provider does not hold enough tUSD8');
  const w = createWalletClient({ account: provider, chain: toViemChain(cfg), transport: http(cfg.rpcUrl) });
  for (const f of fund) {
    const tx = await w.writeContract({ address: token, abi: erc20, functionName: 'transfer', args: [f.to, f.amount] });
    const rc = await reader.publicClient.waitForTransactionReceipt({ hash: tx, confirmations: 2 });
    if (rc.status !== 'success') throw new Error(`funding ${f.key} reverted`);
    state.funding.push({ to: f.key, amount: f.amount.toString(), tx: tx as Hex32 });
    save();
  }
}

const clients = new Map<string, ChainPe>();
for (const p of PAYERS)
  if (need.has(p.key)) {
    const a = accounts.get(p.key)!;
    clients.set(
      p.key,
      await new ChainPe({
        network: cfg,
        account: a,
        apiUrl: API,
        apiKey: await apiKey(a),
        submit: 'relayer',
        ...(p.agentId ? { agentId: p.agentId } : {}),
      }).init(),
    );
  }
let stop: string | null = null;
async function one(id: string, j: Job) {
  const cp = clients.get(j.payer)!;
  const s = svc(j.service);
  const r = await cp.request(s.serviceId, { body: { input: j.input }, maxAmount: s.priceAtomic, timeoutMs: 120_000 });
  if (r.providerError || r.settleError || (r.mode === 'escrow' && !r.evidence?.matched)) {
    j.failed = r.paymentId;
    save();
    throw new Error(
      `paid ${r.paymentId} but not clean: ${JSON.stringify(r.providerError ?? r.settleError ?? r.evidence)}`,
    );
  }
  const confirm =
    r.mode === 'escrow'
      ? r.confirmed!
      : ((await cp.requests.confirm(r.paymentId, 'direct', { requestId: r.requestId })) as Hex32);
  j.done = { payment: r.txHash, confirm, at: new Date().toISOString() };
  save();
  // feedback needs the index to see the completion first
  for (let i = 0; ; i++) {
    try {
      j.done.feedback = (await cp.reputation.give(r.requestId, j.score, 'team-run seeding')) as Hex32;
      break;
    } catch (e) {
      if (i >= 8) throw e;
      await new Promise((x) => setTimeout(x, 4_000));
    }
  }
  save();
  console.log(`${id} ${j.payer} → ${j.service} ${fromAtomic(s.priceAtomic)} ok`);
}
// one queue per payer (its own nonce), PARALLEL payers at a time
const queues = [...need.keys()].map((k) => todo.filter(([, j]) => j.payer === k));
await Promise.all(
  Array.from({ length: PARALLEL }, async () => {
    for (let q = queues.shift(); q; q = queues.shift())
      for (const [id, j] of q) {
        if (stop) return;
        await one(id, j).catch((e: unknown) => {
          stop ??= `${id} (${j.payer} → ${j.service}): ${e instanceof Error ? e.message : String(e)}`;
        });
      }
  }),
);
const done = Object.values(state.jobs).filter((j) => j.done);
console.log(
  `${done.length} jobs finished so far, ${done.reduce((n, j) => n + 2 + (j.done!.feedback ? 1 : 0) + (j.service === 'price-feed' ? 0 : 1), state.funding.length)} transactions (incl. providers' submitCompletion)`,
);
if (stop) {
  console.error(`STOPPED: ${stop}`);
  process.exit(1);
}
