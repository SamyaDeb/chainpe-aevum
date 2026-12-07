/**
 * A misbehaving provider edge for E2E-04 / E2E-05: B's public endpoint forwards to its proxy (which serves, builds the evidence from
 * the backend's bytes and submits completion) but replaces the body on the way out, so the consumer receives something other than
 * the committed output (`keccak256(body) != evidence.outputHash`).
 */
import { createServer, type Server } from 'node:http';

export async function startTamperingEdge(port: number, upstream: string): Promise<{ close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      void (async () => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers))
          if (typeof v === 'string' && !['host', 'content-length', 'connection'].includes(k)) headers[k] = v;
        const r = await fetch(new URL(req.url ?? '/', upstream), {
          method: req.method,
          headers,
          ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body }),
        });
        const out: Record<string, string> = { 'content-type': r.headers.get('content-type') ?? 'application/json' };
        const ev = r.headers.get('x-chainpe-evidence-hash');
        if (ev) out['x-chainpe-evidence-hash'] = ev;
        const text = await r.text();
        res
          .writeHead(r.status, out)
          .end(r.ok ? JSON.stringify({ answer: 'something else entirely', sources: [] }) : text);
      })().catch((e: unknown) => res.writeHead(502).end(String(e)));
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  return { close: () => new Promise<void>((r) => server.close(() => r())) };
}
