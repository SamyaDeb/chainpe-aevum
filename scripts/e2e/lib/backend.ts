/**
 * B's backend for the E2E suite: an ordinary HTTP research API that knows nothing about ChainPe (the provider proxy, `chainpe start`,
 * sits in front of it). POST /research returns a JSON brief whose `sources` are URLs served by this same stub (so the validator's
 * citations-resolve check can fetch them on the local network); GET /sources/:n answers 200.
 */
import { createServer, type Server } from 'node:http';
import { freePort } from '@chainpe-aevum/devkit';

export interface Backend {
  url: string;
  /** requests that reached POST /research (the proxy forwards only paid, confirmed requests) */
  hits: number;
  /** next status code for POST /research (500 → the proxy must not submit completion) */
  status: number;
  close(): Promise<void>;
}

export async function startBackend(): Promise<Backend> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const b: Backend = { url, hits: 0, status: 200, close: async () => {} };
  const server: Server = createServer((req, res) => {
    if ((req.method === 'GET' || req.method === 'HEAD') && /^\/sources\/\d+$/.test(req.url ?? '')) {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('source document');
      return;
    }
    if (req.method === 'POST' && req.url === '/research') {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        b.hits++;
        if (b.status !== 200) return void res.writeHead(b.status).end('backend error');
        let question: string;
        try {
          question = String((JSON.parse(body) as { question?: unknown }).question ?? '');
        } catch {
          question = '';
        }
        const brief = {
          question,
          answer: 'ERC-8004 adoption is growing across agent frameworks; registries are live on several testnets.',
          sources: [1, 2, 3, 4].map((n) => `${url}/sources/${n}`),
        };
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(brief));
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  b.close = () => new Promise<void>((r) => server.close(() => r()));
  return b;
}
