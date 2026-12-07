/**
 * What is an outage (retry) and what is a refusal (fail fast) is decided by the decoded revert, the error type and the HTTP status, never by
 * text that contains caller-chosen calldata: a nonce with `502` in it made every refusal look like an outage and blocked the queue.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPublicClient, createWalletClient, http, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeRevert, isNonceTooLow, isOutOfGas, isTransient } from '../src/errors.ts';

let server: Server;
let url: string;
let answer: { status?: number; error?: { code: number; message: string; data?: string }; hang?: boolean };
const account = privateKeyToAccount(generatePrivateKey());
const to = `0x${'33'.repeat(20)}` as const;

beforeAll(async () => {
  server = createServer((q, s) => {
    let b = '';
    q.on('data', (d: Buffer) => (b += d.toString()));
    q.on('end', () => {
      if (answer.hang) return;
      const { id, method } = JSON.parse(b) as { id: number; method: string };
      s.setHeader('content-type', 'application/json');
      if (method === 'eth_chainId') {
        s.end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x1' }));
        return;
      }
      s.statusCode = answer.status ?? 200;
      s.end(answer.error ? JSON.stringify({ jsonrpc: '2.0', id, error: answer.error }) : 'nope');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const transport = () => http(url, { retryCount: 0, timeout: 300 });
/** calldata chosen to contain the status codes and words a text match would look for */
const data = `0x${'5025035040'.repeat(8)}` as Hex;
const caught = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  );
const call = (a: typeof answer) => {
  answer = a;
  return caught(createPublicClient({ transport: transport() }).call({ to, data }));
};
const send = (a: typeof answer) => {
  answer = a;
  const tx = { to, data, gas: 1n, nonce: 1, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, type: 'eip1559' } as const;
  return caught(createWalletClient({ account, transport: transport() }).sendTransaction({ chain: null, ...tx }));
};
const reverted = { code: 3, message: 'execution reverted: ERC20: transfer amount exceeds balance', data: '0x' };

describe('error classification', () => {
  it('a revert is never an outage, whatever the calldata says', async () => {
    const e = await call({ error: reverted });
    expect([isTransient(e), isOutOfGas(e), isNonceTooLow(e), decodeRevert(e).code]).toEqual([
      false,
      false,
      false,
      'INSUFFICIENT_BALANCE',
    ]);
    const other = await call({ error: { ...reverted, code: -32000 } }); // the node words the same refusal with another code
    expect([isTransient(other), decodeRevert(other).code]).toEqual([false, 'INSUFFICIENT_BALANCE']);
    expect(isTransient(await send({ error: { code: -32000, message: 'intrinsic gas too low' } }))).toBe(false);
  });

  it('HTTP errors, timeouts, refused connections and rate limits are outages', async () => {
    for (const status of [429, 500, 502, 503, 504]) expect(isTransient(await call({ status })), `${status}`).toBe(true);
    expect(isTransient(await call({ hang: true }))).toBe(true);
    expect(isTransient(await call({ error: { code: -32005, message: 'limit exceeded' } }))).toBe(true);
    const down = createPublicClient({ transport: http('http://127.0.0.1:1', { retryCount: 0 }) });
    expect(isTransient(await caught(down.getBlockNumber()))).toBe(true);
    expect(isTransient(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransient(new Error('a 502 in plain text'))).toBe(false);
  });

  it('the mempool answers are recognised from the node message', async () => {
    const low = await send({ error: { code: -32000, message: 'nonce too low: next nonce 7, tx nonce 1' } });
    expect([isNonceTooLow(low), isTransient(low)]).toEqual([true, true]);
    for (const message of ['already known', 'replacement transaction underpriced'])
      expect(isTransient(await send({ error: { code: -32000, message } })), message).toBe(true);
    const poor = await send({ error: { code: -32000, message: 'insufficient funds for gas * price + value: have 1' } });
    expect([isOutOfGas(poor), isTransient(poor)]).toEqual([true, false]);
  });
});
