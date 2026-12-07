/** Display helpers (no money here: amounts go through lib/amount.ts). */
export function shortHash(v: string, head = 6, tail = 4): string {
  if (!v.startsWith('0x') || v.length <= head + tail + 1) return v;
  return `${v.slice(0, head)}…${v.slice(-tail)}`;
}

export function groupInt(n: number | bigint): string {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function timeAgo(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '—';
  const s = Math.round((now - t) / 1000);
  if (s < 0) return `in ${duration(-s)}`;
  if (s < 10) return 'just now';
  return `${duration(s)} ago`;
}

export function duration(totalS: number): string {
  const s = Math.max(0, Math.floor(totalS));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  const two = (a: number, ua: string, b: number, ub: string) => (b ? `${a} ${ua} ${b} ${ub}` : `${a} ${ua}`);
  if (s < 86400) return two(Math.floor(s / 3600), 'h', Math.floor((s % 3600) / 60), 'min');
  return two(Math.floor(s / 86400), 'd', Math.floor((s % 86400) / 3600), 'h');
}

export function dateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 19)} UTC`;
}

/** Unix seconds (decimal string or bigint) → ISO, for deadlines and expiries. */
export function unixToIso(v: string | bigint | undefined | null): string | null {
  if (v === undefined || v === null) return null;
  const s = typeof v === 'bigint' ? v : /^\d+$/.test(v) ? BigInt(v) : null;
  if (s === null || s > 8_640_000_000_000n) return null;
  return new Date(parseInt((s * 1000n).toString(), 10)).toISOString();
}
