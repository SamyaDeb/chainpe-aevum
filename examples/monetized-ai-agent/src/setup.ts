/**
 * One-time provider setup (SDK): register the agent (ERC-8004, card naming the agent) and publish the `research` service
 * (0.5 tUSD8, escrow, completion 10 m, review 2 m) whose endpoint is the `chainpe start` proxy. Idempotent: ids already in the state
 * file ($CHAINPE_HOME/examples/monetized-ai-agent.json) are reused while they are valid on this deployment.
 *
 *   npm run setup -w @chainpe-aevum/example-monetized-ai-agent
 *
 * Env: CHAINPE_NETWORK, CHAINPE_API_URL (+ the local stack's LOCAL_RPC_URL, CHAINPE_DEPLOYMENT_FILE, CHAINPE_CONFIRMATIONS);
 * the provider key: keystore CHAINPE_KEY (default "provider") + CHAINPE_KEY_PASSPHRASE, or CHAINPE_PRIVATE_KEY (CI only);
 * CHAINPE_PROXY_PORT (default 4402) or PROVIDER_ENDPOINT (the public URL of POST /research behind the proxy).
 */
import { formatEther } from 'viem';
import { ChainPe } from '@chainpe-aevum/sdk';
import { fromAtomic, toAtomic, type Hex32 } from '@chainpe-aevum/shared';
import { apiUrl, log, loadKey, mintApiKey, network, ownsAgent, registerAgent, stateFile, waitFor } from './chainpe.ts';

const PRICE = toAtomic('0.5');
const COMPLETION_S = 600;
const REVIEW_S = 120;

const cfg = network();
const keyName = process.env.CHAINPE_KEY ?? 'provider';
const account = loadKey(keyName, 'CHAINPE_PRIVATE_KEY');
const base = apiUrl();
const endpoint =
  process.env.PROVIDER_ENDPOINT ?? `http://127.0.0.1:${process.env.CHAINPE_PROXY_PORT ?? '4402'}/research`;

log(`network ${cfg.displayName} (chain ${cfg.chainId}) · provider ${account.address}`);
const cp = await new ChainPe({
  network: cfg,
  account,
  apiUrl: base,
  apiKey: await mintApiKey(base, account, 'example-provider'),
}).init();

const gas = await cp.publicClient.getBalance({ address: account.address });
if (gas === 0n)
  throw new Error(
    `${account.address} has no ${cfg.nativeCurrency.symbol} for gas: fund it first (local: POST $CHAINPE_LOCAL_FAUCET_URL; testnet: ${cfg.faucetUrl || 'the faucet'})`,
  );
log(`gas balance ${formatEther(gas)} ${cfg.nativeCurrency.symbol}`);

const state = stateFile('monetized-ai-agent');
const prev = state.read(cfg);

// 1. the agent identity
let agentId: bigint;
if (prev.agentId && (await ownsAgent(cp, BigInt(prev.agentId), account.address))) {
  agentId = BigInt(prev.agentId);
  log(`✓ agent #${agentId} already registered`);
} else {
  agentId = await registerAgent(cp, {
    name: 'Atlas Research (example)',
    description: 'Cited research briefs: POST /research {"question"} returns an answer with sources',
    capabilities: ['research.summarize'],
    endpoint,
  });
  log(`✓ registered agent #${agentId} (registration file names the agent)`);
}

// 2. the paid service, sold through the proxy
let serviceId: Hex32 | undefined;
if (prev.serviceId && prev.agentId === agentId.toString()) {
  const s = await cp.services.getOnChain(prev.serviceId as Hex32).catch(() => null);
  if (s && s.active && s.agentId === agentId && s.price === PRICE && s.endpoint === endpoint) {
    serviceId = prev.serviceId as Hex32;
    log(`✓ service "research" already published: ${serviceId}`);
  }
}
if (!serviceId) {
  const r = await cp.services.publish(
    {
      name: 'research',
      price: PRICE,
      category: 'research',
      modes: ['escrow'],
      endpoint,
      completionWindowS: COMPLETION_S,
      reviewWindowS: REVIEW_S,
      // the same document `chainpe service publish` writes (chainpe.service.v1)
      metadata: {
        schema: 'chainpe.service.v1',
        name: 'research',
        category: 'research',
        title: 'Cited research brief',
        description: 'cited research brief with sources',
        sla: { completionWindowS: COMPLETION_S },
        pricing: { token: 'tUSD8', amountAtomic: PRICE.toString(), display: `${fromAtomic(PRICE)} tUSD8` },
        paymentModes: ['escrow'],
      },
    },
    agentId,
  );
  serviceId = r.serviceId;
  log(`✓ published "research" (${fromAtomic(PRICE)} tUSD8, escrow, completion 10m, review 2m) · tx ${r.txHash}`);
}
const file = state.write(cfg, { agentId: agentId.toString(), serviceId, endpoint });

// 3. discoverable once the indexer has the service with valid metadata
await waitFor(
  'the service to be indexed',
  async () => ((await cp.services.get(serviceId)) as { metadataValid?: boolean }).metadataValid === true || undefined,
  90_000,
);
log(`✓ indexed: discoverable at GET ${base}/services?q=research`);
log(`state: ${file}`);
log(`agentId ${agentId}`);
log(`serviceId ${serviceId}`);
log(`endpoint ${endpoint}`);
log('next: npm start -w @chainpe-aevum/example-monetized-ai-agent');
