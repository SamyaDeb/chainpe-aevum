/**
 * P6 hold: one status table for the judging window; exits 1 on any red. Read-only (HTTP + RPC reads, no key).
 *   npx tsx scripts/watch-health.ts [--api https://aevum.189-72-154-215.sslip.io/v1]
 * Checks: API health (db, rpc, indexer lag, trust lastRun age), Concierge status (both mandates active, not expired), gas of the
 * relayer / scorer / validator, the demo vault balance, the market listing count, and the public pages.
 * WARN (not red, exit 0): the demo vault under 1 tUSD8, or the demo mandate past 80% of its daily or total cap. Top up or wait.
 */
import { createPublicClient, formatEther, http, type Address } from 'viem';

const argv = process.argv.slice(2);
const API =
  argv[argv.indexOf('--api') + 1] && argv.includes('--api')
    ? argv[argv.indexOf('--api') + 1]!
    : 'https://aevum.189-72-154-215.sslip.io/v1';
const SITE = API.replace(/\/v1\/?$/, '');
const RPC = 'https://rpc-test.qday.info';
const GAS: Array<[string, Address, number]> = [
  ['relayer', '0x96505f03844E8Ec0De5a95bed34eeef6c0125378', 0.1],
  ['scorer', '0x6d401d36B750d54A3578a86E2E888E1b426c948e', 0.1],
  ['validator', '0x579114Be4F9A4b75f7CCbC54814A430B9A2Ea53F', 0.05],
];
type Row = { check: string; ok: boolean; warn?: boolean; detail: string };
const rows: Row[] = [];
const add = (check: string, ok: boolean, detail: string, warn = false) => rows.push({ check, ok, warn, detail });
/** share of a cap already spent, from the Concierge's "left" and "cap" strings; null when unknown */
const usedShare = (left: unknown, cap: unknown) => {
  const [l, c] = [Number(left), Number(cap)];
  return Number.isFinite(l) && Number.isFinite(c) && c > 0 ? (c - l) / c : null;
};
const pct = (x: number | null) => (x === null ? '?' : `${Math.round(x * 100)}%`);
const get = async (url: string) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  return { status: r.status, json: (await r.json().catch(() => null)) as Record<string, unknown> | null };
};

try {
  const h = await get(`${API}/health`);
  const j = h.json ?? {};
  const ix = (j.indexer ?? {}) as { lagBlocks?: number };
  const last = (j.trust as { lastRun?: string | null } | undefined)?.lastRun;
  const ageMin = last ? Math.round((Date.now() - Date.parse(last)) / 60_000) : null;
  add('API /health', h.status === 200 && j.ok === true, `HTTP ${h.status}, db ${String(j.db)}`);
  add('indexer lag', (ix.lagBlocks ?? 999) <= 30, `${ix.lagBlocks ?? '?'} blocks`);
  add('trust worker', ageMin !== null && ageMin <= 30, last ? `last run ${ageMin} min ago` : 'never ran');
} catch (e) {
  add('API /health', false, String(e));
}

try {
  const c = await get(`${API}/concierge/status`);
  const d = (c.json?.demoMandate ?? null) as Record<string, string | boolean> | null;
  const a = (c.json?.attackMandate ?? null) as Record<string, string | boolean> | null;
  add('Concierge', c.status === 200, `brain: ${String(c.json?.model ?? '?')}`);
  add(
    'demo mandate',
    d?.active === true,
    d
      ? `left today ${String(d.dailyLeft)}/${String(d.dailyCap)}, expires ${String(d.expiresAt).slice(0, 10)}`
      : 'missing',
  );
  add('attack mandate', a?.active === true, a ? `expires ${String(a.expiresAt).slice(0, 10)}` : 'missing');
  const vaultBal = d ? Number(d.vaultBalance) : NaN;
  add(
    'demo vault (paid asks)',
    !!d && vaultBal >= 0.05,
    d
      ? `${String(d.vaultBalance)} tUSD8${vaultBal < 1 ? ' (under 1: top it up)' : ''} (0 → paid asks refused, attack mode still works)`
      : 'n/a',
    !!d && vaultBal >= 0.05 && vaultBal < 1,
  );
  if (d) {
    const day = usedShare(d.dailyLeft, d.dailyCap);
    const total = usedShare(d.totalLeft, d.totalCap);
    add(
      'demo spend today',
      true,
      `${pct(day)} of ${String(d.dailyCap)} (left ${String(d.dailyLeft)})`,
      day !== null && day > 0.8,
    );
    add(
      'demo spend total',
      true,
      `${pct(total)} of ${String(d.totalCap)} (left ${String(d.totalLeft)})`,
      total !== null && total > 0.8,
    );
  }
} catch (e) {
  add('Concierge', false, String(e));
}

const pub = createPublicClient({ transport: http(RPC) });
for (const [name, addr, min] of GAS) {
  try {
    const b = Number(formatEther(await pub.getBalance({ address: addr })));
    add(`${name} gas`, b >= min, `${b.toFixed(4)} tQDAY (min ${min})`);
  } catch (e) {
    add(`${name} gas`, false, String(e));
  }
}

try {
  const s = await get(`${API}/services?limit=50`);
  const n = ((s.json?.data as unknown[]) ?? []).length;
  add('market listings', n >= 6, `${n} services`);
} catch (e) {
  add('market listings', false, String(e));
}
for (const p of ['/', '/try', '/market']) {
  const r = await fetch(`${SITE}${p}`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
  add(`page ${p}`, r?.status === 200, `HTTP ${r?.status ?? 'no answer'}`);
}

const w = Math.max(...rows.map((r) => r.check.length));
for (const r of rows) console.log(`${!r.ok ? 'RED ' : r.warn ? 'WARN' : 'ok  '} ${r.check.padEnd(w)}  ${r.detail}`);
const red = rows.filter((r) => !r.ok).length;
const warn = rows.filter((r) => r.ok && r.warn).length;
console.log(
  red
    ? `watch-health: ${red} red${warn ? `, ${warn} warning` : ''}`
    : warn
      ? `watch-health: no red, ${warn} warning`
      : 'watch-health: all green',
);
process.exit(red ? 1 : 0);
