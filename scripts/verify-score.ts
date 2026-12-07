/**
 * / TR-05: verify an on-chain trust commitment from public data.
 *
 *   1. read TrustScoreRegistry.getScore(agentId) and modelSpecHash(modelVersion) from the chain (RPC);
 *   2. check keccak256(canonical packages/trust-engine/models/v1.json) == the registered spec hash;
 *   3. find the computation with that computedAt in the indexer DB (its input_block and off-chain snapshot);
 *   4. rebuild the world from the indexer DB at that input_block, re-run the engine, rebuild the evidence Merkle tree;
 *   5. compare score, confidence, riskFlags and evidenceRoot with the chain. Exit 0 on a full match, 1 otherwise.
 *
 *   DATABASE_URL=… tsx scripts/verify-score.ts --agent 7 [--network local|aevum-testnet] [--deployment <file>] [--rpc <url>]
 * Read-only: no transaction is sent.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, type Hex, type PublicClient } from 'viem';
import { createDb, type Db } from '../packages/db/src/index.ts';
import {
  getNetwork,
  readDeploymentFile,
  requireContract,
  toViemChain,
  trustScoreRegistryAbi,
  type NetworkConfig,
} from '../packages/shared/src/index.ts';
import { evidenceRoot, MODELS, specHash, type TrustConfig } from '../packages/trust-engine/src/index.ts';
import { TrustWorker } from '../services/trust-scoring/src/index.ts';
import { sql } from 'drizzle-orm';

export interface VerifyResult {
  ok: boolean;
  agentId: string;
  onchain: {
    score: number;
    confidence: number;
    riskFlags: number;
    modelVersion: number;
    computedAt: string;
    evidenceRoot: Hex;
  };
  recomputed?: { score: number; confidence: number; riskFlags: number; evidenceRoot: Hex };
  checks: Array<{ ok: boolean; what: string }>;
}

export async function verifyScore(o: {
  db: Db;
  client: PublicClient;
  cfg: NetworkConfig;
  agentId: string;
  trust: TrustConfig;
}): Promise<VerifyResult> {
  const reg = requireContract(o.cfg, 'trustScoreRegistry');
  const checks: VerifyResult['checks'] = [];
  const check = (ok: boolean, what: string) => (checks.push({ ok, what }), ok);
  const c = (await o.client.readContract({
    address: reg,
    abi: trustScoreRegistryAbi,
    functionName: 'getScore',
    args: [BigInt(o.agentId)],
  })) as {
    score: number;
    confidence: number;
    riskFlags: number;
    modelVersion: number;
    computedAt: bigint;
    evidenceRoot: Hex;
  };
  const onchain = {
    score: c.score,
    confidence: c.confidence,
    riskFlags: c.riskFlags,
    modelVersion: c.modelVersion,
    computedAt: c.computedAt.toString(),
    evidenceRoot: c.evidenceRoot,
  };
  if (!check(c.computedAt !== 0n, `agent ${o.agentId} has an on-chain commitment`))
    return { ok: false, agentId: o.agentId, onchain, checks };
  const registered = (await o.client.readContract({
    address: reg,
    abi: trustScoreRegistryAbi,
    functionName: 'modelSpecHash',
    args: [c.modelVersion],
  })) as Hex;
  // v1 and v2 scores are both verifiable; each is recomputed with its own model file
  const spec = MODELS[c.modelVersion];
  if (!check(!!spec, `model version ${c.modelVersion} is one this engine ships (${Object.keys(MODELS).join(', ')})`))
    return { ok: false, agentId: o.agentId, onchain, checks };
  check(
    registered.toLowerCase() === specHash(spec!),
    `on-chain modelSpecHash(${c.modelVersion}) ${registered} = keccak256(canonical models/v${c.modelVersion}.json)`,
  );
  const [h] = (
    await o.db.execute(sql`SELECT input_block::text, top_factors FROM trust_score_history
      WHERE chain_id = ${o.cfg.chainId} AND agent_id = ${o.agentId} AND model_version = ${c.modelVersion}
        AND computed_at = to_timestamp(${c.computedAt.toString()}::bigint) ORDER BY id DESC LIMIT 1`)
  ).rows as Array<{ input_block: string; top_factors: { offchain?: Record<string, never> } | null }>;
  if (!check(!!h, `the indexer DB has the computation with computedAt ${c.computedAt}`))
    return { ok: false, agentId: o.agentId, onchain, checks };
  const w = new TrustWorker({ db: o.db, chainId: o.cfg.chainId, spec: spec!, trust: o.trust });
  const out = await w.scoreAt(
    o.agentId,
    parseInt(h!.input_block, 10),
    parseInt(c.computedAt.toString(), 10),
    h!.top_factors?.offchain,
  );
  const recomputed = {
    score: out.score,
    confidence: out.confidence,
    riskFlags: out.riskFlagsMask,
    evidenceRoot: evidenceRoot(o.agentId, out.evidence),
  };
  check(recomputed.score === c.score, `score ${recomputed.score} = on-chain ${c.score}`);
  check(recomputed.confidence === c.confidence, `confidence ${recomputed.confidence} = on-chain ${c.confidence}`);
  check(recomputed.riskFlags === c.riskFlags, `riskFlags ${recomputed.riskFlags} = on-chain ${c.riskFlags}`);
  check(
    recomputed.evidenceRoot === c.evidenceRoot.toLowerCase(),
    `evidence root ${recomputed.evidenceRoot} = on-chain ${c.evidenceRoot} (${out.evidence.length} leaves)`,
  );
  return { ok: checks.every((x) => x.ok), agentId: o.agentId, onchain, recomputed, checks };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const agentId = arg('agent');
  if (!agentId || !/^\d+$/.test(agentId) || !process.env.DATABASE_URL) {
    console.error(
      'usage: DATABASE_URL=… tsx scripts/verify-score.ts --agent <id> [--network local|aevum-testnet] [--deployment <file>] [--rpc <url>]',
    );
    return 2;
  }
  const network = (arg('network') ?? 'aevum-testnet') as 'aevum-testnet' | 'local';
  const deployment = arg('deployment') ? readDeploymentFile(resolve(arg('deployment')!)) : undefined;
  const rpc = arg('rpc');
  const cfg = getNetwork(network, {
    env: rpc ? { AEVUM_RPC_URL: rpc, LOCAL_RPC_URL: rpc } : process.env,
    ...(deployment ? { deployment } : {}),
    require: ['trustScoreRegistry'],
  });
  const client = createPublicClient({ chain: toViemChain(cfg), transport: http(cfg.rpcUrl) }) as PublicClient;
  const db = createDb(process.env.DATABASE_URL);
  const list = (s?: string) =>
    (s ?? '')
      .split(',')
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
  try {
    const r = await verifyScore({
      db,
      client,
      cfg,
      agentId,
      trust: {
        neutralFunders: [
          ...(cfg.infra.faucets ?? []).map((a) => a.toLowerCase()),
          ...list(process.env.TRUST_NEUTRAL_FUNDERS),
        ],
        sharedHostSuffixes: list(
          process.env.TRUST_SHARED_HOST_SUFFIXES ??
            'vercel.app,railway.app,netlify.app,onrender.com,fly.dev,github.io,pages.dev',
        ),
        chainpeValidators: list(process.env.TRUST_VALIDATORS),
      },
    });
    for (const c of r.checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.what}`);
    console.log(`verify-score agent ${agentId}: ${r.ok ? 'MATCH' : 'MISMATCH'}`);
    return r.ok ? 0 : 1;
  } finally {
    await db.$client.end();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => (process.exitCode = code),
    (e: unknown) => {
      console.error(e instanceof Error ? e.message : e);
      process.exitCode = 1;
    },
  );
}
