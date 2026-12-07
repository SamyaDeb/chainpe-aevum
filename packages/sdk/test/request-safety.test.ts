/** Security review: what request() and the vault confirm do when the provider or the API misbehaves (no chain, stubs). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keccak256, toBytes, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { getNetwork, type Hex32 } from '@chainpe-aevum/shared';
import { ChainPe, documentHash } from '../src/index.ts';

const b32 = (x: string) => `0x${x.repeat(32)}` as Hex32;
const PID = b32('02');
const RID = b32('01');
const addr = (x: string) => `0x${x.repeat(20)}` as `0x${string}`;
const base = getNetwork('aevum-testnet', { env: {}, deployment: null });
const cfg = { ...base, contracts: { ...base.contracts, agentPaymentEscrow: addr('aa'), paymentPolicy: addr('bb') } };

function harness(
  o: { onchain?: (doc: Hex32) => Hex32; doc?: Record<string, unknown>; api?: (path: string) => unknown } = {},
) {
  const cp = new ChainPe({ network: cfg, apiUrl: 'https://api.example/v1' });
  const text = '{"translation":"bonjour"}';
  const doc = { schema: 'x', paymentId: PID, requestId: RID, outputHash: keccak256(toBytes(text)), ...o.doc };
  const hash = documentHash(doc).hash;
  cp.services.getOnChain = vi.fn(async () => ({ endpoint: 'https://agent.example/x' })) as never;
  cp.payments.pay = vi.fn(async () => ({
    requestId: RID,
    paymentId: PID,
    mode: 'escrow',
    txHash: b32('03'),
    explorerUrl: '',
  })) as never;
  (cp.publicClient as { readContract: unknown }).readContract = vi.fn(async () => ({
    evidenceHash: o.onchain ? o.onchain(hash) : hash,
  }));
  (cp.api as { get: unknown }).get = vi.fn(async (p: string) =>
    p.startsWith('/evidence/') ? doc : (o.api?.(p) ?? { status: 'submitted' }),
  );
  const confirm = vi.fn(async () => b32('05'));
  const dispute = vi.fn(async () => b32('06'));
  cp.requests.confirm = confirm as never;
  cp.requests.dispute = dispute as never;
  return { cp, text, confirm, dispute };
}
const answer = (r: () => Response | Promise<Response>) => vi.stubGlobal('fetch', vi.fn(r));
const go = (cp: ChainPe, x = {}) =>
  cp.request(b32('cc'), { body: { input: 'hi' }, maxAmount: 1n, timeoutMs: 1_000, ...x });
afterEach(() => vi.unstubAllGlobals());

describe('escrow evidence comes from the chain, not from a response header', () => {
  it('matching on-chain evidence → confirmed, without any header', async () => {
    const h = harness();
    answer(() => new Response(h.text));
    expect(await go(h.cp)).toMatchObject({ evidence: { matched: true }, confirmed: b32('05') });
  });
  it.each([
    ['another output', { outputHash: b32('ee') }],
    ['another payment', { paymentId: b32('ee') }],
  ])('evidence about %s → disputed', async (_n, doc) => {
    const h = harness({ doc });
    answer(() => new Response(h.text));
    const r = await go(h.cp);
    expect(r.evidence?.matched).toBe(false);
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.dispute).toHaveBeenCalledWith(PID, expect.objectContaining({ code: 'HASH_MISMATCH' }), RID, undefined);
  });
  it('a forged document that does not hash to the on-chain value → disputed', async () => {
    const h = harness({ onchain: () => b32('77') });
    answer(() => new Response(h.text));
    await go(h.cp);
    expect(h.dispute).toHaveBeenCalled();
  });
  it('HTTP 500 after work was submitted on-chain → disputed as not delivered', async () => {
    const h = harness();
    answer(() => new Response('junk', { status: 500 }));
    const r = await go(h.cp);
    expect(r.providerError?.code).toBe('PROVIDER_ERROR');
    expect(h.dispute).toHaveBeenCalledWith(PID, expect.objectContaining({ code: 'NOT_DELIVERED' }), RID, undefined);
  });
});

describe('after paying, nothing is lost', () => {
  it('a failed confirm keeps the output and the payment ids', async () => {
    const h = harness();
    h.confirm.mockRejectedValue(new Error('relayer busy'));
    answer(() => new Response(h.text));
    expect(await go(h.cp)).toMatchObject({
      body: { translation: 'bonjour' },
      paymentId: PID,
      settleError: { code: 'ERROR' },
    });
  });
  it('a dropped connection, a redirect and an oversized answer are provider errors with the payment ids', async () => {
    for (const r of [
      () => Promise.reject(new TypeError('fetch failed')),
      () => new Response(null, { status: 307, headers: { location: 'http://127.0.0.1/admin' } }),
      () => new Response('x'.repeat(5_000)),
    ]) {
      const h = harness({ onchain: () => b32('00') });
      answer(r);
      const out = await go(h.cp, { maxResponseBytes: 1_000 });
      expect(out).toMatchObject({ paymentId: PID, providerError: { code: expect.any(String) } });
      expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });
      vi.unstubAllGlobals();
    }
  }, 30_000);
});

describe('confirm never signs what the API proposes', () => {
  const key = privateKeyToAccount(generatePrivateKey());
  const run = async (typedData: unknown, deadlineInS = 600) => {
    const cp = new ChainPe({ network: cfg, apiUrl: 'https://api.example/v1' });
    const signed: Array<{ primaryType: string; message: Record<string, unknown> }> = [];
    const sessionKey = { ...key, signTypedData: async (t: never) => (signed.push(t), '0x11' as Hex) };
    // a chain whose clock is 30 days ahead of this machine: the bound follows the chain
    const chainNow = Math.floor(Date.now() / 1000) + 30 * 86_400;
    (cp.publicClient as { getBlock: unknown }).getBlock = vi.fn(async () => ({ timestamp: BigInt(chainNow) }));
    const deadline = String(chainNow + deadlineInS);
    (cp.api!.typed as { call: unknown }).call = vi.fn(
      async (op: string, a: { body?: { sessionSignature?: string } }) =>
        op === 'listRequestActions'
          ? { data: [{ actionId: 'a', status: 'included', txHash: b32('09') }] }
          : a.body?.sessionSignature
            ? { actionId: 'a' }
            : { kind: 'consumerAction', typedData, deadline },
    );
    const r = await cp.requests
      .confirm(PID, 'escrow', { requestId: RID, viaPolicy: { sessionKey: sessionKey as never } })
      .catch((e: { code: string }) => e.code);
    return { r, signed };
  };
  it('refuses a Spend (money) dressed up as a confirmation', async () => {
    const { r, signed } = await run({ primaryType: 'Spend', message: { intentHash: b32('ff') } });
    expect(r).toBe('UNEXPECTED_TYPED_DATA');
    expect(signed).toEqual([]);
  });
  it('refuses a deadline far in the future', async () => {
    const { r, signed } = await run({ primaryType: 'ConsumerAction', message: { action: 1 } }, 86_400);
    expect(r).toBe('UNEXPECTED_TYPED_DATA');
    expect(signed).toEqual([]);
  });
  it('signs its own ConsumerAction for this payment, whatever paymentId the API put in', async () => {
    const { r, signed } = await run({ primaryType: 'ConsumerAction', message: { action: 1, paymentId: b32('ff') } });
    expect(r).toBe(b32('09'));
    expect(signed[0]).toMatchObject({
      primaryType: 'ConsumerAction',
      message: { paymentId: PID, sessionKey: key.address },
    });
  });
});

describe('one transaction at a time per account', () => {
  it('parallel sends do not overlap, and a failed one does not block the next', async () => {
    const cp = new ChainPe({ network: cfg, account: privateKeyToAccount(generatePrivateKey()) });
    let open = 0;
    let max = 0;
    let n = 0;
    (cp.wallet as { writeContract: unknown }).writeContract = vi.fn(async () => {
      max = Math.max(max, ++open);
      if (++n === 2) {
        open--;
        throw new Error('boom');
      }
      return b32('01');
    });
    (cp.publicClient as { waitForTransactionReceipt: unknown }).waitForTransactionReceipt = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      open--;
      return { status: 'success' };
    });
    const r = await Promise.allSettled([1, 2, 3, 4].map(() => cp.send(addr('aa'), [], 'f', [])));
    expect(r.map((x) => x.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
    expect(max).toBe(1);
  });
});
