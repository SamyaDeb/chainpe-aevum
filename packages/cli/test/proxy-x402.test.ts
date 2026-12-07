/**
 * `chainpe start` with x402 payments, stub SDK (no chain): what the payer gets when it hangs up during the settlement and when the backend
 * is down. The money has moved in both cases, so the payment must stay usable and the payer must learn the transaction.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeAbiParameters, encodeEventTopics } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChainPe } from '@chainpe-aevum/sdk';
import {
  eip3009Abi,
  getNetwork,
  paymentToken,
  randomBytes32,
  transferAuthorizationTypedData,
  x402Decode,
  x402Encode,
  x402Requirements,
  type Address,
  type Hex32,
  type X402Authorization,
} from '@chainpe-aevum/shared';
import type { Context } from '../src/context.ts';
import { startProxy } from '../src/proxy.ts';

const cfg = getNetwork('aevum-testnet'); // configuration only: no request leaves this process
const token = paymentToken(cfg).address;
const SERVICE = `0x${'33'.repeat(32)}` as Hex32;
const payTo = `0x${'22'.repeat(20)}` as Address;
const svc = {
  agentId: 1n,
  payTo,
  token,
  price: 5000n,
  modes: 1,
  active: true,
  name: 'x',
  endpoint: 'https://x.example',
};
const payer = privateKeyToAccount(generatePrivateKey());
const now = BigInt(Math.floor(Date.now() / 1000));
const tx = `0x${'77'.repeat(32)}` as Hex32;

let paid: X402Authorization;
let settleMs = 0;
let calls = 0;
let backend: Server;
let dir: string;
let proxy: Awaited<ReturnType<typeof startProxy>>;

async function header(): Promise<string> {
  paid = {
    from: payer.address,
    to: payTo,
    value: 5000n,
    validAfter: 0n,
    validBefore: now + 300n,
    nonce: randomBytes32(),
  };
  const signature = await payer.signTypedData(transferAuthorizationTypedData(cfg, paid));
  const authorization = Object.fromEntries(
    Object.entries(paid).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]),
  );
  return x402Encode({
    x402Version: 2,
    accepted: x402Requirements(cfg, SERVICE, svc),
    payload: { signature, authorization },
  });
}
const logs = () => [
  {
    address: token,
    logIndex: 0,
    data: '0x',
    topics: encodeEventTopics({
      abi: eip3009Abi,
      eventName: 'AuthorizationUsed',
      args: { authorizer: paid.from, nonce: paid.nonce },
    }),
  },
  {
    address: token,
    logIndex: 1,
    data: encodeAbiParameters([{ type: 'uint256' }], [5000n]),
    topics: encodeEventTopics({ abi: eip3009Abi, eventName: 'Transfer', args: { from: paid.from, to: payTo } }),
  },
];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'chainpe-px402-'));
  backend = createServer((_q, s) => {
    calls++;
    s.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":1}');
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const cp = {
    cfg,
    services: { getOnChain: async () => svc },
    api: {
      baseUrl: 'http://127.0.0.1:1/v1',
      get: async () => ({ kinds: [{ scheme: 'exact', network: cfg.caip2 }] }),
      post: async () => {
        await new Promise((r) => setTimeout(r, settleMs));
        return { success: true, transaction: tx, network: cfg.caip2 };
      },
    },
    publicClient: {
      readContract: async ({ functionName }: { functionName: string }) =>
        functionName === 'balanceOf' ? 10n ** 9n : false,
      getTransactionReceipt: async () => ({ status: 'success', logs: logs(), blockNumber: 10n, blockHash: '0x1' }),
      getBlockNumber: async () => 20n,
      getBlock: async () => ({ hash: '0x1', timestamp: now }),
    },
  } as unknown as ChainPe;
  const target = `http://127.0.0.1:${(backend.address() as { port: number }).port}`;
  proxy = await startProxy({ ctx: { home: dir } as Context, cp, target, serviceId: SERVICE, port: 0 });
});
afterAll(async () => {
  await proxy?.close();
  rmSync(dir, { recursive: true, force: true });
});

const ask = (sig: string, signal?: AbortSignal) =>
  fetch(`http://127.0.0.1:${(proxy.server.address() as { port: number }).port}/run`, {
    method: 'POST',
    headers: { 'PAYMENT-SIGNATURE': sig },
    ...(signal ? { signal } : {}),
  });

describe('proxy + x402: charged means the payer can still get the answer', () => {
  it('the payer (or nginx) gave up during the settlement: no backend call, not used up, the retry is served', async () => {
    const sig = await header();
    settleMs = 600;
    await expect(ask(sig, AbortSignal.timeout(200))).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 800));
    expect(calls).toBe(0);
    settleMs = 0;
    const r = await ask(sig);
    expect([r.status, calls]).toEqual([200, 1]);
    expect((await ask(sig)).status).toBe(409);
  });

  it('backend down: 502 with PAYMENT-RESPONSE, and the payment stays usable', async () => {
    await new Promise((r) => {
      backend.close(r);
      backend.closeAllConnections();
    });
    const sig = await header();
    for (let i = 0; i < 2; i++) {
      const r = await ask(sig);
      expect(r.status).toBe(502);
      expect(x402Decode(r.headers.get('PAYMENT-RESPONSE')!)).toMatchObject({ success: true, transaction: tx });
    }
  });
});
