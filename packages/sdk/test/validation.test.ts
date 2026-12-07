/**
 * VER-03 through the product path on the full local stack (dev chain + API + indexer + relayer with keeper):
 * a validator-gated research service (requiredValidator = the ChainPe validator, min 90, review window 1 h). The provider's
 * `requests.submitCompletion` opens the validation itself (request document + `validationRequest`, then `submitCompletion` with the
 * bound requestHash); the validator service answers; the keeper waits for the 10-min grace and calls `releaseWithValidation`
 * (EscrowReleased reason 3, outcome validated). The consumer stays silent (autoConfirm 'never').
 */
import { createServer, type Server } from 'node:http';
import { createWalletClient, http } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, fundAccount, mine } from '@chainpe-aevum/devkit';
import { toAtomic, toViemChain, type Hex32 } from '@chainpe-aevum/shared';
import { ValidatorService } from '@chainpe-aevum/trust-scoring';
import { ChainPe } from '../src/index.ts';
import { startStack, type Stack } from './stack.ts';

let s: Stack;
let server: Server;
let provider: ChainPe, consumer: ChainPe;
let validator: ValidatorService;
let research: Hex32;
const vAcct = privateKeyToAccount(generatePrivateKey());
const served = new Set<string>();
const submitted: Array<{ validationRequestHash?: Hex32; validationTx?: Hex32 }> = [];

const wait = async (f: () => Promise<boolean>, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 250));
  }
};

beforeAll(async () => {
  s = await startStack({ keeper: true });
  const pAcct = privateKeyToAccount(generatePrivateKey());
  const cAcct = privateKeyToAccount(generatePrivateKey());
  await fundAccount(s.dc, pAcct.address, {});
  await fundAccount(s.dc, cAcct.address, { tusd8: 2_000_000n, native: 0n });
  await fundAccount(s.dc, vAcct.address, {});
  const opts = { network: s.dc.cfg, rpcUrl: s.dc.rpcUrl };
  provider = await new ChainPe({ ...opts, account: pAcct, apiUrl: s.apiUrl, apiKey: await s.apiKeyFor(pAcct) }).init();
  consumer = await new ChainPe({ ...opts, account: cAcct, apiUrl: s.apiUrl, apiKey: await s.apiKeyFor(cAcct) }).init();
  validator = new ValidatorService({
    db: s.t.db,
    cfg: s.dc.cfg,
    publicClient: s.dc.publicClient,
    wallet: createWalletClient({ account: vAcct, chain: toViemChain(s.dc.cfg), transport: http(s.dc.rpcUrl) }),
    reportBaseUrl: s.apiUrl.replace(/\/v1$/, ''),
  });
  await validator.assertSeparateKey();
  const port = await freePort();
  const endpoint = `http://127.0.0.1:${port}/research`;
  server = createServer(async (req, res) => {
    const rid = req.headers['x-chainpe-request-id'] as Hex32;
    const pid = req.headers['x-chainpe-payment-id'] as Hex32;
    try {
      const p = await provider.payments.get(pid);
      if (p.finality === 'included' || p.escrowStatus !== 'funded' || served.has(rid))
        return void res.writeHead(402).end(JSON.stringify({ error: 'payment required' }));
      served.add(rid);
      const result = { answer: 'ERC-8004 adoption is growing across agent frameworks', sources: 4 };
      const out = JSON.stringify(result);
      // the output in the content-addressed store (its hash = keccak256(out) = evidence.outputHash): the validator reads it there
      await provider.requireApi().post('/evidence', result);
      const ev = provider.requests.buildEvidence({
        requestId: rid,
        paymentId: pid,
        serviceId: research,
        providerAgentId: provider.agentId!,
        output: out,
        startedAt: new Date(),
        finishedAt: new Date(),
      });
      submitted.push(await provider.requests.submitCompletion(pid, ev));
      res.setHeader('x-chainpe-evidence-hash', ev.hash);
      res.writeHead(200, { 'content-type': 'application/json' }).end(out);
    } catch (e) {
      res.writeHead(500).end(String(e));
    }
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  await provider.agents.register({ name: 'Atlas', description: 'research', endpoint });
  research = (
    await provider.services.publish({
      name: 'research-validated',
      price: toAtomic('0.5'),
      category: 'research',
      modes: ['escrow'],
      endpoint,
      completionWindowS: 600,
      reviewWindowS: 3600,
      validator: vAcct.address,
      minValidationScore: 90,
      metadata: {
        schema: 'chainpe.service.v1',
        name: 'research-validated',
        category: 'research',
        title: 'Validated research brief',
        description: 'research brief checked by the ChainPe validator',
        pricing: { token: 'tUSD8', amountAtomic: '500000' },
        paymentModes: ['escrow'],
      },
    })
  ).serviceId;
  await wait(async () => !!(await consumer.services.get(research).catch(() => null)));
}, 600_000);

afterAll(async () => {
  await new Promise((r) => server?.close(r));
  await s?.stop();
});

describe('VER-03 via the SDK, the validator service and the keeper', () => {
  it('submitCompletion opens the validation; the validator answers; the keeper releases with reason 3 after the grace', async () => {
    const r = await consumer.request(research, {
      body: { question: 'q' },
      maxAmount: toAtomic('0.5'),
      autoConfirm: 'never',
      timeoutMs: 60_000,
    });
    expect(r.evidence).toMatchObject({ matched: true });
    expect(submitted[0]).toMatchObject({
      validationRequestHash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      validationTx: expect.stringMatching(/^0x/),
    });
    let response = -1;
    await wait(async () => {
      const out = await validator.tick();
      const hit = out.find((x) => x.requestHash === submitted[0]!.validationRequestHash);
      if (hit?.action === 'responded') response = hit.response;
      return response >= 0;
    });
    expect(response).toBeGreaterThanOrEqual(90);
    // still submitted: the consumer said nothing and the grace period has not passed
    expect((await consumer.requests.status(r.requestId)).status).toBe('submitted');
    await s.dc.testClient.increaseTime({ seconds: 601 });
    await mine(s.dc.rpcUrl, 1);
    await wait(async () => (await consumer.requests.status(r.requestId)).status === 'released');
    expect(await consumer.requests.status(r.requestId)).toMatchObject({ outcome: 'validated' });
  });
});
