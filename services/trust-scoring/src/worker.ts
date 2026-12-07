/**
 * Trust worker.
 *   LISTEN chainpe_events → act only on `confirmed` notifications → 2 s debounce per agent → recompute (one graph run over
 *   the confirmed world at the input_block watermark) → trust_scores + trust_score_history + trust_risk_flags → NOTIFY
 * trust_updates → queue the commit.
 *   Graph job every 10 min (all agents + agent_clusters/trust_runs), daily decay sweep at 00:10 UTC, cold start on Registered,
 *   model-version guard (a registered on-chain spec hash must equal the local spec; a new version recomputes everything).
 */
import { sql } from 'drizzle-orm';
import type { Db } from '@chainpe-aevum/db';
import {
  analyzeGraph,
  buildInputs,
  canonicalJson,
  computeScore,
  evidenceRoot,
  MODELS,
  specHash,
  type GraphResult,
  type ModelSpec,
  type ScoreOutput,
  type TrustConfig,
  type World,
} from '@chainpe-aevum/trust-engine';
import { confirmedWatermark, loadWorld, type Offchain } from './load.ts';

export interface Logger {
  info(o: Record<string, unknown>, m?: string): void;
  warn(o: Record<string, unknown>, m?: string): void;
  error(o: Record<string, unknown>, m?: string): void;
}

/**
 * the model to score with. The newest version this engine ships (MODELS) whose spec hash is registered on-chain (indexed
 * `ModelRegistered`, table trust_models) wins; `pin` forces one version (it must be registered with the local hash, else this throws).
 * With nothing registered yet it falls back to v1 (scores are computed but not committable until v1 is registered). Logs the choice.
 */
export async function selectModel(
  db: Db,
  chainId: number,
  o: { pin?: number; logger?: Logger } = {},
): Promise<{ spec: ModelSpec; reason: string }> {
  const log = o.logger ?? silent;
  const rows = (
    await db.execute(
      sql`SELECT model_version, spec_hash FROM trust_models WHERE chain_id = ${chainId} AND NOT removed ORDER BY model_version`,
    )
  ).rows as Array<{ model_version: number; spec_hash: string }>;
  const onchain = new Map(rows.map((r) => [r.model_version, r.spec_hash.toLowerCase()])); // integer column
  const matches = (v: number) => !!MODELS[v] && onchain.get(v) === specHash(MODELS[v]!).toLowerCase();
  if (o.pin !== undefined) {
    if (!MODELS[o.pin]) throw new Error(`TRUST_MODEL_VERSION=${o.pin}: this engine has no model v${o.pin}`);
    if (!matches(o.pin))
      throw new Error(`TRUST_MODEL_VERSION=${o.pin}: v${o.pin} is not registered on-chain with the local spec hash`);
    log.info({ modelVersion: o.pin }, `trust model v${o.pin} (pinned by TRUST_MODEL_VERSION)`);
    return { spec: MODELS[o.pin]!, reason: 'pinned' };
  }
  const best = Object.keys(MODELS)
    .map((k) => parseInt(k, 10))
    .sort((a, b) => b - a)
    .find(matches);
  if (best !== undefined) {
    log.info({ modelVersion: best }, `trust model v${best} (newest registered on-chain)`);
    return { spec: MODELS[best]!, reason: 'registered' };
  }
  log.warn(
    { modelVersion: 1, registered: [...onchain.keys()] },
    'no local model is registered on-chain: falling back to v1',
  );
  return { spec: MODELS[1]!, reason: 'fallback' };
}

export interface WorkerOptions {
  db: Db;
  chainId: number;
  spec: ModelSpec;
  trust: TrustConfig;
  logger?: Logger;
  /** unix seconds; injectable for tests */
  now?: () => number;
  debounceMs?: number;
  graphIntervalMs?: number;
}

/** Commit rules */
export const COMMIT_RULES = { scoreDelta: 2, confidenceDelta: 5 } as const;

export interface RecomputeResult {
  inputBlock: number;
  evalTime: number;
  scores: Map<string, ScoreOutput>;
  queued: string[];
}

const silent: Logger = { info: () => {}, warn: () => {}, error: () => {} };
const iso = (s: number) => new Date(s * 1000).toISOString();
const r6s = (x: number) => x.toFixed(6);

export class TrustWorker {
  readonly db: Db;
  readonly chainId: number;
  readonly spec: ModelSpec;
  readonly trust: TrustConfig;
  readonly log: Logger;
  readonly now: () => number;
  readonly debounceMs: number;
  readonly graphIntervalMs: number;
  private pending = new Map<string, { first: number; last: number }>();
  private lastGraph = 0;
  private lastSweepDay = -1;
  metrics = { recomputes: 0, agentsScored: 0, lastLatencyMs: 0 };

  constructor(o: WorkerOptions) {
    this.db = o.db;
    this.chainId = o.chainId;
    this.spec = o.spec;
    this.trust = o.trust;
    this.log = o.logger ?? silent;
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.debounceMs = o.debounceMs ?? 2000;
    this.graphIntervalMs = o.graphIntervalMs ?? 10 * 60_000;
  }

  /** Model-version guard: refuse a local spec whose hash differs from the one registered on-chain for its version. */
  async guardModel(): Promise<{ registered: boolean; staleVersions: number[] }> {
    const want = specHash(this.spec);
    const [m] = (
      await this.db
        .execute(sql`SELECT spec_hash FROM trust_models WHERE chain_id = ${this.chainId} AND model_version = ${this.spec.modelVersion}
        AND NOT removed`)
    ).rows as Array<{ spec_hash: string }>;
    if (m && m.spec_hash.toLowerCase() !== want.toLowerCase())
      throw new Error(
        `model v${this.spec.modelVersion}: on-chain spec hash ${m.spec_hash} != local ${want}; refusing to score`,
      );
    if (!m)
      this.log.warn(
        { modelVersion: this.spec.modelVersion },
        'model not registered on-chain (yet): scores will not be committable',
      );
    const stale = (
      await this.db.execute(
        sql`SELECT DISTINCT model_version FROM trust_scores WHERE chain_id = ${this.chainId} AND model_version <> ${this.spec.modelVersion}`,
      )
    ).rows as Array<{ model_version: number }>;
    return { registered: !!m, staleVersions: stale.map((r) => r.model_version) };
  }

  /** Agents touched by the given (confirmed) events. */
  async agentsForEvents(events: Array<{ tx: string; log: number }>): Promise<string[]> {
    if (events.length === 0) return [];
    const out = new Set<string>();
    for (const e of events) {
      const [row] = (
        await this.db
          .execute(sql`SELECT event_name, args, entity_keys FROM indexed_events WHERE chain_id = ${this.chainId}
          AND tx_hash = ${e.tx} AND log_index = ${e.log}`)
      ).rows as Array<{ event_name: string; args: Record<string, string>; entity_keys: string[] }>;
      if (!row) continue;
      for (const k of row.entity_keys) {
        const [type, id, client] = k.split(':');
        if (type === 'agent' || type === 'feedback') out.add(id!);
        if (type === 'feedback' && client) {
          const a = (
            await this.db.execute(sql`SELECT agent_id::text FROM agents WHERE chain_id = ${this.chainId}
            AND (owner = ${client} OR agent_wallet = ${client})`)
          ).rows as Array<{ agent_id: string }>;
          for (const x of a) out.add(x.agent_id);
        }
        if (type === 'request' || type === 'payment') {
          const rs = (
            await this.db
              .execute(sql`SELECT provider_agent_id::text AS p, consumer_agent_id::text AS c FROM service_requests
            WHERE chain_id = ${this.chainId} AND (request_id = ${id} OR payment_id = ${id})`)
          ).rows as Array<{ p: string; c: string | null }>;
          for (const r of rs) {
            out.add(r.p);
            if (r.c) out.add(r.c);
          }
        }
        if (type === 'validation') {
          const v = (
            await this.db.execute(
              sql`SELECT agent_id::text FROM validation_records WHERE chain_id = ${this.chainId} AND request_hash = ${id}`,
            )
          ).rows as Array<{ agent_id: string }>;
          for (const x of v) out.add(x.agent_id);
        }
      }
    }
    out.delete('0'); // reserved agentId ("no agent")
    return [...out].sort();
  }

  /** Debounce: an agent becomes due `debounceMs` after its last trigger (at most 5× debounceMs after the first). */
  touch(agentIds: string[], atMs = Date.now()): void {
    for (const a of agentIds) {
      const p = this.pending.get(a);
      this.pending.set(a, { first: p?.first ?? atMs, last: atMs });
    }
  }

  due(atMs = Date.now()): string[] {
    const out: string[] = [];
    for (const [a, p] of this.pending)
      if (atMs - p.last >= this.debounceMs || atMs - p.first >= 5 * this.debounceMs) {
        out.push(a);
        this.pending.delete(a);
      }
    return out.sort();
  }

  /**
   * One recompute at the confirmed watermark. `agentIds` undefined → all agents. The graph always runs over the whole world,
   * so a recompute is reproducible from (input_block, evalTime, offchain snapshot) alone.
   */
  async recompute(agentIds?: string[], o: { reason?: string; persistGraph?: boolean } = {}): Promise<RecomputeResult> {
    const started = Date.now();
    const { block: inputBlock } = await confirmedWatermark(this.db, this.chainId);
    const evalTime = this.now();
    const world = await loadWorld(this.db, this.chainId, inputBlock, evalTime);
    const graph = analyzeGraph(world, this.spec, this.trust, evalTime);
    const targets = (agentIds ?? world.agents.map((a) => a.agentId)).filter((id) =>
      world.agents.some((a) => a.agentId === id),
    );
    const scores = new Map<string, ScoreOutput>();
    const queued: string[] = [];
    for (const id of targets) {
      const out = computeScore(buildInputs(world, graph, id, this.trust, evalTime), this.spec, evalTime);
      scores.set(id, out);
      if (await this.persist(out, inputBlock, snapshotOffchain(world, id), o.reason ?? 'event')) queued.push(id);
    }
    if (o.persistGraph) await this.persistGraph(graph, inputBlock);
    if (targets.length > 0)
      await this.db.execute(
        sql`SELECT pg_notify('trust_updates', ${JSON.stringify({ chainId: this.chainId, agentIds: targets.slice(0, 500), inputBlock })})`,
      );
    this.metrics.recomputes++;
    this.metrics.agentsScored += targets.length;
    this.metrics.lastLatencyMs = Date.now() - started;
    this.log.info(
      { agents: targets.length, inputBlock, queued: queued.length, ms: this.metrics.lastLatencyMs, reason: o.reason },
      'trust recompute',
    );
    return { inputBlock, evalTime, scores, queued };
  }

  /** Write the score rows and flags; queue a commit when §4 says so. Returns true when queued. */
  async persist(out: ScoreOutput, inputBlock: number, offchain: Offchain, reason: string): Promise<boolean> {
    const root = evidenceRoot(out.agentId, out.evidence);
    const components = Object.fromEntries(Object.entries(out.components).map(([k, v]) => [k, r6s(v)]));
    const top = {
      components: Object.fromEntries(
        Object.entries(out.explanations).map(([k, e]) => [
          k,
          {
            value: e.value,
            weight: e.weight,
            n: e.n,
            effectiveWeight: e.effectiveWeight,
            detail: e.detail,
            top: e.top,
          },
        ]),
      ),
      raw: out.raw,
      confidence: out.confidenceDetail,
      flags: out.riskFlags.map((f) => ({ code: f.code, severity: f.severity })),
      offchain,
      reason,
    };
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`
        INSERT INTO trust_scores (chain_id, agent_id, model_version, score, confidence, components, risk_flags_mask, evidence_root, input_block, computed_at)
        VALUES (${this.chainId}, ${out.agentId}, ${out.modelVersion}, ${out.score}, ${out.confidence}, ${JSON.stringify(components)}::jsonb,
          ${out.riskFlagsMask}, ${root}, ${inputBlock}, ${iso(out.evalTime)})
        ON CONFLICT (chain_id, agent_id, model_version) DO UPDATE SET score = EXCLUDED.score, confidence = EXCLUDED.confidence,
          components = EXCLUDED.components, risk_flags_mask = EXCLUDED.risk_flags_mask, evidence_root = EXCLUDED.evidence_root,
          input_block = EXCLUDED.input_block, computed_at = EXCLUDED.computed_at`);
      await tx.execute(sql`
        INSERT INTO trust_score_history (chain_id, agent_id, model_version, score, confidence, components, risk_flags_mask, top_factors,
          evidence_root, input_block, computed_at)
        VALUES (${this.chainId}, ${out.agentId}, ${out.modelVersion}, ${out.score}, ${out.confidence}, ${JSON.stringify(components)}::jsonb,
          ${out.riskFlagsMask}, ${JSON.stringify(top)}::jsonb, ${root}, ${inputBlock}, ${iso(out.evalTime)})`);
      // flags: upsert the raised ones (last_seen, expiry), deactivate the rest (they are past their detection window)
      const raised: string[] = [];
      for (const f of out.riskFlags) {
        const key = String((f.evidence as { key?: unknown }).key ?? f.code);
        raised.push(`${f.code}|${key}`);
        const days = (this.spec.flagExpiryDays as Record<string, number>)[f.code] ?? this.spec.flagExpiryDays.default;
        await tx.execute(sql`
          INSERT INTO trust_risk_flags (chain_id, agent_id, code, severity, related_agent_ids, evidence, first_seen, last_seen, active, expires_at)
          VALUES (${this.chainId}, ${out.agentId}, ${f.code}, ${f.severity}::flag_severity, ${`{${f.related.join(',')}}`}::numeric[],
            ${JSON.stringify({ ...f.evidence, key })}::jsonb, ${iso(out.evalTime)}, ${iso(out.evalTime)}, true, ${iso(out.evalTime + days * 86_400)})
          ON CONFLICT (chain_id, agent_id, code, (evidence->>'key')) DO UPDATE SET severity = EXCLUDED.severity,
            related_agent_ids = EXCLUDED.related_agent_ids, evidence = EXCLUDED.evidence, last_seen = EXCLUDED.last_seen,
            active = true, expires_at = EXCLUDED.expires_at`);
      }
      await tx.execute(sql`UPDATE trust_risk_flags SET active = false WHERE chain_id = ${this.chainId} AND agent_id = ${out.agentId}
        AND active AND NOT ((code || '|' || coalesce(evidence->>'key', code)) = ANY(${`{${raised.map((r) => `"${r}"`).join(',')}}`}::text[]))`);

      // commit queue: Δscore ≥ 2, Δconfidence ≥ 5, flags changed, or never committed
      const [onchain] = (
        await tx.execute(sql`SELECT score, confidence, risk_flags_mask, model_version FROM trust_commitments
          WHERE chain_id = ${this.chainId} AND agent_id = ${out.agentId} AND NOT removed`)
      ).rows as Array<{ score: number; confidence: number; risk_flags_mask: number; model_version: number }>;
      const base = onchain ?? null;
      let why: string | null = null;
      if (!base) why = 'new_agent';
      else if (base.model_version !== out.modelVersion) why = 'model_version';
      else if (Math.abs(base.score - out.score) >= COMMIT_RULES.scoreDelta) why = 'score_delta';
      else if (Math.abs(base.confidence - out.confidence) >= COMMIT_RULES.confidenceDelta) why = 'confidence_delta';
      else if (base.risk_flags_mask !== out.riskFlagsMask) why = 'flags_changed';
      if (!why) return false;
      await tx.execute(sql`
        INSERT INTO trust_commit_queue (chain_id, agent_id, reason) VALUES (${this.chainId}, ${out.agentId}, ${why})
        ON CONFLICT (chain_id, agent_id) DO UPDATE SET reason = EXCLUDED.reason`);
      return true;
    });
  }

  async persistGraph(graph: GraphResult, inputBlock: number): Promise<string> {
    const [run] = (
      await this.db.execute(sql`INSERT INTO trust_runs (model_version, input_block, stats, finished_at)
        VALUES (${this.spec.modelVersion}, ${inputBlock}, ${JSON.stringify({ ...graph.stats, anomalies: graph.anomalies })}::jsonb, now())
        RETURNING run_id`)
    ).rows as Array<{ run_id: string }>;
    for (const [cid, c] of graph.clusters.clusters)
      for (const m of c.members)
        await this.db.execute(sql`INSERT INTO agent_clusters (chain_id, run_id, cluster_id, agent_id, signals)
          VALUES (${this.chainId}, ${run!.run_id}, ${cid}, ${m}, ${JSON.stringify({ confidence: c.confidence, signals: c.signals })}::jsonb)`);
    for (const a of graph.anomalies)
      this.log.warn({ anomaly: a }, 'ANOMALY: feedback count z-score (logged for review, no flag in v1)');
    return run!.run_id;
  }

  /**
   * Determinism check: recompute the latest history row of `agentId` at its input_block, its
   * computed_at and its off-chain snapshot, and compare score, confidence, components, flags and evidence root.
   */
  async determinismCheck(
    agentId: string,
  ): Promise<{ ok: boolean; stored: Record<string, unknown>; recomputed: Record<string, unknown> }> {
    const [h] = (
      await this.db
        .execute(sql`SELECT score, confidence, components, risk_flags_mask, evidence_root, input_block::text, extract(epoch from computed_at)::bigint::text AS at,
          top_factors FROM trust_score_history WHERE chain_id = ${this.chainId} AND agent_id = ${agentId} ORDER BY id DESC LIMIT 1`)
    ).rows as Array<{
      score: number;
      confidence: number;
      components: Record<string, string>;
      risk_flags_mask: number;
      evidence_root: string;
      input_block: string;
      at: string;
      top_factors: { offchain: Offchain };
    }>;
    if (!h) throw new Error(`no trust history for agent ${agentId}`);
    const out = await this.scoreAt(agentId, parseInt(h.input_block, 10), parseInt(h.at, 10), h.top_factors.offchain);
    const recomputed = {
      score: out.score,
      confidence: out.confidence,
      components: Object.fromEntries(Object.entries(out.components).map(([k, v]) => [k, r6s(v)])),
      risk_flags_mask: out.riskFlagsMask,
      evidence_root: evidenceRoot(agentId, out.evidence),
    };
    const stored = {
      score: h.score,
      confidence: h.confidence,
      components: h.components,
      risk_flags_mask: h.risk_flags_mask,
      evidence_root: h.evidence_root,
    };
    return { ok: canonicalJson(stored) === canonicalJson(recomputed), stored, recomputed }; // jsonb reorders keys
  }

  async scoreAt(agentId: string, inputBlock: number, evalTime: number, offchain?: Offchain): Promise<ScoreOutput> {
    const world: World = await loadWorld(this.db, this.chainId, inputBlock, evalTime, offchain);
    const graph = analyzeGraph(world, this.spec, this.trust, evalTime);
    return computeScore(buildInputs(world, graph, agentId, this.trust, evalTime), this.spec, evalTime);
  }

  /** Scheduled work: graph job every graphIntervalMs; decay sweep once per UTC day after 00:10. */
  async scheduled(atMs = Date.now()): Promise<string | null> {
    const d = new Date(atMs);
    const day = Math.floor(atMs / 86_400_000);
    if (this.lastSweepDay !== day && d.getUTCHours() * 60 + d.getUTCMinutes() >= 10) {
      this.lastSweepDay = day;
      this.lastGraph = atMs;
      await this.recompute(undefined, { reason: 'decay_sweep', persistGraph: true });
      return 'decay_sweep';
    }
    if (atMs - this.lastGraph >= this.graphIntervalMs) {
      this.lastGraph = atMs;
      await this.recompute(undefined, { reason: 'graph_job', persistGraph: true });
      return 'graph_job';
    }
    return null;
  }

  /** Mark the sweep as done for today (startup after 00:10 must not sweep twice if a graph job already ran). */
  markSwept(atMs = Date.now()) {
    this.lastSweepDay = Math.floor(atMs / 86_400_000);
    this.lastGraph = atMs;
  }
}

/** Off-chain inputs of one subject, stored with its history row so a re-check uses the same values. */
export function snapshotOffchain(world: World, agentId: string): Offchain {
  const a = world.agents.find((x) => x.agentId === agentId);
  return {
    availability: { [agentId]: a?.availability24h ?? null },
    overrides: world.overrides[agentId] ? { [agentId]: world.overrides[agentId]! } : {},
  };
}

/** Parse a chainpe_events NOTIFY payload; only `confirmed` events count. */
export function confirmedEvents(payload: string): Array<{ tx: string; log: number; name: string }> {
  try {
    const p = JSON.parse(payload) as { events?: Array<{ tx: string; log: number; name: string; finality: string }> };
    return (p.events ?? []).filter((e) => e.finality === 'confirmed');
  } catch {
    return [];
  }
}
