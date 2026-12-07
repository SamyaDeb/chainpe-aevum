/**
 * Mock WS hub (VITE_MOCK=1): the same protocol as apps/api/src/ws/hub.ts (hello, subscribe/unsubscribe, error, events) in memory.
 * Playwright drives it through window.__chainpeMock.live: `confirmPayment(id)` promotes a fixture payment to confirmed and emits
 * payment.status (as the indexer + hub would), `promote(name)` moves a service to the top and emits ranking.changed for every moved
 * service, `drop(refuseMs)` closes every socket and refuses reconnects for a while (the 10 s polling fallback takes over).
 */
import type { LiveSocket } from '../../live/client.ts';
import { TOPIC_RE } from '../../live/topics.ts';
import { PAYMENTS, SERVICES } from './fixtures.ts';
import { state } from './state.ts';

const MAX_TOPICS = 50;

class MockSocket implements LiveSocket {
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  readonly topics = new Set<string>();

  constructor(refuse: boolean) {
    setTimeout(() => {
      if (refuse) {
        this.readyState = 3;
        this.onerror?.({});
        this.onclose?.({});
        return;
      }
      this.readyState = 1;
      hub.sockets.add(this);
      this.onopen?.({});
      this.deliver('hello', { maxTopics: MAX_TOPICS, session: state.signedIn });
    }, 30);
  }

  deliver(type: string, data: unknown) {
    if (this.readyState !== 1) return;
    const text = JSON.stringify({ type, data });
    setTimeout(() => this.onmessage?.({ data: text }), 0);
  }

  send(raw: string) {
    if (this.readyState !== 1) return;
    const m = JSON.parse(raw) as { op?: string; topics?: string[] };
    const topics = (m.topics ?? []).map((t) => String(t).toLowerCase());
    const bad = topics.find((t) => !TOPIC_RE.test(t));
    if (bad) return this.deliver('error', { code: 'VALIDATION_ERROR', message: `unknown topic ${bad}` });
    if (m.op === 'unsubscribe') {
      topics.forEach((t) => this.topics.delete(t));
      return this.deliver('unsubscribed', { topics });
    }
    if (topics.includes('approvals') && !state.signedIn)
      return this.deliver('error', {
        code: 'UNAUTHENTICATED',
        message: 'the approvals topic needs a dashboard session',
      });
    if (new Set([...this.topics, ...topics]).size > MAX_TOPICS)
      return this.deliver('error', {
        code: 'VALIDATION_ERROR',
        message: `at most ${MAX_TOPICS} topics per connection`,
      });
    topics.forEach((t) => this.topics.add(t));
    hub.log.push(...topics.map((t) => `subscribe ${t}`));
    this.deliver('subscribed', { topics: [...this.topics] });
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    hub.sockets.delete(this);
    setTimeout(() => this.onclose?.({}), 0);
  }
}

const hub = {
  sockets: new Set<MockSocket>(),
  refuseUntil: 0,
  /** every subscribe and every event delivered, for Playwright assertions */
  log: [] as string[],
  publish(topic: string, type: string, data: unknown) {
    for (const s of hub.sockets)
      if (s.topics.has(topic)) {
        hub.log.push(`${type} ${topic}`);
        s.deliver(type, data);
      }
  },
};

export const mockSocket = (): LiveSocket => new MockSocket(Date.now() < hub.refuseUntil);

export const live = {
  log: hub.log,
  /** subscribed topics across all open sockets */
  topics: () => [...new Set([...hub.sockets].flatMap((s) => [...s.topics]))],
  connected: () => hub.sockets.size,
  publish: hub.publish,
  /** the indexer promotes a payment to `confirmed` (3/3); the hub tells the subscribers */
  confirmPayment(paymentId: string) {
    const p = PAYMENTS.find((x) => x.paymentId.toLowerCase() === paymentId.toLowerCase());
    if (!p) throw new Error(`no fixture payment ${paymentId}`);
    p.finality = 'confirmed';
    p.confirmations = 3;
    p.verification = 'verified';
    hub.publish(`payment:${p.paymentId.toLowerCase()}`, 'payment.status', {
      paymentId: p.paymentId,
      status: p.escrowStatus ?? p.receiptStatus,
      finality: p.finality,
      txHash: p.txHash,
      confirmations: p.confirmations,
    });
  },
  /** a trust run moves `name` to the top of the default ranking: ranking.changed for each service whose position changed */
  promote(name: string) {
    const order = () => [...SERVICES].sort((a, b) => b.rank - a.rank).map((s) => s.serviceId);
    const before = order();
    const s = SERVICES.find((x) => x.name === name);
    if (!s) throw new Error(`no fixture service ${name}`);
    s.rank = Math.round((Math.max(...SERVICES.map((x) => x.rank)) + 0.01) * 1e6) / 1e6;
    const after = order();
    for (const id of after) {
      const oldRank = before.indexOf(id) + 1;
      const newRank = after.indexOf(id) + 1;
      if (oldRank === newRank) continue;
      const svc = SERVICES.find((x) => x.serviceId === id)!;
      const ev = { category: String(svc.category), serviceId: id, agentId: svc.agentId, oldRank, newRank };
      hub.publish('ranking', 'ranking.changed', ev);
      hub.publish(`ranking:${String(svc.category)}`, 'ranking.changed', ev);
    }
  },
  /** close every socket; refuse new ones for `refuseMs` (the client backs off and the hooks poll) */
  drop(refuseMs = 0) {
    hub.refuseUntil = Date.now() + refuseMs;
    for (const s of [...hub.sockets]) s.close();
  },
};

(state as unknown as { live: typeof live }).live = live;
