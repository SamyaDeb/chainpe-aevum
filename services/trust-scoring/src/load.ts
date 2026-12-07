/**
 * Load the trust engine's World from the indexer DB: `confirmed`/`verified` chain data with
 * block ≤ inputBlock (and times ≤ the input block's time), so a recompute at the same input_block sees the same facts.
 * Off-chain inputs (probe availability, admin overrides) are snapshotted into trust_score_history.top_factors.offchain by the
 * worker and passed back here on a determinism check.
 *
 * Known limit: agents' owner/agentWallet and service endpoints/prices are read as they are
 * now, not as of inputBlock; a wallet change between a computation and its re-check can change the re-check.
 */
import { sql } from 'drizzle-orm';
import type { Hex } from 'viem';
import type { Db } from '@chainpe-aevum/db';
import type { FlagCode, Outcome, World } from '@chainpe-aevum/trust-engine';

const FINAL = sql.raw(`('confirmed','verified')`);
const secs = (d: string | Date | null) => (d ? Math.floor(new Date(d).getTime() / 1000) : 0);
const int = (v: string | number | null) => (v === null ? 0 : typeof v === 'number' ? v : parseInt(v, 10));
const q = async <T>(db: Pick<Db, 'execute'>, s: ReturnType<typeof sql>) => (await db.execute(s)).rows as T[];

export interface Offchain {
  availability?: Record<string, number | null>;
  overrides?: Record<string, FlagCode[]>;
}

/** Highest block whose events are all final; 0 when nothing is final yet. Also its time (unix s). */
export async function confirmedWatermark(
  db: Pick<Db, 'execute'>,
  chainId: number,
): Promise<{ block: number; time: number }> {
  const [r] = await q<{ b: string | null; t: string | Date | null }>(
    db,
    sql`SELECT max(block_number)::text AS b, max(block_time) AS t FROM indexed_events
        WHERE chain_id = ${chainId} AND NOT removed AND finality IN ${FINAL}`,
  );
  return { block: r?.b ? parseInt(r.b, 10) : 0, time: secs(r?.t ?? null) };
}

export async function loadWorld(
  db: Pick<Db, 'execute'>,
  chainId: number,
  inputBlock: number,
  evalTime: number,
  offchain?: Offchain,
): Promise<World> {
  const blockTime = (
    await q<{ t: string | Date | null }>(
      db,
      sql`SELECT max(block_time) AS t FROM indexed_events WHERE chain_id = ${chainId} AND block_number <= ${inputBlock} AND NOT removed`,
    )
  )[0]?.t;
  const until = new Date(Math.min(evalTime, secs(blockTime ?? null) || evalTime) * 1000).toISOString();

  const agents = await q<{
    agent_id: string;
    owner: string;
    agent_wallet: string | null;
    registered_at: string | Date;
    registered_block: string;
    domain_verified: boolean;
    hosts: string[] | null;
    availability: string | null;
  }>(
    db,
    sql`SELECT a.agent_id::text, a.owner, a.agent_wallet, a.registered_at, a.registered_block::text, a.domain_verified,
          (SELECT array_agg(DISTINCT substring(s.endpoint from '^[a-z]+://([^/:?#]+)')) FROM agent_services s
             WHERE s.chain_id = a.chain_id AND s.agent_id = a.agent_id) AS hosts,
          (SELECT avg(s.availability_24h)::text FROM agent_services s
             WHERE s.chain_id = a.chain_id AND s.agent_id = a.agent_id AND s.active AND s.availability_24h IS NOT NULL) AS availability
        FROM agents a
        WHERE a.chain_id = ${chainId} AND a.registered_block <= ${inputBlock} AND a.finality IN ${FINAL}
          AND a.agent_id <> 0`, // agentId 0 is the reserved token (parked at 0x…dEaD); ChainPe uses 0 for "no agent"
  );

  const requests = await q<{
    request_id: string;
    payment_id: string;
    block_number: string;
    log_index: number;
    provider: string;
    consumer: string | null;
    payer: string;
    mode: 'direct' | 'escrow';
    outcome: Outcome | null;
    payer_share_bps: number | null;
    amount: string;
    refunded: string;
    evidence_level: number | null;
    paid_at: string | Date | null;
    terminal_at: string | Date | null;
    price: string | null;
    dispute_status: string | null;
  }>(
    db,
    sql`SELECT r.request_id, r.payment_id, p.block_number::text, p.log_index, r.provider_agent_id::text AS provider,
          coalesce(r.consumer_agent_id, p.payer_agent_id)::text AS consumer, r.payer, r.mode, r.outcome, r.payer_share_bps,
          r.amount_atomic::text AS amount, p.refunded_atomic::text AS refunded, r.evidence_level, p.block_time AS paid_at,
          CASE WHEN r.terminal_at <= ${until}::timestamptz THEN r.terminal_at END AS terminal_at,
          s.price_atomic::text AS price, d.status::text AS dispute_status
        FROM service_requests r
        JOIN payments p ON p.chain_id = r.chain_id AND p.payment_id = r.payment_id
        LEFT JOIN agent_services s ON s.chain_id = r.chain_id AND s.service_id = r.service_id
        LEFT JOIN disputes d ON d.chain_id = r.chain_id AND d.payment_id = r.payment_id AND d.opened_block <= ${inputBlock}
        WHERE r.chain_id = ${chainId} AND NOT p.removed AND p.finality IN ${FINAL} AND p.block_number <= ${inputBlock}`,
  );

  const feedback = await q<{
    agent_id: string;
    client: string;
    feedback_index: string;
    value: string;
    request_id: string | null;
    block_number: string;
    log_index: number;
    block_time: string | Date | null;
    counted: boolean;
    revoked: boolean;
    file_ok: boolean | null;
    evidence_level: number | null;
  }>(
    db,
    sql`SELECT f.agent_id::text, f.client, f.feedback_index::text, f.value::text, f.request_id, f.block_number::text, f.log_index,
          f.block_time, f.counted, f.revoked, f.file_ok, r.evidence_level
        FROM reputation_feedback f
        -- several payers may share a requestId; take the request this feedback is about (payee, then client), one row only
        LEFT JOIN LATERAL (
          SELECT r.evidence_level FROM service_requests r
          LEFT JOIN payments p ON p.chain_id = r.chain_id AND p.payment_id = r.payment_id
          WHERE r.chain_id = f.chain_id AND r.request_id = f.request_id
          ORDER BY (r.provider_agent_id = f.agent_id) DESC,
            (r.payer = f.client OR p.session_key = f.client OR EXISTS (SELECT 1 FROM agents a WHERE a.chain_id = r.chain_id
              AND a.agent_id = r.consumer_agent_id AND (a.agent_wallet = f.client OR a.owner = f.client))) DESC,
            p.block_number NULLS LAST, r.payer, r.payer_agent_id
          LIMIT 1
        ) r ON true
        WHERE f.chain_id = ${chainId} AND NOT f.removed AND f.finality IN ${FINAL} AND f.block_number <= ${inputBlock}`,
  );

  const validations = await q<{
    request_hash: string;
    agent_id: string;
    validator: string;
    response: number | null;
    responded_at: string | Date | null;
    block_number: string;
    log_index: number;
  }>(
    db,
    sql`SELECT request_hash, agent_id::text, validator, response, responded_at, block_number::text, log_index FROM validation_records
        WHERE chain_id = ${chainId} AND NOT removed AND finality IN ${FINAL} AND block_number <= ${inputBlock}
          AND response IS NOT NULL AND responded_at <= ${until}::timestamptz`,
  );

  // payment attempts that failed for a reason attributable to a party; off-chain relayer data
  const failures = await q<{
    intent_hash: string;
    code: string;
    intent: { payerAgentId?: string; payeeAgentId?: string; payer?: string; amount?: string };
    amount: string;
    updated_at: string | Date;
    id: string;
  }>(
    db,
    sql`SELECT intent_hash, last_error_code AS code, intent, amount_atomic::text AS amount, updated_at, id::text
        FROM payment_intents
        WHERE chain_id = ${chainId} AND status = 'failed' AND last_error_code IS NOT NULL AND updated_at <= ${until}::timestamptz`,
  );

  const transfers = await q<{
    from_address: string;
    to_address: string;
    block_time: string | Date | null;
    block_number: string;
    log_index: number;
    token: 'native' | 'tusd8';
  }>(
    db,
    sql`SELECT from_address, to_address, block_time, block_number::text, log_index, token FROM funding_transfers
        WHERE chain_id = ${chainId} AND NOT removed AND block_number <= ${inputBlock}`,
  );

  // rater credibility: each agent's latest commitment at or before inputBlock (public chain data, no recursion within a run)
  const raters = await q<{ agent_id: string; score: string; confidence: string }>(
    db,
    sql`SELECT DISTINCT ON (args->>'agentId') args->>'agentId' AS agent_id, args->>'score' AS score, args->>'confidence' AS confidence
        FROM indexed_events WHERE chain_id = ${chainId} AND NOT removed AND finality IN ${FINAL} AND event_name = 'ScoreCommitted'
          AND block_number <= ${inputBlock}
        ORDER BY args->>'agentId', block_number DESC, log_index DESC`,
  );

  const overrides: Record<string, FlagCode[]> = offchain?.overrides ?? {};
  if (!offchain?.overrides) {
    const rowsO = await q<{ agent_id: string; code: FlagCode }>(
      db,
      sql`SELECT agent_id::text, code FROM trust_overrides WHERE chain_id = ${chainId}
          AND created_at <= to_timestamp(${evalTime}) AND (expires_at IS NULL OR expires_at > to_timestamp(${evalTime}))`,
    );
    for (const o of rowsO) (overrides[o.agent_id] ??= []).push(o.code);
    for (const k of Object.keys(overrides)) overrides[k]!.sort();
  }

  const order = <T>(a: T[], key: (x: T) => string) =>
    a.sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0));
  return {
    agents: order(
      agents.map((a) => ({
        agentId: a.agent_id,
        owner: a.owner.toLowerCase(),
        wallet: a.agent_wallet?.toLowerCase() ?? null,
        registeredAt: secs(a.registered_at),
        registeredBlock: int(a.registered_block),
        domainVerified: a.domain_verified,
        endpointHosts: (a.hosts ?? []).filter((h): h is string => !!h).sort(),
        availability24h:
          offchain?.availability && a.agent_id in offchain.availability
            ? offchain.availability[a.agent_id]!
            : a.availability === null
              ? null
              : Math.round(parseFloatSafe(a.availability) * 1e4) / 1e4,
      })),
      (a) => a.agentId.padStart(78, '0'),
    ),
    requests: order(
      requests.map((r) => {
        const terminalAt = secs(r.terminal_at) || null;
        return {
          requestId: r.request_id as Hex,
          paymentId: r.payment_id as Hex,
          block: int(r.block_number),
          logIndex: r.log_index,
          provider: r.provider,
          consumer: r.consumer && r.consumer !== '0' ? r.consumer : null,
          payer: r.payer.toLowerCase(),
          mode: r.mode,
          outcome: terminalAt ? r.outcome : null,
          payerShareBps: r.payer_share_bps,
          amountAtomic: r.amount,
          refundedAtomic: r.refunded,
          evidenceLevel: r.evidence_level ?? 0,
          paidAt: secs(r.paid_at),
          terminalAt,
          confirmedAt:
            terminalAt && ['confirmed', 'satisfied', 'unsatisfied'].includes(r.outcome ?? '') ? terminalAt : null,
          priceAtomic: r.price ?? r.amount,
          disputeOpened: r.dispute_status !== null,
          disputeOpen: r.dispute_status === 'open',
        };
      }),
      (r) => `${String(r.block).padStart(12, '0')}:${String(r.logIndex).padStart(6, '0')}:${r.requestId}`,
    ),
    feedback: feedback.map((f) => ({
      agentId: f.agent_id,
      client: f.client.toLowerCase(),
      clientAgentId: null,
      feedbackIndex: int(f.feedback_index),
      value: int(f.value),
      requestId: (f.request_id as Hex | null) ?? null,
      block: int(f.block_number),
      logIndex: f.log_index,
      time: secs(f.block_time),
      counted: f.counted,
      revoked: f.revoked,
      fileOk: f.file_ok,
      evidenceLevel: f.evidence_level ?? 0,
    })),
    validations: validations.map((v) => ({
      requestHash: v.request_hash as Hex,
      agentId: v.agent_id,
      validator: v.validator.toLowerCase(),
      response: v.response,
      time: secs(v.responded_at),
      block: int(v.block_number),
      logIndex: v.log_index,
    })),
    paymentFailures: order(failures, (f) => f.intent_hash)
      .filter((f) => f.intent.payeeAgentId)
      .map((f, i) => ({
        paymentId: f.intent_hash as Hex,
        payerAgentId: f.intent.payerAgentId && f.intent.payerAgentId !== '0' ? f.intent.payerAgentId : null,
        payer: (f.intent.payer ?? '0x0000000000000000000000000000000000000000').toLowerCase(),
        payeeAgentId: f.intent.payeeAgentId!,
        role: f.code === 'PAYEE_BLACKLISTED' ? ('payee' as const) : ('payer' as const),
        code: f.code,
        amountAtomic: f.amount,
        time: secs(f.updated_at),
        block: inputBlock,
        logIndex: 100_000 + i,
      })),
    transfers: transfers.map((t) => ({
      from: t.from_address.toLowerCase(),
      to: t.to_address.toLowerCase(),
      time: secs(t.block_time),
      block: int(t.block_number),
      logIndex: t.log_index,
      token: t.token,
    })),
    raters: Object.fromEntries(raters.map((r) => [r.agent_id, { score: int(r.score), confidence: int(r.confidence) }])),
    overrides,
  };
}

/** numeric text from Postgres (availability 0..1, not money) → number without Number()/parseFloat */
function parseFloatSafe(s: string): number {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s.trim());
  if (!m) return 0;
  const frac = (m[2] ?? '').slice(0, 6).padEnd(6, '0');
  return parseInt(m[1]!, 10) + parseInt(frac, 10) / 1e6;
}
