/**
 * Live data: which TanStack Query keys a WS event or a topic touches.
 * Pure, so the mapping is unit-tested (test/live.test.ts). Query keys are the ones in src/hooks/data.ts.
 *
 * Money is never updated from the event payload: an event only invalidates, and the screen refetches the REST resource
 * (spec §4 "never optimistic for money").
 */
import type { Query, QueryKey } from '@tanstack/react-query';

export type LiveEvent =
  | { type: 'payment.status'; data: { paymentId: string } & Record<string, unknown> }
  | { type: 'request.status'; data: { requestId: string } & Record<string, unknown> }
  | { type: 'trust.updated'; data: { agentId: string } & Record<string, unknown> }
  | { type: 'feedback.new'; data: { agentId: string } & Record<string, unknown> }
  | { type: 'approval.requested'; data: Record<string, unknown> }
  | {
      type: 'ranking.changed';
      data: { category: string; serviceId?: string; agentId: string; oldRank: number | null; newRank: number | null };
    };

/** A query filter: a key prefix, or a predicate over the key (owner-scoped keys carry the address in position 1). */
export type KeyFilter = { queryKey: QueryKey } | { predicate: (q: Pick<Query, 'queryKey'>) => boolean };

const lower = (s: string) => s.toLowerCase();
const ownerKey = (name: string, id?: string) => ({
  predicate: (q: Pick<Query, 'queryKey'>) =>
    q.queryKey[0] === 'owner' && q.queryKey[2] === name && (id === undefined || q.queryKey[3] === id),
});

export const TOPIC_RE =
  /^(agent:\d{1,78}|trust:\d{1,78}|payment:0x[0-9a-f]{64}|request:0x[0-9a-f]{64}|approvals|ranking|ranking:[a-z0-9][a-z0-9._-]{0,63})$/;

/** Normalised topic, or null when the hub would refuse it (so a bad id never costs a round trip). */
export function topicOf(t: string | null | undefined): string | null {
  if (!t) return null;
  const v = lower(t);
  return TOPIC_RE.test(v) ? v : null;
}

function agentKeys(id: string): KeyFilter[] {
  return [
    { queryKey: ['trust', id] },
    { queryKey: ['trustHistory', id] },
    { queryKey: ['trustFlags', id] },
    { queryKey: ['agent', id] },
    { queryKey: ['inspect', id] },
    { queryKey: ['counterparties', id] },
    // a trust run follows new feedback: the reputation views refetch too (no feedback.new producer yet)
    { queryKey: ['reputation', id] },
    { queryKey: ['feedback', id] },
    ownerKey('trustReport', id),
  ];
}

export function keysForEvent(e: LiveEvent): KeyFilter[] {
  switch (e.type) {
    case 'payment.status': {
      const id = lower(e.data.paymentId);
      return [{ queryKey: ['payment', id] }, { queryKey: ['paymentVerify', id] }, { queryKey: ['payments'] }];
    }
    case 'request.status': {
      const id = lower(e.data.requestId);
      return [{ queryKey: ['request', id] }, { queryKey: ['requestActions', id] }];
    }
    case 'trust.updated':
      return agentKeys(String(e.data.agentId));
    case 'feedback.new':
      return [{ queryKey: ['reputation', String(e.data.agentId)] }, { queryKey: ['feedback', String(e.data.agentId)] }];
    case 'approval.requested':
      return [ownerKey('approvals')];
    case 'ranking.changed':
      return [{ queryKey: ['services'] }];
    default:
      return [];
  }
}

/** After a reconnect nothing is replayed: everything a topic covers is refetched. */
export function keysForTopic(topic: string): KeyFilter[] {
  const [kind, id = ''] = topic.split(':');
  switch (kind) {
    case 'payment':
      return keysForEvent({ type: 'payment.status', data: { paymentId: id } });
    case 'request':
      return keysForEvent({ type: 'request.status', data: { requestId: id } });
    case 'agent':
    case 'trust':
      return agentKeys(id);
    case 'approvals':
      return [ownerKey('approvals')];
    case 'ranking':
      return [{ queryKey: ['services'] }];
    default:
      return [];
  }
}

/** Query keys in data.ts are built with these ids; normalise so `['payment', '0xAB…']` and an event's `0xab…` meet. */
export const normId = (id: string | undefined) => (id && id.startsWith('0x') ? lower(id) : id);

export function isLiveEvent(m: unknown): m is LiveEvent {
  if (!m || typeof m !== 'object') return false;
  const { type, data } = m as { type?: unknown; data?: unknown };
  if (typeof type !== 'string' || !data || typeof data !== 'object') return false;
  const d = data as Record<string, unknown>;
  switch (type) {
    case 'payment.status':
      return typeof d.paymentId === 'string';
    case 'request.status':
      return typeof d.requestId === 'string';
    case 'trust.updated':
    case 'feedback.new':
      return typeof d.agentId === 'string';
    case 'approval.requested':
      return true;
    case 'ranking.changed':
      return typeof d.category === 'string' && typeof d.agentId === 'string';
    default:
      return false;
  }
}
