// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- local types for ws (no @types/ws dependency); a reference keeps them in every program that imports the hub
/// <reference path="./ws.d.ts" />
/**
 * WebSocket `/v1/ws` (`approval.requested`, live payment/request/trust updates for the dashboard).
 *
 * Client → `{ "op": "subscribe", "topics": ["agent:7", "payment:0x…", "request:0x…", "trust:7", "approvals"] }` (max 50 topics;
 * `approvals` needs a dashboard session cookie and delivers only the signed-in owner's approval requests). Server → `{ type, data }`.
 * Sources (Postgres LISTEN, so several API processes and the indexer/trust worker feed the same hub):
 *   chainpe_approvals → approval.requested (published by POST /payments/intents/{id}/authorize, publishApproval below)
 *   chainpe_events    → payment.status / request.status (event ids from the indexer, resolved to the current rows)
 *   trust_updates     → trust.updated, and ranking.changed (topics `ranking`, `ranking:<category>`) when the trust run moved a service
 *                       in its category's default listing (domain/ranking.ts)
 * Heartbeat ping every 25 s. Missed events are not replayed: on reconnect the client refetches via REST.
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { WebSocketServer, type WebSocket } from 'ws';
import { sessionFromCookieHeader } from '../auth/index.ts';
import type { Ctx } from '../app.ts';
import { rankingChanges, type RankChange, type ScoreOverride } from '../domain/ranking.ts';
import { loadCandidates } from '../routes/discovery.ts';

export const MAX_TOPICS = 50;
export const HEARTBEAT_MS = 25_000;
const TOPIC =
  /^(agent:\d{1,78}|trust:\d{1,78}|payment:0x[0-9a-f]{64}|request:0x[0-9a-f]{64}|approvals|ranking|ranking:[a-z0-9][a-z0-9._-]{0,63})$/;

interface Client {
  ws: WebSocket;
  topics: Set<string>;
  /** lower-case address of the dashboard session (approvals) */
  user: string | null;
  alive: boolean;
}

export interface ApprovalEvent {
  intentId: string;
  owner: string | null;
  sessionKey: string;
  amountAtomic: string;
  payeeAgentId: string;
  reasonText: string | null;
}

/** Publish an approval request to every API process (NOTIFY chainpe_approvals); each hub delivers it to the owner's sockets. */
export async function publishApproval(ctx: Pick<Ctx, 'db'>, e: ApprovalEvent): Promise<void> {
  await ctx.db.execute(sql`SELECT pg_notify('chainpe_approvals', ${JSON.stringify(e)})`);
}

export class Hub {
  readonly clients = new Set<Client>();
  constructor(private readonly ctx: Ctx) {}

  send(c: Client, type: string, data: unknown) {
    if (c.ws.readyState === 1) c.ws.send(JSON.stringify({ type, data }));
  }

  publish(topic: string, type: string, data: unknown) {
    for (const c of this.clients) if (c.topics.has(topic)) this.send(c, type, data);
  }

  add(ws: WebSocket, user: string | null): Client {
    const c: Client = { ws, topics: new Set(), user, alive: true };
    this.clients.add(c);
    ws.on('pong', () => (c.alive = true));
    ws.on('close', () => this.clients.delete(c));
    ws.on('error', () => this.clients.delete(c));
    ws.on('message', (raw) => this.onMessage(c, raw));
    this.send(c, 'hello', { maxTopics: MAX_TOPICS, session: !!user });
    return c;
  }

  private onMessage(c: Client, raw: Buffer) {
    let m: { op?: unknown; topics?: unknown };
    try {
      m = JSON.parse(raw.toString('utf8')) as typeof m;
    } catch {
      return this.send(c, 'error', { code: 'VALIDATION_ERROR', message: 'message is not JSON' });
    }
    if ((m.op !== 'subscribe' && m.op !== 'unsubscribe') || !Array.isArray(m.topics))
      return this.send(c, 'error', {
        code: 'VALIDATION_ERROR',
        message: 'expected { op: "subscribe", topics: [...] }',
      });
    const topics = (m.topics as unknown[]).map((t) => String(t).toLowerCase());
    const bad = topics.find((t) => !TOPIC.test(t));
    if (bad) return this.send(c, 'error', { code: 'VALIDATION_ERROR', message: `unknown topic ${bad}` });
    if (m.op === 'unsubscribe') {
      topics.forEach((t) => c.topics.delete(t));
      return this.send(c, 'unsubscribed', { topics });
    }
    if (topics.includes('approvals') && !c.user)
      return this.send(c, 'error', {
        code: 'UNAUTHENTICATED',
        message: 'the approvals topic needs a dashboard session',
      });
    if (new Set([...c.topics, ...topics]).size > MAX_TOPICS)
      return this.send(c, 'error', {
        code: 'VALIDATION_ERROR',
        message: `at most ${MAX_TOPICS} topics per connection`,
      });
    topics.forEach((t) => c.topics.add(t));
    this.send(c, 'subscribed', { topics: [...c.topics] });
  }

  /** approval.requested: only to sockets of the session's owner subscribed to `approvals`. */
  approval(e: ApprovalEvent) {
    for (const c of this.clients) {
      if (!c.topics.has('approvals') || !c.user || !e.owner || c.user !== e.owner.toLowerCase()) continue;
      this.send(c, 'approval.requested', {
        intentId: e.intentId,
        sessionKey: e.sessionKey,
        amountAtomic: e.amountAtomic,
        payeeAgentId: e.payeeAgentId,
        trust: { reasonText: e.reasonText },
      });
    }
  }

  /** chainpe_events: the indexer's event ids → the entities they touched → the current payment / request rows. */
  async chainEvents(payload: { chainId: number; events: Array<{ tx: string; log: number; finality: string }> }) {
    if (payload.chainId !== this.ctx.cfg.chainId || this.clients.size === 0) return;
    const keys = new Set<string>();
    for (const e of payload.events.slice(0, 200)) {
      const r = (
        await this.ctx.db.execute(
          sql`SELECT entity_keys FROM indexed_events WHERE chain_id = ${this.ctx.cfg.chainId} AND tx_hash = ${e.tx} AND log_index = ${e.log}`,
        )
      ).rows[0] as { entity_keys: string[] } | undefined;
      r?.entity_keys.forEach((k) => keys.add(k));
    }
    for (const k of keys) {
      const [type, id] = k.split(':');
      if (type === 'payment' && this.watched(`payment:${id}`)) {
        const p = (
          await this.ctx.db.execute(sql`
            SELECT p.payment_id, coalesce(p.escrow_status::text, p.receipt_status::text) AS status, p.finality, p.tx_hash, rc.confirmations
            FROM payments p LEFT JOIN payment_receipts rc ON rc.chain_id = p.chain_id AND rc.payment_id = p.payment_id
            WHERE p.chain_id = ${this.ctx.cfg.chainId} AND p.payment_id = ${id}`)
        ).rows[0] as
          | { payment_id: string; status: string; finality: string; tx_hash: string; confirmations: number | null }
          | undefined;
        if (p)
          this.publish(`payment:${id}`, 'payment.status', {
            paymentId: p.payment_id,
            status: p.status,
            finality: p.finality,
            txHash: p.tx_hash,
            confirmations: p.confirmations,
          });
      }
      if (type === 'request' && this.watched(`request:${id}`)) {
        const r = (
          await this.ctx.db.execute(sql`
            SELECT request_id, status, completion_deadline, review_deadline, dispute_deadline FROM service_requests
            WHERE chain_id = ${this.ctx.cfg.chainId} AND request_id = ${id}
            -- several payers may share a requestId; the row this API quoted first
            ORDER BY EXISTS (SELECT 1 FROM payment_intents i WHERE i.chain_id = service_requests.chain_id
              AND i.request_id = service_requests.request_id AND lower(i.intent->>'payer') = lower(service_requests.payer::text)
              AND (i.intent->>'payerAgentId')::numeric = service_requests.payer_agent_id) DESC, created_at LIMIT 1`)
        ).rows[0] as Record<string, string | null> | undefined;
        if (r) {
          const deadline =
            r.status === 'funded'
              ? r.completion_deadline
              : r.status === 'submitted'
                ? r.review_deadline
                : r.dispute_deadline;
          this.publish(`request:${id}`, 'request.status', {
            requestId: r.request_id,
            status: r.status,
            ...(deadline ? { deadline: new Date(deadline).toISOString() } : {}),
          });
        }
      }
    }
  }

  /** trust_updates (services/trust-scoring): the new score of each agent somebody watches. */
  async trustUpdates(payload: { chainId: number; agentIds: string[] }) {
    if (payload.chainId !== this.ctx.cfg.chainId) return;
    for (const id of payload.agentIds) {
      if (!this.watched(`trust:${id}`) && !this.watched(`agent:${id}`)) continue;
      const rows = (
        await this.ctx.db.execute(sql`
          SELECT score, confidence, risk_flags_mask FROM trust_score_history
          WHERE chain_id = ${this.ctx.cfg.chainId} AND agent_id = ${id} ORDER BY id DESC LIMIT 2`)
      ).rows as Array<{ score: number; confidence: number; risk_flags_mask: number }>;
      const [now, prev] = rows;
      if (!now) continue;
      const data = {
        agentId: id,
        score: now.score,
        confidence: now.confidence,
        flags: now.risk_flags_mask,
        delta: prev ? now.score - prev.score : null,
      };
      this.publish(`trust:${id}`, 'trust.updated', data);
      this.publish(`agent:${id}`, 'trust.updated', data);
    }
  }

  /**
   * ranking.changed: after a trust run, re-rank every category that lists a service of an updated agent and compare with the
   * ranking those agents had before the run (their previous trust_score_history row). Emits one event per service whose position in
   * the category's default listing changed; nothing when the order is the same. Stateless, so every API process computes the same
   * events from the database alone (no snapshot to lose on restart).
   */
  async rankingUpdates(payload: { chainId: number; agentIds: string[] }): Promise<RankChange[]> {
    if (payload.chainId !== this.ctx.cfg.chainId) return [];
    if (![...this.clients].some((c) => [...c.topics].some((t) => t === 'ranking' || t.startsWith('ranking:'))))
      return [];
    const ids = payload.agentIds.filter((a) => /^\d{1,78}$/.test(a)).slice(0, 500);
    if (ids.length === 0) return [];
    const idList = sql.join(
      ids.map((a) => sql`${a}::numeric`),
      sql`, `,
    );
    const cats = (
      await this.ctx.db.execute(sql`
        SELECT DISTINCT category_hash, category_slug FROM agent_services
        WHERE chain_id = ${this.ctx.cfg.chainId} AND active AND metadata_valid AND agent_id IN (${idList})`)
    ).rows as Array<{ category_hash: string; category_slug: string | null }>;
    if (cats.length === 0) return [];
    const prev = (
      await this.ctx.db.execute(sql`
        SELECT agent_id::text, score, confidence FROM (
          SELECT h.agent_id, h.score, h.confidence,
            row_number() OVER (PARTITION BY h.agent_id ORDER BY h.id DESC) AS rn
          FROM trust_score_history h
          WHERE h.chain_id = ${this.ctx.cfg.chainId} AND h.agent_id IN (${idList})
            AND h.model_version = (SELECT max(model_version) FROM trust_scores t WHERE t.chain_id = h.chain_id AND t.agent_id = h.agent_id)
        ) x WHERE rn = 2`)
    ).rows as Array<{ agent_id: string; score: number; confidence: number }>;
    const previous = new Map<string, ScoreOverride>(ids.map((a) => [a, { score: null, confidence: null }]));
    for (const p of prev) previous.set(p.agent_id, { score: p.score, confidence: p.confidence });
    const all: RankChange[] = [];
    for (const c of cats) {
      const candidates = await loadCandidates(this.ctx, [
        sql`s.chain_id = ${this.ctx.cfg.chainId}`,
        sql`s.active`,
        sql`s.metadata_valid`,
        sql`s.category_hash = ${c.category_hash}`,
      ]);
      const category = c.category_slug ?? c.category_hash;
      const changes = rankingChanges(
        category,
        candidates.map((x) => ({ ...x, agentId: x.row.agent_id })),
        previous,
      );
      for (const ch of changes) {
        this.publish('ranking', 'ranking.changed', ch);
        this.publish(`ranking:${category.toLowerCase()}`, 'ranking.changed', ch);
      }
      all.push(...changes);
    }
    return all;
  }

  private watched(topic: string) {
    for (const c of this.clients) if (c.topics.has(topic)) return true;
    return false;
  }

  heartbeat() {
    for (const c of this.clients) {
      if (!c.alive) {
        c.ws.terminate();
        this.clients.delete(c);
        continue;
      }
      c.alive = false;
      c.ws.ping();
    }
  }
}

export interface WsHandle {
  hub: Hub;
  close(): Promise<void>;
}

/**
 * Attach `/v1/ws` to an HTTP server: upgrade handling (session cookie → user), LISTEN on the three channels with a dedicated pool
 * connection, heartbeat. Returns a handle whose close() releases the listener and the sockets.
 */
export async function attachWebSocket(server: Server, ctx: Ctx): Promise<WsHandle> {
  const hub = new Hub(ctx);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!req.url || new URL(req.url, 'http://x').pathname !== '/v1/ws') {
      socket.destroy();
      return;
    }
    void sessionFromCookieHeader(ctx.auth, req.headers.cookie).then((p) =>
      wss.handleUpgrade(req, socket, head, (ws) => hub.add(ws, p ? p.address.toLowerCase() : null)),
    );
  };
  server.on('upgrade', onUpgrade);
  const listener: pg.PoolClient = await ctx.db.$client.connect();
  listener.on('notification', (n: pg.Notification) => {
    try {
      const payload = JSON.parse(n.payload ?? '{}') as Record<string, unknown>;
      if (n.channel === 'chainpe_approvals') hub.approval(payload as unknown as ApprovalEvent);
      else if (n.channel === 'chainpe_events') void hub.chainEvents(payload as never).catch(() => {});
      else if (n.channel === 'trust_updates') {
        void hub.trustUpdates(payload as never).catch(() => {});
        void hub
          .rankingUpdates(payload as never)
          .catch((e: unknown) => ctx.log.warn({ err: String(e) }, 'ranking.changed failed'));
      }
    } catch {
      // malformed payload: ignored
    }
  });
  await listener.query('LISTEN chainpe_approvals');
  await listener.query('LISTEN chainpe_events');
  await listener.query('LISTEN trust_updates');
  const beat = setInterval(() => hub.heartbeat(), HEARTBEAT_MS);
  beat.unref();
  return {
    hub,
    async close() {
      clearInterval(beat);
      server.off('upgrade', onUpgrade);
      for (const c of hub.clients) c.ws.terminate();
      await listener.query('UNLISTEN *').catch(() => {});
      listener.release();
      await new Promise<void>((r) => wss.close(() => r()));
    },
  };
}
