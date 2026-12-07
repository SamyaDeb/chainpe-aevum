/**
 * Local stack for the dashboard's live Playwright test (AC), started by playwright.stack.config.ts:
 *   - packages/sdk/test/stack.ts: dev chain (anvil, shanghai, the real contracts) + Postgres + indexer + relayer loops + the API with
 *     its WS hub, with Aevum-like finality (3 confirmations);
 *   - the LIVE dashboard build (no mock code; VITE_ALLOW_LOCAL_CHAIN=1) served by `vite preview` with /v1 (HTTP + WS) proxied to the API;
 *   - a test-only control port: POST /pay holds the miner and makes one direct payment (it stays `included`), POST /mine resumes it.
 * Every key is generated at runtime and stays in memory. Nothing here touches Aevum testnet.
 */
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, preview } from 'vite';
import { newActor, payDirect, publishService, registerAgent, type Actor } from '@chainpe-aevum/devkit';
import { startStack } from '../../../packages/sdk/test/stack.ts';

export const DASHBOARD_PORT = 4175;
export const CONTROL_PORT = 4176;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const stack = await startStack({ confirmations: 3 });
const apiOrigin = new URL(stack.apiUrl).origin;

// one provider with a service, one paying agent with tUSD8; the relayer actor submits the signed intents
const relayer = await newActor(stack.dc);
const provider: Actor = await newActor(stack.dc);
const providerAgent = await registerAgent(stack.dc, provider);
const serviceId = await publishService(stack.dc, provider, providerAgent, {
  name: 'live-test',
  price: 50_000n,
  category: 'research',
  modes: 1,
});
const payer: Actor = await newActor(stack.dc, 5_000_000n);
const payerAgent = await registerAgent(stack.dc, payer);

process.env.VITE_ALLOW_LOCAL_CHAIN = '1';
process.env.CHAINPE_API_PROXY = apiOrigin; // vite.config.ts server.proxy → preview.proxy (/v1, ws: true)
await build({ root, configFile: resolve(root, 'vite.config.ts'), logLevel: 'warn', build: { outDir: 'dist-stack' } });
const server = await preview({
  root,
  configFile: resolve(root, 'vite.config.ts'),
  build: { outDir: 'dist-stack' },
  preview: { host: '127.0.0.1', port: DASHBOARD_PORT, strictPort: true },
});

const control = createServer((req, res) => {
  const reply = (code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  void (async () => {
    try {
      if (req.method === 'POST' && req.url === '/pay') {
        stack.mining.pause();
        await new Promise((r) => setTimeout(r, 600)); // let an in-flight empty block land first
        const d = await payDirect(stack.dc, relayer, payer, {
          serviceId,
          payeeAgentId: providerAgent,
          payerAgentId: payerAgent,
          payTo: provider.address,
          amount: 50_000n,
        });
        return reply(200, { paymentId: d.paymentId });
      }
      if (req.method === 'POST' && req.url === '/mine') {
        stack.mining.resume();
        return reply(200, { mining: true });
      }
      return reply(404, { error: 'not found' });
    } catch (e) {
      return reply(500, { error: String(e) });
    }
  })();
});
control.listen(CONTROL_PORT, '127.0.0.1');

const shutdown = async () => {
  control.close();
  await new Promise<void>((r) => server.httpServer.close(() => r()));
  await stack.stop();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
console.log(`dashboard (live build) http://127.0.0.1:${DASHBOARD_PORT} → API ${stack.apiUrl}`);
