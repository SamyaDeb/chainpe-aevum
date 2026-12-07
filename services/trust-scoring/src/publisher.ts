/**
 * Commitment publisher. Sends `commitScores` with the SCORER key only:
 *   - queue: trust_commit_queue, filled by the worker (Δscore ≥ 2, Δconfidence ≥ 5, flags changed, new agent / model) and by
 *     the 6 h refresh of agents that an active PaymentPolicy session names as a recipient;
 *   - batches of ≤ 50 (MAX_BATCH), every cadence (15 min; 60 s in demo config), never more than 1 tx per minTxInterval (60 s);
 *   - a forced commit (`chainpe trust commit <agentId>`) skips the cadence, not the tx rate limit;
 *   - divergence monitor: every on-chain commitment must equal a computation in trust_score_history (same agent, computedAt,
 *     score, confidence, flags, root); anything else is an alert (e.g. a stolen scorer key).
 * The key never leaves the viem account object; nothing here logs it.
 */
import { sql } from 'drizzle-orm';
import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from 'viem';
import type { Db } from '@chainpe-aevum/db';
import { trustScoreRegistryAbi } from '@chainpe-aevum/shared';
import type { Logger } from './worker.ts';

export const MAX_BATCH = 50;

export interface PublisherOptions {
  db: Db;
  chainId: number;
  registry: Address;
  publicClient: PublicClient;
  wallet: WalletClient<Transport, Chain, Account>;
  logger?: Logger;
  cadenceMs?: number;
  minTxIntervalMs?: number;
  sessionRefreshMs?: number;
  batchSize?: number;
  nowMs?: () => number;
}

interface QueueRow {
  agent_id: string;
  reason: string;
  model_version: number;
  score: number;
  confidence: number;
  risk_flags_mask: number;
  evidence_root: string;
  computed_at: string;
  onchain_at: string | null;
}

export interface PublishResult {
  sent: boolean;
  txHash?: Hex;
  agentIds: string[];
  skipped: Array<{ agentId: string; why: string }>;
  gasUsed?: bigint;
  reason?: string;
}

const silent: Logger = { info: () => {}, warn: () => {}, error: () => {} };

export class CommitPublisher {
  private lastTxMs = 0;
  private lastRunMs = 0;
  readonly cadenceMs: number;
  readonly minTxIntervalMs: number;
  readonly sessionRefreshMs: number;
  readonly batchSize: number;
  private readonly log: Logger;
  private readonly nowMs: () => number;

  constructor(private readonly o: PublisherOptions) {
    this.cadenceMs = o.cadenceMs ?? 15 * 60_000;
    this.minTxIntervalMs = o.minTxIntervalMs ?? 60_000;
    this.sessionRefreshMs = o.sessionRefreshMs ?? 6 * 3_600_000;
    this.batchSize = Math.min(MAX_BATCH, o.batchSize ?? MAX_BATCH);
    this.log = o.logger ?? silent;
    this.nowMs = o.nowMs ?? Date.now;
  }

  get scorer(): Address {
    return this.o.wallet.account.address;
  }

  /** Queue agents named as a recipient by an active session whose on-chain score is older than 6 h (or missing). */
  async queueSessionRefresh(): Promise<number> {
    const olderThan = new Date(this.nowMs() - this.sessionRefreshMs).toISOString();
    const r = await this.o.db.execute(sql`
      INSERT INTO trust_commit_queue (chain_id, agent_id, reason)
      SELECT DISTINCT ${this.o.chainId}::int, t.agent_id, 'session_refresh'
      FROM policy_allowlists a
      JOIN spending_policies p ON p.chain_id = a.chain_id AND p.session_key = a.session_key AND p.active AND NOT p.frozen
      JOIN trust_scores t ON t.chain_id = a.chain_id AND t.agent_id::text = a.value
      LEFT JOIN trust_commitments c ON c.chain_id = t.chain_id AND c.agent_id = t.agent_id AND NOT c.removed
      WHERE a.chain_id = ${this.o.chainId} AND a.kind = 'recipient' AND a.allowed
        AND (c.agent_id IS NULL OR c.computed_at < ${olderThan}::timestamptz)
      ON CONFLICT (chain_id, agent_id) DO NOTHING`);
    return r.rowCount ?? 0;
  }

  async enqueue(agentIds: string[], reason = 'forced'): Promise<void> {
    for (const a of agentIds)
      await this.o.db
        .execute(sql`INSERT INTO trust_commit_queue (chain_id, agent_id, reason) VALUES (${this.o.chainId}, ${a}, ${reason})
        ON CONFLICT (chain_id, agent_id) DO UPDATE SET reason = EXCLUDED.reason`);
  }

  /** Cadence-driven pass: does nothing until `cadenceMs` passed since the last pass, unless `force`. */
  async tick(force = false): Promise<PublishResult | null> {
    const now = this.nowMs();
    if (!force && now - this.lastRunMs < this.cadenceMs) return null;
    this.lastRunMs = now;
    await this.queueSessionRefresh();
    return this.publishOnce();
  }

  /** One commitScores tx for up to batchSize queued agents (oldest first). Respects the tx rate limit. */
  async publishOnce(onlyAgents?: string[]): Promise<PublishResult> {
    const now = this.nowMs();
    if (now - this.lastTxMs < this.minTxIntervalMs)
      return {
        sent: false,
        agentIds: [],
        skipped: [],
        reason: `rate limit: ≤ 1 commit tx per ${this.minTxIntervalMs / 1000} s`,
      };
    const rows = (
      await this.o.db.execute(sql`
        SELECT q.agent_id::text, q.reason, t.model_version, t.score, t.confidence, t.risk_flags_mask, t.evidence_root,
          extract(epoch from t.computed_at)::bigint::text AS computed_at, extract(epoch from c.computed_at)::bigint::text AS onchain_at
        FROM trust_commit_queue q
        JOIN LATERAL (SELECT * FROM trust_scores s WHERE s.chain_id = q.chain_id AND s.agent_id = q.agent_id
                      ORDER BY s.model_version DESC LIMIT 1) t ON true
        LEFT JOIN trust_commitments c ON c.chain_id = q.chain_id AND c.agent_id = q.agent_id AND NOT c.removed
        WHERE q.chain_id = ${this.o.chainId} ${onlyAgents ? sql`AND q.agent_id::text = ANY(${`{${onlyAgents.join(',')}}`}::text[])` : sql``}
        ORDER BY q.queued_at, q.agent_id LIMIT ${this.batchSize}`)
    ).rows as unknown as QueueRow[];
    const skipped: PublishResult['skipped'] = [];
    const batch = rows.filter((r) => {
      if (r.onchain_at !== null && BigInt(r.computed_at) <= BigInt(r.onchain_at)) {
        skipped.push({ agentId: r.agent_id, why: 'already committed (computedAt not newer)' });
        return false;
      }
      return true;
    });
    for (const s of skipped)
      await this.o.db.execute(
        sql`DELETE FROM trust_commit_queue WHERE chain_id = ${this.o.chainId} AND agent_id = ${s.agentId}`,
      );
    if (batch.length === 0) return { sent: false, agentIds: [], skipped, reason: 'queue empty' };
    const ids = batch.map((r) => BigInt(r.agent_id));
    const cs = batch.map((r) => ({
      score: r.score,
      confidence: r.confidence,
      riskFlags: r.risk_flags_mask,
      modelVersion: r.model_version,
      computedAt: BigInt(r.computed_at),
      committedAt: 0n,
      evidenceRoot: r.evidence_root as Hex,
    }));
    const agentIds = batch.map((r) => r.agent_id);
    try {
      const { request } = await this.o.publicClient.simulateContract({
        account: this.o.wallet.account,
        address: this.o.registry,
        abi: trustScoreRegistryAbi,
        functionName: 'commitScores',
        args: [ids, cs],
      });
      this.lastTxMs = now;
      const txHash = await this.o.wallet.writeContract(request);
      const rc = await this.o.publicClient.waitForTransactionReceipt({ hash: txHash });
      if (rc.status !== 'success') throw new Error(`commitScores reverted in tx ${txHash}`);
      await this.o.db.execute(sql`DELETE FROM trust_commit_queue WHERE chain_id = ${this.o.chainId}
        AND agent_id::text = ANY(${`{${agentIds.join(',')}}`}::text[])`);
      this.log.info({ txHash, agents: agentIds.length, gasUsed: rc.gasUsed.toString() }, 'commitScores sent');
      return { sent: true, txHash, agentIds, skipped, gasUsed: rc.gasUsed };
    } catch (e) {
      const msg = e instanceof Error ? e.message.split('\n')[0]!.slice(0, 300) : String(e);
      await this.o.db.execute(sql`UPDATE trust_commit_queue SET attempts = attempts + 1, last_error = ${msg}
        WHERE chain_id = ${this.o.chainId} AND agent_id::text = ANY(${`{${agentIds.join(',')}}`}::text[])`);
      this.log.error({ err: msg, agents: agentIds.length }, 'commitScores failed');
      return { sent: false, agentIds, skipped, reason: msg };
    }
  }

  /**
   * Divergence monitor: read each committed agent's on-chain value (getScore) and look for the matching computation in
   * trust_score_history. Returns the agents whose on-chain commitment was never computed here.
   */
  async divergence(): Promise<Array<{ agentId: string; onchain: Record<string, unknown>; why: string }>> {
    const agents = (
      await this.o.db.execute(
        sql`SELECT agent_id::text FROM trust_commitments WHERE chain_id = ${this.o.chainId} AND NOT removed ORDER BY agent_id`,
      )
    ).rows as Array<{ agent_id: string }>;
    const out: Array<{ agentId: string; onchain: Record<string, unknown>; why: string }> = [];
    for (const { agent_id } of agents) {
      const c = (await this.o.publicClient.readContract({
        address: this.o.registry,
        abi: trustScoreRegistryAbi,
        functionName: 'getScore',
        args: [BigInt(agent_id)],
      })) as {
        score: number;
        confidence: number;
        riskFlags: number;
        modelVersion: number;
        computedAt: bigint;
        evidenceRoot: Hex;
      };
      const [h] = (
        await this.o.db.execute(sql`SELECT score, confidence, risk_flags_mask, evidence_root FROM trust_score_history
          WHERE chain_id = ${this.o.chainId} AND agent_id = ${agent_id} AND model_version = ${c.modelVersion}
            AND computed_at = to_timestamp(${c.computedAt.toString()}::bigint) ORDER BY id DESC LIMIT 1`)
      ).rows as Array<{ score: number; confidence: number; risk_flags_mask: number; evidence_root: string }>;
      const onchain = {
        score: c.score,
        confidence: c.confidence,
        riskFlags: c.riskFlags,
        computedAt: c.computedAt.toString(),
        evidenceRoot: c.evidenceRoot,
      };
      if (!h) out.push({ agentId: agent_id, onchain, why: 'no computation with this computedAt' });
      else if (
        h.score !== c.score ||
        h.confidence !== c.confidence ||
        h.risk_flags_mask !== c.riskFlags ||
        h.evidence_root.toLowerCase() !== c.evidenceRoot.toLowerCase()
      )
        out.push({ agentId: agent_id, onchain, why: 'on-chain values differ from the computation' });
    }
    for (const d of out)
      this.log.error(
        { agentId: d.agentId, why: d.why },
        'DIVERGENCE: on-chain trust commitment does not match the API',
      );
    return out;
  }
}
