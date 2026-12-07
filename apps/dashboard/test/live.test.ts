/** the WS client (backoff, re-subscribe, refused topics, resync) and the event → query-key mapping. */
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { BACKOFF_MAX_MS, LiveClient, MAX_TOPICS, backoffMs, wsUrl, type LiveSocket } from '../src/live/client.ts';
import { isLiveEvent, keysForEvent, keysForTopic, topicOf, type KeyFilter } from '../src/live/topics.ts';

class FakeSocket implements LiveSocket {
  readyState = 0;
  sent: Array<{ op: string; topics: string[] }> = [];
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  send(d: string) {
    this.sent.push(JSON.parse(d) as { op: string; topics: string[] });
  }
  close() {
    this.readyState = 3;
    this.onclose?.({});
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({});
  }
  emit(m: unknown) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
}

function harness() {
  const sockets: FakeSocket[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const events: unknown[] = [];
  const resyncs: string[][] = [];
  const c = new LiveClient({
    connect: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    onEvent: (e) => events.push(e),
    onResync: (t) => resyncs.push(t),
    random: () => 0.5,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: () => undefined,
  });
  return { c, sockets, timers, events, resyncs };
}

describe('LiveClient', () => {
  it('subscribes each topic in its own op once open, ref-counts, unsubscribes the last one', () => {
    const { c, sockets } = harness();
    const off1 = c.subscribe('payment:0xab');
    const off2 = c.subscribe('payment:0xab');
    c.subscribe('ranking');
    c.start();
    expect(c.status).toBe('connecting');
    sockets[0]!.open();
    expect(c.status).toBe('open');
    expect(sockets[0]!.sent).toEqual([
      { op: 'subscribe', topics: ['payment:0xab'] },
      { op: 'subscribe', topics: ['ranking'] },
    ]);
    expect(c.isLive('ranking')).toBe(true);
    off1();
    expect(sockets[0]!.sent).toHaveLength(2);
    off2();
    off2(); // idempotent
    expect(sockets[0]!.sent.at(-1)).toEqual({ op: 'unsubscribe', topics: ['payment:0xab'] });
    expect(c.isLive('payment:0xab')).toBe(false);
  });

  it('delivers valid events only', () => {
    const { c, sockets, events } = harness();
    c.start();
    sockets[0]!.open();
    sockets[0]!.emit({ type: 'hello', data: { maxTopics: 50 } });
    sockets[0]!.emit({ type: 'payment.status', data: { paymentId: '0x01', finality: 'confirmed' } });
    sockets[0]!.emit({ type: 'payment.status', data: {} });
    sockets[0]!.onmessage?.({ data: 'not json' });
    expect(events).toEqual([{ type: 'payment.status', data: { paymentId: '0x01', finality: 'confirmed' } }]);
  });

  it('reconnects with exponential backoff, re-subscribes and asks for a resync (missed events are not replayed)', () => {
    const { c, sockets, timers, resyncs } = harness();
    c.subscribe('payment:0x01');
    c.start();
    sockets[0]!.open();
    expect(resyncs).toEqual([]); // the first open is not a resync
    sockets[0]!.drop();
    expect(c.status).toBe('closed');
    expect(c.isLive('payment:0x01')).toBe(false); // the hooks poll again
    expect(timers.at(-1)!.ms).toBe(1000);
    timers.at(-1)!.fn();
    sockets[1]!.drop(); // refused again
    expect(timers.at(-1)!.ms).toBe(2000);
    timers.at(-1)!.fn();
    sockets[2]!.drop();
    expect(timers.at(-1)!.ms).toBe(4000);
    timers.at(-1)!.fn();
    sockets[3]!.open();
    expect(sockets[3]!.sent).toEqual([{ op: 'subscribe', topics: ['payment:0x01'] }]);
    expect(resyncs).toEqual([['payment:0x01']]);
    sockets[3]!.drop();
    expect(timers.at(-1)!.ms).toBe(1000); // reset after a successful open
  });

  it('backoff is capped at 30 s with ±20 % jitter', () => {
    expect(backoffMs(0, () => 0)).toBe(800);
    expect(backoffMs(0, () => 1)).toBe(1200);
    expect(backoffMs(20, () => 0.5)).toBe(BACKOFF_MAX_MS);
    expect(backoffMs(20, () => 1)).toBe(BACKOFF_MAX_MS * 1.2);
  });

  it('a refused topic (approvals without a session) is not live and not re-sent; others stay live', () => {
    const { c, sockets } = harness();
    c.subscribe('approvals');
    c.subscribe('ranking');
    c.start();
    sockets[0]!.open();
    sockets[0]!.emit({
      type: 'error',
      data: { code: 'UNAUTHENTICATED', message: 'the approvals topic needs a dashboard session' },
    });
    expect(c.isLive('approvals')).toBe(false);
    expect(c.isLive('ranking')).toBe(true);
    c.subscribe('trust:7');
    expect(sockets[0]!.sent.filter((m) => m.topics[0] === 'approvals')).toHaveLength(1);
    // reconnect (e.g. after sign-in): refusals are forgotten and retried
    c.reconnect();
    sockets[1]!.open();
    expect(sockets[1]!.sent.map((m) => m.topics[0])).toContain('approvals');
  });

  it(`never subscribes more than ${MAX_TOPICS} topics on one connection`, () => {
    const { c, sockets } = harness();
    for (let i = 0; i < 60; i++) c.subscribe(`agent:${i}`);
    c.start();
    sockets[0]!.open();
    expect(sockets[0]!.sent).toHaveLength(MAX_TOPICS);
    expect(c.isLive('agent:59')).toBe(false); // that one keeps polling
  });

  it('wsUrl from the API base', () => {
    expect(wsUrl('/v1', { protocol: 'https:', host: 'dash.example' })).toBe('wss://dash.example/v1/ws');
    expect(wsUrl('/v1', { protocol: 'http:', host: '127.0.0.1:4173' })).toBe('ws://127.0.0.1:4173/v1/ws');
    expect(wsUrl('https://api.example/v1/', { protocol: 'http:', host: 'x' })).toBe('wss://api.example/v1/ws');
  });
});

describe('event → query keys', () => {
  const qc = new QueryClient();
  const keys = [
    ['payment', '0xab'],
    ['paymentVerify', '0xab'],
    ['payments', 'list', { limit: '25' }],
    ['request', '0xcd'],
    ['trust', '7'],
    ['trustHistory', '7', 30],
    ['owner', '0xOwner', 'trustReport', '7'],
    ['owner', '0xOwner', 'approvals'],
    ['owner', '0xOwner', 'sessions'],
    ['reputation', '7'],
    ['services', { sort: 'rank' }],
    ['trust', '8'],
  ];
  for (const k of keys) qc.setQueryData(k, 1);
  const hit = (filters: KeyFilter[]) => {
    const cache = qc.getQueryCache();
    const matched = new Set(
      filters.flatMap((f) => cache.findAll('queryKey' in f ? { queryKey: f.queryKey } : { predicate: f.predicate })),
    );
    return cache
      .findAll()
      .filter((q) => matched.has(q))
      .map((q) => q.queryKey);
  };

  it('payment.status refetches the payment, its verify result and the lists (never patches money)', () => {
    expect(hit(keysForEvent({ type: 'payment.status', data: { paymentId: '0xAB' } }))).toEqual([
      ['payment', '0xab'],
      ['paymentVerify', '0xab'],
      ['payments', 'list', { limit: '25' }],
    ]);
  });
  it('trust.updated → that agent only; approval.requested → the owner approvals; ranking.changed → services', () => {
    expect(hit(keysForEvent({ type: 'trust.updated', data: { agentId: '7' } }))).toEqual([
      ['trust', '7'],
      ['trustHistory', '7', 30],
      ['owner', '0xOwner', 'trustReport', '7'],
      ['reputation', '7'],
    ]);
    expect(hit(keysForEvent({ type: 'approval.requested', data: {} }))).toEqual([['owner', '0xOwner', 'approvals']]);
    expect(
      hit(keysForEvent({ type: 'ranking.changed', data: { category: 'x', agentId: '7', oldRank: 2, newRank: 1 } })),
    ).toEqual([['services', { sort: 'rank' }]]);
  });
  it('topics: validation and resync keys', () => {
    expect(topicOf('payment:0x' + 'AB'.repeat(32))).toBe('payment:0x' + 'ab'.repeat(32));
    expect(topicOf('payment:0x12')).toBeNull();
    expect(topicOf('ranking:research')).toBe('ranking:research');
    expect(topicOf(undefined)).toBeNull();
    expect(hit(keysForTopic('request:0xcd'))).toEqual([['request', '0xcd']]);
    expect(isLiveEvent({ type: 'ranking.changed', data: { category: 'r', agentId: '1' } })).toBe(true);
    expect(isLiveEvent({ type: 'nope', data: {} })).toBe(false);
  });
});
