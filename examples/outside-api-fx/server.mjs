// An outside API sold on ChainPe: a thin local wrapper around Frankfurter (https://frankfurter.dev, free, no key; rates published by the
// European Central Bank). It knows nothing about ChainPe; `chainpe start` (or `chainpe wrap`) puts the payment check in front of it.
//   node examples/outside-api-fx/server.mjs        # GET /rates?base=EUR   or  POST /rates {"input":"EUR"}
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 3101);
const SYMBOLS = 'USD,EUR,GBP,JPY,INR,CHF';

async function rates(base) {
  const q = new URLSearchParams({ base, symbols: SYMBOLS });
  const r = await fetch(`https://api.frankfurter.dev/v1/latest?${q}`, { signal: AbortSignal.timeout(10_000) });
  if (r.status === 404 || r.status === 422) return { status: 400, body: { error: `unknown currency "${base}"` } };
  if (!r.ok) throw new Error(`upstream HTTP ${r.status}`);
  const j = await r.json();
  return {
    status: 200,
    body: { base: j.base, date: j.date, rates: j.rates, source: 'Frankfurter (European Central Bank reference rates)' },
  };
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  let base = url.searchParams.get('base') ?? '';
  if (req.method === 'POST') {
    let raw = '';
    for await (const chunk of req) if ((raw += chunk).length > 4096) break;
    try {
      base = String(JSON.parse(raw || '{}').input ?? base);
    } catch {
      base = raw;
    }
  }
  base = (base.trim() || 'EUR').toUpperCase().slice(0, 3);
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (url.pathname !== '/rates') return send(404, { error: 'GET /rates?base=EUR' });
  if (!/^[A-Z]{3}$/.test(base)) return send(400, { error: 'base must be a 3-letter currency code, e.g. EUR' });
  try {
    const r = await rates(base);
    send(r.status, r.body);
  } catch (e) {
    send(502, { error: String(e.message ?? e) });
  }
}).listen(PORT, '127.0.0.1', () => console.log(`fx api on http://127.0.0.1:${PORT}/rates`));
