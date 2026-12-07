/**
 * WS hub client (`/v1/ws`). One connection per tab, ref-counted topics, one subscribe op per topic (the
 * hub refuses a whole batch when one topic is refused, e.g. `approvals` without a session), at most MAX_TOPICS topics.
 * Reconnect with exponential backoff (1 s · 2^n, capped at 30 s, ±20 % jitter); after a reconnect every topic is re-subscribed and
 * the provider refetches what those topics cover (missed events are not replayed). While the socket is down, `connected` is false
 * and the data hooks fall back to 10 s polling.
 */
import { isLiveEvent, type LiveEvent } from './topics.ts';

export const MAX_TOPICS = 50;
export const BACKOFF_MIN_MS = 1_000;
export const BACKOFF_MAX_MS = 30_000;

/** The subset of WebSocket the client uses (the browser socket, or the mock one in src/api/mock/live.ts). */
export interface LiveSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
}
export type SocketFactory = () => LiveSocket;

export type LiveStatus = 'connecting' | 'open' | 'closed';

export interface LiveClientOptions {
  connect: SocketFactory;
  onEvent: (e: LiveEvent) => void;
  /** called after a reconnect (not the first open) with the topics that were re-subscribed */
  onResync?: (topics: string[]) => void;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.min(attempt, 10));
  return Math.round(base * (0.8 + 0.4 * random()));
}

export class LiveClient {
  private socket: LiveSocket | null = null;
  private readonly counts = new Map<string, number>();
  private readonly sent = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private attempt = 0;
  private everOpen = false;
  private timer: unknown = null;
  private stopped = true;
  status: LiveStatus = 'closed';
  /** topics the hub refused (code), not retried until the next connection */
  readonly refused = new Map<string, string>();

  constructor(private readonly o: LiveClientOptions) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) (this.o.clearTimer ?? clearTimeout)(this.timer as never);
    this.timer = null;
    const s = this.socket;
    this.socket = null;
    if (s) {
      s.onclose = null;
      s.close();
    }
    this.setStatus('closed');
  }

  /** Drop the connection and open a new one now (e.g. after sign-in, so the upgrade carries the session cookie). */
  reconnect(): void {
    this.stop();
    this.attempt = 0;
    this.start();
  }

  subscribe(topic: string): () => void {
    this.counts.set(topic, (this.counts.get(topic) ?? 0) + 1);
    this.flush();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (this.counts.get(topic) ?? 1) - 1;
      if (n > 0) this.counts.set(topic, n);
      else {
        this.counts.delete(topic);
        if (this.sent.delete(topic) && this.isOpen()) this.send({ op: 'unsubscribe', topics: [topic] });
      }
    };
  }

  topics(): string[] {
    return [...this.counts.keys()];
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** true when events for `topic` reach this tab: the socket is open and the hub did not refuse the topic */
  isLive(topic: string): boolean {
    return this.status === 'open' && this.sent.has(topic) && !this.refused.has(topic);
  }

  private isOpen() {
    return this.socket !== null && this.socket.readyState === 1 && this.status === 'open';
  }

  private setStatus(s: LiveStatus) {
    if (this.status === s) return;
    this.status = s;
    this.listeners.forEach((f) => f());
  }

  private send(m: unknown) {
    try {
      this.socket?.send(JSON.stringify(m));
    } catch {
      // the close handler reconnects
    }
  }

  /** Subscribe the wanted topics that are not on the socket yet (oldest first, MAX_TOPICS at most). */
  private flush() {
    if (!this.isOpen()) return;
    let changed = false;
    for (const t of this.counts.keys()) {
      if (this.sent.size >= MAX_TOPICS) break;
      if (this.sent.has(t) || this.refused.has(t)) continue;
      this.sent.add(t);
      changed = true;
      this.send({ op: 'subscribe', topics: [t] });
    }
    if (changed) this.listeners.forEach((f) => f());
  }

  private open() {
    if (this.stopped) return;
    this.setStatus('connecting');
    let s: LiveSocket;
    try {
      s = this.o.connect();
    } catch {
      this.retry();
      return;
    }
    this.socket = s;
    s.onopen = () => {
      if (this.socket !== s) return;
      const resync = this.everOpen;
      this.everOpen = true;
      this.attempt = 0;
      this.sent.clear();
      this.refused.clear();
      this.setStatus('open');
      this.flush();
      if (resync) this.o.onResync?.(this.topics());
    };
    s.onmessage = (ev) => {
      if (this.socket !== s) return;
      let m: unknown;
      try {
        m = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      const msg = m as { type?: string; data?: { code?: string; message?: string } };
      if (msg.type === 'error') {
        // "unknown topic X" / approvals without a session: remember it so it is not re-sent on every flush
        const t = /unknown topic (\S+)/.exec(msg.data?.message ?? '')?.[1];
        const code = msg.data?.code ?? 'ERROR';
        if (t) this.refused.set(t, code);
        else if (code === 'UNAUTHENTICATED' && this.sent.has('approvals')) this.refused.set('approvals', code);
        for (const r of this.refused.keys()) this.sent.delete(r);
        this.listeners.forEach((f) => f());
        return;
      }
      if (isLiveEvent(m)) this.o.onEvent(m);
    };
    s.onerror = () => {
      // a close event follows
    };
    s.onclose = () => {
      if (this.socket !== s) return;
      this.socket = null;
      this.sent.clear();
      this.setStatus('closed');
      this.retry();
    };
  }

  private retry() {
    if (this.stopped) return;
    const ms = backoffMs(this.attempt++, this.o.random);
    this.timer = (this.o.setTimer ?? setTimeout)(() => {
      this.timer = null;
      this.open();
    }, ms);
  }
}

/** ws(s)://host/v1/ws from the API base (`/v1` = same origin, or an absolute http(s) URL). */
export function wsUrl(apiUrl: string, loc: { protocol: string; host: string }): string {
  if (/^https?:\/\//.test(apiUrl)) return `${apiUrl.replace(/^http/, 'ws').replace(/\/$/, '')}/ws`;
  const path = apiUrl.startsWith('/') ? apiUrl : `/${apiUrl}`;
  return `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}${path.replace(/\/$/, '')}/ws`;
}
