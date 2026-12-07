/**
 * Runs the research agent (src/agent.ts) and puts `chainpe start` in front of it, through the CLI's public `run()` entry:
 *
 *   chainpe start --target <agent> --service <serviceId> --port <CHAINPE_PROXY_PORT>
 *
 * The proxy answers unpaid calls with 402 + the quote, forwards a request only once its escrow is FUNDED and the payment is confirmed
 * (3 blocks on Aevum), then uploads the evidence and sends submitCompletion with the provider key.
 *
 *   npm start -w @chainpe-aevum/example-monetized-ai-agent
 *
 * RESEARCH_AGENT_URL: proxy an agent that is already running (e.g. `npm run agent` in another terminal) instead of starting one here.
 * CHAINPE_SERVICE_ID: the service to sell (default: the one `npm run setup` saved).
 */
import { run } from '@chainpe-aevum/cli';
import { startResearchAgent, type ResearchAgent } from './agent.ts';
import { apiUrl, log, loadKey, mintApiKey, network, stateFile } from './chainpe.ts';

const cfg = network();
const keyName = process.env.CHAINPE_KEY ?? 'provider';
const account = loadKey(keyName, 'CHAINPE_PRIVATE_KEY');
const serviceId = process.env.CHAINPE_SERVICE_ID ?? stateFile('monetized-ai-agent').read(cfg).serviceId;
if (!serviceId)
  throw new Error('no service yet: run `npm run setup -w @chainpe-aevum/example-monetized-ai-agent` first');
const proxyPort = process.env.CHAINPE_PROXY_PORT ?? '4402';

let agent: ResearchAgent | undefined;
const target =
  process.env.RESEARCH_AGENT_URL ??
  (agent = await startResearchAgent({ port: parseInt(process.env.RESEARCH_AGENT_PORT ?? '8080', 10) })).url;
log(`[research-agent] ${agent ? 'started' : 'using'} ${target}`);

let proxy: { url: string; close(): Promise<void> } | undefined;
const code = await run(['start', '--target', target, '--service', serviceId, '--port', proxyPort], {
  // the CLI reads the same network / keystore env; the API key is handed to it here, never exported or printed
  env: {
    ...process.env,
    CHAINPE_KEY: keyName,
    CHAINPE_API_KEY: await mintApiKey(apiUrl(), account, 'example-provider-proxy'),
  },
  onProxy: (p) => (proxy = p),
});
if (code !== 0 || !proxy) {
  await agent?.close();
  process.exit(code || 1);
}
log(`ready: POST ${proxy.url}/research is paid (service ${serviceId}); Ctrl-C to stop`);

const stop = () => {
  void Promise.all([proxy?.close(), agent?.close()]).then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
