/**
 * A consumer agent that buys a research brief from another agent:
 *
 *   owner setup   register the consumer agent · deposit tUSD8 into the PaymentPolicy vault · open a `standard` session for the session key
 *   1. discover   cp.services.discover({ q: 'research' })
 *   2. trust      cp.trust.evaluate(provider, { amount, sessionKey, serviceId }) → score, confidence, what the session would do
 *   3. pay        cp.request(serviceId, { viaPolicy, maxAmount, autoConfirm: 'on-match' }) → the vault funds the escrow (gasless,
 *                 relayer), the SDK waits for `confirmed` (3 blocks), calls the provider with the payment headers
 *   4. verify     the provider's evidence outputHash equals keccak256(the body we received) · cp.payments.verify (index = chain)
 *   5. confirm    automatic on a match: a session-signed ConsumerAction, relayed → EscrowReleased
 *   6. feedback   cp.reputation.give(requestId, 90, …, { from: sessionKey }) (the session key needs a little native gas)
 *
 * Owner approval: a brand-new provider (score 43, confidence 0) is in the standard preset's "reduced tier + owner approval" band.
 * This example is the owner's own process, so it co-signs at once (`viaPolicy.owner`). An unattended agent would pass
 * `onApprovalRequired` instead and wait while the owner approves in the dashboard or with `chainpe policy approve <intentId>`.
 *
 *   npm start -w @chainpe-aevum/example-agent-to-agent-payment
 */
import { formatEther, parseEther } from 'viem';
import { ChainPe } from '@chainpe-aevum/sdk';
import { fromAtomic, toAtomic, type Hex32 } from '@chainpe-aevum/shared';
import { apiUrl, log, loadKey, mintApiKey, network, ownsAgent, registerAgent, stateFile, waitFor } from './chainpe.ts';

const MAX_PRICE = toAtomic('1'); // never pay more than this for one brief
const DEPOSIT = toAtomic(process.env.CONSUMER_DEPOSIT_TUSD8 ?? '2');
const SESSION = { maxPerTx: toAtomic('1'), dailyCap: toAtomic('3'), totalCap: toAtomic('5') };
const FEEDBACK_GAS = parseEther('0.01'); // native gas for the session key's giveFeedback tx
const QUESTION = process.env.CONSUMER_QUESTION ?? 'How does ERC-8004 agent registration work?';

const cfg = network();
const owner = loadKey(process.env.CONSUMER_OWNER_KEY ?? 'consumer-owner', 'CONSUMER_OWNER_PRIVATE_KEY');
const sessionKey = loadKey(process.env.CONSUMER_SESSION_KEY ?? 'consumer-session', 'CONSUMER_SESSION_PRIVATE_KEY');
const base = apiUrl();
log(`network ${cfg.displayName} (chain ${cfg.chainId}) · owner ${owner.address} · session key ${sessionKey.address}`);

// The owner's SDK: it signs owner transactions; its API key is used for reads and intents.
const cp = await new ChainPe({
  network: cfg,
  account: owner,
  apiUrl: base,
  apiKey: await mintApiKey(base, owner, 'example-consumer'),
}).init();

// ---------------------------------------------------------------- owner setup
const state = stateFile('agent-to-agent-payment');
const prev = state.read(cfg);
let agentId: bigint;
if (prev.agentId && (await ownsAgent(cp, BigInt(prev.agentId), owner.address))) {
  agentId = BigInt(prev.agentId);
  log(`✓ consumer agent #${agentId} already registered`);
} else {
  agentId = await registerAgent(cp, {
    name: 'Scout (example consumer)',
    description: 'buys cited research briefs from other agents',
    endpoint: 'https://consumer.example',
  });
  log(`✓ registered consumer agent #${agentId}`);
}
state.write(cfg, { agentId: agentId.toString() });
cp.agentId = agentId;

const vault = await cp.policy.balance();
if (vault < SESSION.maxPerTx) {
  await cp.policy.deposit(DEPOSIT);
  log(`✓ deposited ${fromAtomic(DEPOSIT)} tUSD8 into the PaymentPolicy vault`);
}
log(`vault balance ${fromAtomic(await cp.policy.balance())} tUSD8`);

const now = (await cp.publicClient.getBlock()).timestamp;
const existing = await cp.policy.getSession(sessionKey.address);
if (existing) {
  // a session key belongs to one session for good: reuse it while it is usable, otherwise ask for a fresh key
  const usable =
    existing.active &&
    existing.owner.toLowerCase() === owner.address.toLowerCase() &&
    existing.config.agentId === agentId &&
    existing.config.expiry > now + 3600n &&
    (await cp.policy.remaining(sessionKey.address)).total >= SESSION.maxPerTx;
  if (!usable)
    throw new Error(
      `session key ${sessionKey.address} already has a session that cannot pay now (revoked, expired, spent or another agent's): ` +
        'create a new one with `npx chainpe keys new consumer-session-2` and set CONSUMER_SESSION_KEY=consumer-session-2',
    );
  log(`✓ session for ${sessionKey.address} already open`);
} else {
  const c = await cp.policy.createSession({ sessionKey: sessionKey.address, agentId, preset: 'standard', ...SESSION });
  log(
    `✓ session "standard" for ${sessionKey.address}: maxPerTx ${fromAtomic(SESSION.maxPerTx)}, daily ${fromAtomic(SESSION.dailyCap)}, ` +
      `total ${fromAtomic(SESSION.totalCap)} tUSD8 · trust: min ${c.config.minTrustScore}, full ${c.config.fullTrustScore}, ` +
      `approval below ${c.config.approvalBelowScore}`,
  );
}

// ---------------------------------------------------------------- 1. discover
const pinned = process.env.CHAINPE_SERVICE_ID?.toLowerCase();
const found = await waitFor(
  'a research service',
  async () => {
    const list = await cp.services.discover({
      q: 'research',
      category: 'research',
      maxPrice: MAX_PRICE,
      mode: 'escrow',
      limit: 10,
    });
    return (pinned ? list.find((x) => x.serviceId.toLowerCase() === pinned) : list[0]) ?? undefined;
  },
  90_000,
  1000,
);
const serviceId = found.serviceId as Hex32;
const provider = found.agentId;
log(
  `1. discovered "${found.name}" by agent #${provider}: ${fromAtomic(found.priceAtomic)} tUSD8 · service ${serviceId}`,
);

// ---------------------------------------------------------------- 2. trust
// The vault's trust gate reads the provider's TrustScoreRegistry commitment; a new provider is scored and committed within seconds.
const ev = await waitFor(
  "the provider's committed trust score",
  async () => {
    const r = await cp.trust.evaluate(provider, {
      amount: found.priceAtomic,
      sessionKey: sessionKey.address,
      serviceId,
    });
    return r.decision?.ok ? r : undefined;
  },
  120_000,
  1000,
);
const d = ev.decision!;
log(
  `2. trust: score ${ev.report.score}/100, confidence ${ev.report.confidence}, band ${ev.report.band} → tier ${d.tier}` +
    `${d.needsOwnerApproval ? ', needs owner approval' : ''}${d.reasonText ? ` (${d.reasonText})` : ''}`,
);

// ---------------------------------------------------------------- 3–5. pay, verify, confirm
const r = await cp.request<{ question: string; answer: string; sources: string[] }>(serviceId, {
  body: { question: QUESTION },
  maxAmount: MAX_PRICE,
  viaPolicy: {
    sessionKey,
    // same process as the owner: co-sign the OwnerApproval at once when the session needs it
    owner,
    onApprovalRequired: ({ intentId }) => log(`   waiting for the owner to approve intent ${intentId}`),
  },
  autoConfirm: 'on-match',
  timeoutMs: 120_000,
});
log(`3. paid ${fromAtomic(found.priceAtomic)} tUSD8 from the vault (escrow funded, confirmed) · tx ${r.txHash}`);
log(`   provider answered ${r.response.status}: "${r.body.answer.slice(0, 80)}…" (${r.body.sources.length} sources)`);
if (!r.evidence?.matched) throw new Error(`evidence check failed: ${JSON.stringify(r.evidence ?? null)}`);
log(`4. verified: the evidence ${r.evidence.hash} commits to exactly the body we received`);
if (!r.confirmed) throw new Error('the escrow was not confirmed');
log(`5. confirmed (session-signed ConsumerAction, relayed): escrow released · tx ${r.confirmed}`);
// once the indexer has the release, the API's view of the payment must equal the chain's
await waitFor(
  'the release to be indexed',
  async () => ((await cp.requests.status(r.requestId)) as { status: string }).status === 'released' || undefined,
  60_000,
);
const verified = await waitFor(
  'payments.verify to match the chain',
  async () => {
    const v = await cp.payments.verify(r.paymentId);
    return v.match ? v : undefined;
  },
  30_000,
);
log(`   payments.verify: indexed payment = chain: ${verified.match}`);

// ---------------------------------------------------------------- 6. feedback
const gas = await cp.publicClient.getBalance({ address: sessionKey.address });
if (gas < FEEDBACK_GAS) {
  const hash = await cp.wallet!.sendTransaction({
    account: owner,
    chain: cp.wallet!.chain,
    to: sessionKey.address,
    value: FEEDBACK_GAS,
  });
  await cp.publicClient.waitForTransactionReceipt({ hash });
  log(`   sent ${formatEther(FEEDBACK_GAS)} ${cfg.nativeCurrency.symbol} to the session key for the feedback tx`);
}
const fb = await cp.reputation.give(r.requestId, 90, 'Accurate brief with sources', { from: sessionKey });
const summary = await waitFor(
  'the feedback to be counted',
  async () => {
    const s = await cp.reputation.summary(provider);
    return s.counted > 0 ? s : undefined;
  },
  60_000,
);
log(`6. feedback 90 given from the session key · tx ${fb} · provider now has ${summary.counted} counted feedback`);

log(
  `summary ${JSON.stringify({
    serviceId,
    providerAgentId: provider.toString(),
    consumerAgentId: agentId.toString(),
    requestId: r.requestId,
    paymentId: r.paymentId,
    fundTx: r.txHash,
    confirmTx: r.confirmed,
    feedbackTx: fb,
    evidenceHash: r.evidence.hash,
  })}`,
);
