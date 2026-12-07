/**
 * LiveProvider + useLiveTopic. Events invalidate TanStack Query keys (src/live/topics.ts), batched
 * per 50 ms so a burst (e.g. several `ranking.changed`) costs one refetch. A hook that subscribes a topic gets `live = true` while the
 * hub delivers it, and uses that to switch its 10 s polling off; when the socket is down or the topic was refused, polling is back.
 * Mock mode (VITE_MOCK=1) uses the in-memory hub of src/api/mock/live.ts, loaded lazily like the mock API.
 */
import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { env } from '../env.ts';
import { useSession } from '../hooks/useSession.tsx';
import { LiveClient, wsUrl, type LiveSocket, type LiveStatus, type SocketFactory } from './client.ts';
import { keysForEvent, keysForTopic, topicOf, type KeyFilter, type LiveEvent } from './topics.ts';

export const POLL_MS = 10_000;

interface LiveCtx {
  client: LiveClient;
  /** listeners for raw events (e.g. the marketplace highlight) */
  onEvent: (fn: (e: LiveEvent) => void) => () => void;
}
const Ctx = createContext<LiveCtx | null>(null);

export function LiveProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const s = useSession();
  const pending = useRef<KeyFilter[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const eventListeners = useRef(new Set<(e: LiveEvent) => void>());
  const factory = useRef<SocketFactory | null>(null);

  const queue = useCallback(
    (filters: KeyFilter[]) => {
      pending.current.push(...filters);
      if (timer.current) return;
      timer.current = setTimeout(() => {
        timer.current = null;
        const list = pending.current;
        pending.current = [];
        for (const f of list) void qc.invalidateQueries(f);
      }, 50);
    },
    [qc],
  );

  const [client] = useState(
    () =>
      new LiveClient({
        connect: () => {
          if (!factory.current) throw new Error('live transport not loaded');
          return factory.current();
        },
        onEvent: (e) => {
          queue(keysForEvent(e));
          eventListeners.current.forEach((f) => f(e));
        },
        onResync: (topics) => queue(topics.flatMap(keysForTopic)),
      }),
  );

  useEffect(() => {
    let cancelled = false;
    // a literal comparison, so a live build drops the mock hub entirely
    if (import.meta.env.VITE_MOCK === '1') {
      void import('../api/mock/live.ts').then((m) => {
        if (cancelled) return;
        factory.current = m.mockSocket;
        client.start();
      });
    } else {
      const url = wsUrl(env.apiUrl, window.location);
      factory.current = () => new WebSocket(url) as unknown as LiveSocket;
      client.start();
    }
    return () => {
      cancelled = true;
      client.stop();
    };
  }, [client]);

  // the upgrade request carries the session cookie: reconnect when the signed-in user changes (approvals topic)
  const who = s.status === 'signed-in' ? (s.address ?? '') : s.status;
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (who !== 'loading' && factory.current) client.reconnect();
  }, [who, client]);

  const value = useMemo<LiveCtx>(
    () => ({
      client,
      onEvent: (fn) => {
        eventListeners.current.add(fn);
        return () => eventListeners.current.delete(fn);
      },
    }),
    [client],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

const noop = () => () => undefined;

export function useLiveStatus(): LiveStatus {
  const c = useContext(Ctx);
  return useSyncExternalStore(
    c ? (f) => c.client.onChange(f) : noop,
    () => c?.client.status ?? 'closed',
    () => 'closed' as const,
  );
}

/**
 * Subscribe a WS topic while mounted (null/undefined/invalid → nothing). Returns whether its events currently arrive, so the
 * caller can stop polling: `refetchInterval: live ? false : POLL_MS`.
 */
export function useLiveTopics(topics: ReadonlyArray<string | null | undefined>): boolean {
  const c = useContext(Ctx);
  const list = useMemo(
    () => [...new Set(topics.map(topicOf).filter((t): t is string => t !== null))].sort(),
    // keyed by content (the array identity changes every render)
    [topics.join('|')],
  );
  const key = list.join('|');
  useEffect(() => {
    if (!c || list.length === 0) return undefined;
    const offs = list.map((t) => c.client.subscribe(t));
    return () => offs.forEach((off) => off());
    // keyed by content (the array identity changes every render)
  }, [c, key]);
  return useSyncExternalStore(
    c ? (f) => c.client.onChange(f) : noop,
    () => (c ? list.length > 0 && list.every((t) => c.client.isLive(t)) : false),
    () => false,
  );
}

export function useLiveTopic(topic: string | null | undefined): boolean {
  return useLiveTopics([topic]);
}

/** refetchInterval for a query whose topic may be live. */
export const pollUnless = (live: boolean): number | false => (live ? false : POLL_MS);

/** Raw events (after the invalidation has been queued). */
export function useLiveEvents(fn: (e: LiveEvent) => void) {
  const c = useContext(Ctx);
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => (c ? c.onEvent((e) => ref.current(e)) : undefined), [c]);
}
