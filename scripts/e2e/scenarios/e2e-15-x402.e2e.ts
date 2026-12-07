/**
 * E2E-15 ★ x402 v2: an off-the-shelf x402 client (`@x402/fetch` + `@x402/evm`, exact-pinned, no ChainPe code) buys from a
 * ChainPe endpoint behind the real `chainpe start` proxy on the local chain (3 confirmations), through the facilitator and the relayer:
 *   (a) the standard facilitator client (`@x402/core`) reads /supported, and /resources lists the service;
 *   (b) 402 → sign → settle → confirmed → served, gasless for the payer, with PAYMENT-RESPONSE; the money went straight to payTo;
 *   (c) no ChainPe receipt and no trust input come out of it (ADR 011);
 *   (d) replaying the same PAYMENT-SIGNATURE gets 409 and no second transfer; a price change refuses the old offer;
 *   (e) ChainPe clients keep working on the same proxy.
 */
import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm';
import { decodePaymentResponseHeader, wrapFetchWithPaymentFromConfig } from '@x402/fetch';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { freePort, fundAccount } from '@chainpe-aevum/devkit';
import { logsProveTransfer, toAtomic, type Hex32 } from '@chainpe-aevum/shared';
import { researchMeta, waitFor } from '../lib/fixtures.ts';
import { api, startProviderProxy, tusd8, type ProviderProxy } from '../lib/io.ts';
import { checkInvariants, setup, type Scenario } from '../lib/scenario.ts';
import { sql } from '../lib/stack.ts';

const PRICE = toAtomic('0.05');
const buyer = privateKeyToAccount(generatePrivateKey()); // throwaway; holds tUSD8 only, no gas, no agent, no API key
let c: Scenario;
let service: Hex32;
let proxy: ProviderProxy;
let network: `eip155:${number}`;
let lastSignature = '';
let body: { answer: string };

/** what a generic x402 user writes; tUSD8 is not one of the library's default assets, so the spend control must allow it */
const pay = () =>
  wrapFetchWithPaymentFromConfig(
    (async (input: string | URL | Request, init?: RequestInit) => {
      const r = new Request(input, init);
      lastSignature = r.headers.get('PAYMENT-SIGNATURE') ?? lastSignature;
      return fetch(r);
    }) as typeof fetch,
    { schemes: [{ network, client: new ExactEvmScheme(buyer) }], spendControls: { allowedAssets: true } },
  );
const ask = (f: typeof fetch) =>
  f(`${proxy.url}/research`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"question":"x402?"}',
  });

beforeAll(async () => {
  c = await setup({ proxy: false, session: false });
  network = c.s.dc.cfg.caip2;
  const port = await freePort();
  const listing = {
    name: 'research-x402',
    price: PRICE,
    category: 'research',
    modes: ['direct' as const],
    endpoint: `http://127.0.0.1:${port}/research`,
    metadata: researchMeta('research-x402', PRICE, ['direct']),
  };
  service = (await c.providerB.services.publish(listing, c.agentB)).serviceId;
  await waitFor(async () => !!(await c.consumerA.services.get(service).catch(() => null)), 60_000, 'service indexed');
  proxy = await startProviderProxy(c.s, {
    key: c.f.ownerBKey,
    apiKey: await c.s.apiKeyFor(c.f.ownerB),
    serviceId: service,
    target: c.backend.url,
    port,
  });
  await fundAccount(c.s.dc, buyer.address, { tusd8: PRICE * 3n, native: 0n });
}, 300_000);

afterAll(async () => {
  await proxy?.close();
  await c?.stop();
});

describe('E2E-15 x402 v2', () => {
  it('(a) the standard facilitator client understands /supported; /resources lists the service', async () => {
    const f = new HTTPFacilitatorClient({ url: `${c.s.apiUrl}/x402` });
    expect((await f.getSupported()).kinds).toEqual([
      expect.objectContaining({ x402Version: 2, scheme: 'exact', network }),
    ]);
    await waitFor(
      async () => JSON.stringify((await api(c.s, '/x402/resources?limit=100')).body).includes(service),
      60_000,
      'service discoverable',
    );
  });

  it('(b) an off-the-shelf client pays and gets the answer; 3 confirmations; no gas for the payer', async () => {
    const before = await tusd8(c.s, c.f.walletB.address);
    const hits = c.backend.hits;
    const r = await ask(pay());
    expect(r.status).toBe(200);
    body = (await r.json()) as { answer: string };
    expect(body.answer).toContain('ERC-8004');
    const paid = decodePaymentResponseHeader(r.headers.get('PAYMENT-RESPONSE')!);
    expect(paid).toMatchObject({ success: true, network, payer: buyer.address, amount: PRICE.toString() });
    const rc = await c.s.dc.publicClient.getTransactionReceipt({ hash: paid.transaction as Hex32 });
    expect((await c.s.dc.publicClient.getBlockNumber()) - rc.blockNumber + 1n).toBeGreaterThanOrEqual(3n);
    expect(rc.from.toLowerCase()).toBe(c.s.relayerAddress.toLowerCase());
    const token = c.s.dc.cfg.paymentTokens[0]!.address;
    const a = (
      JSON.parse(atob(lastSignature)) as { payload: { authorization: Record<'from' | 'to' | 'nonce', `0x${string}`> } }
    ).payload.authorization;
    const exact = { ...a, value: PRICE, validAfter: 0n, validBefore: 0n };
    expect(logsProveTransfer(rc.logs, token, exact)).toBe(true);
    expect(await tusd8(c.s, c.f.walletB.address)).toBe(before + PRICE);
    expect(await tusd8(c.s, buyer.address)).toBe(PRICE * 2n);
    expect(await c.s.dc.publicClient.getBalance({ address: buyer.address })).toBe(0n);
    expect(c.backend.hits).toBe(hits + 1);
    expect(proxy.stats).toMatchObject({ served: 1, completions: 0 });
  });

  it('(c) it is not a ChainPe payment: no receipt, no request, no feedback right', async () => {
    const from = buyer.address.toLowerCase();
    expect(await c.s.q(sql`SELECT 1 FROM payments WHERE payer = ${from}`)).toHaveLength(0);
    expect(await c.s.q(sql`SELECT 1 FROM service_requests WHERE payer = ${from}`)).toHaveLength(0);
    expect(await c.s.q(sql`SELECT status FROM x402_settlements WHERE from_address = ${from}`)).toEqual([
      { status: 'confirmed' },
    ]);
  });

  it('(d) replay → 409 and no second transfer; after a price change the old offer is refused', async () => {
    const hits = c.backend.hits;
    const again = await fetch(`${proxy.url}/research`, {
      method: 'POST',
      headers: { 'PAYMENT-SIGNATURE': lastSignature },
      body: '{}',
    });
    expect(again.status).toBe(409);
    expect(await tusd8(c.s, buyer.address)).toBe(PRICE * 2n);

    // the buyer reads an offer, then the provider doubles the price before the payment arrives
    let changed = false;
    const slow = wrapFetchWithPaymentFromConfig(
      (async (input: string | URL | Request, init?: RequestInit) => {
        const r = new Request(input, init);
        if (r.headers.has('PAYMENT-SIGNATURE') && !changed) {
          changed = true;
          const price = PRICE * 2n;
          await c.providerB.services.update(service, {
            name: 'research-x402',
            price,
            category: 'research',
            modes: ['direct'],
            endpoint: `${proxy.url}/research`,
            metadata: researchMeta('research-x402', price, ['direct']),
          });
        }
        return fetch(r);
      }) as typeof fetch,
      { schemes: [{ network, client: new ExactEvmScheme(buyer) }], spendControls: { allowedAssets: true } },
    );
    expect((await ask(slow)).status).toBe(402);
    expect(await tusd8(c.s, buyer.address)).toBe(PRICE * 2n);
    expect(c.backend.hits).toBe(hits);
    // a fresh 402 carries the new price and is payable
    expect((await ask(pay())).status).toBe(200);
    expect(await tusd8(c.s, buyer.address)).toBe(0n);
  });

  it('(e) a ChainPe client pays on the same proxy as before', async () => {
    await waitFor(
      async () => {
        const s = (await c.consumerA.services.get(service)) as { priceAtomic?: string };
        return s.priceAtomic === (PRICE * 2n).toString();
      },
      60_000,
      'new price indexed',
    );
    const r = await c.consumerA.request<{ answer: string }>(service, {
      body: { question: 'native' },
      mode: 'direct',
      maxAmount: PRICE * 2n,
      timeoutMs: 60_000,
    });
    expect(r.response.status).toBe(200);
    expect(r.body.answer).toContain('ERC-8004');
    await checkInvariants(c.s, [c.f.ownerA.address]);
  });
});
