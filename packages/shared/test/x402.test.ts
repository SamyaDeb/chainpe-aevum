import { describe, expect, it } from 'vitest';
import {
  TransactionReceiptNotFoundError,
  encodeAbiParameters,
  encodeEventTopics,
  hashStruct,
  keccak256,
  toBytes,
  type Address,
  type Log,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { getNetwork, paymentToken } from '../src/networks/index.ts';
import {
  TRANSFER_WITH_AUTHORIZATION_TYPES,
  X402Error,
  authorizationFate,
  checkX402Payable,
  checkX402Service,
  checkX402Signature,
  checkX402Terms,
  checkX402Window,
  eip3009Abi,
  logsProveTransfer,
  parseX402Payment,
  parseX402Requirements,
  transferAuthorizationTypedData,
  transferConfirmed,
  x402Decode,
  x402Encode,
  x402Key,
  x402Requirements,
  x402Unavailable,
  type X402Authorization,
  type X402Service,
} from '../src/x402.ts';

const cfg = getNetwork('aevum-testnet', {
  env: {},
  deployment: { network: 'aevum-testnet', chainId: 44005, contracts: {} },
});
const TOKEN = paymentToken(cfg).address;
const payTo = '0x1111111111111111111111111111111111111111' as Address;
const other = '0x2222222222222222222222222222222222222222' as Address;
const serviceId = `0x${'ab'.repeat(32)}` as const;
const svc: X402Service = { payTo, token: TOKEN, price: 50_000n, modes: 1, active: true };
const payer = privateKeyToAccount(generatePrivateKey());
const auth: X402Authorization = {
  from: payer.address.toLowerCase() as Address,
  to: payTo,
  value: 50_000n,
  validAfter: 1_000n,
  validBefore: 2_000n,
  nonce: `0x${'07'.repeat(32)}`,
};
const req = x402Requirements(cfg, serviceId, svc);

async function payload() {
  const signature = await payer.signTypedData(transferAuthorizationTypedData(cfg, auth));
  return {
    x402Version: 2,
    accepted: { ...req } as Record<string, unknown>,
    payload: {
      signature: signature as string,
      authorization: {
        from: payer.address as string,
        to: auth.to as string,
        value: '50000',
        validAfter: '1000',
        validBefore: '2000',
        nonce: auth.nonce as string,
      },
    },
  };
}
const reason = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    if (e instanceof X402Error) return e.reason;
    throw e;
  }
  return null;
};

describe('offer', () => {
  it('is the on-chain price and payTo in tUSD8 on CAIP-2 eip155:44005, settled upfront', () => {
    expect(req).toEqual({
      scheme: 'exact',
      network: 'eip155:44005',
      amount: '50000',
      asset: TOKEN,
      payTo,
      maxTimeoutSeconds: 300,
      extra: { name: 'tUSD8', version: '2', paymentFlow: 'upfront', serviceId },
    });
    expect(x402Unavailable(cfg, svc)).toBeNull();
    expect(x402Unavailable(cfg, { ...svc, active: false })).toMatch(/paused/);
    expect(x402Unavailable(cfg, { ...svc, modes: 2 })).toMatch(/escrow/);
    expect(x402Unavailable(cfg, { ...svc, token: other })).toMatch(/token/);
  });
  it('the typed data has the EIP-3009 TransferWithAuthorization type hash', () => {
    const typehash = keccak256(
      toBytes(
        'TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)',
      ),
    );
    const struct = hashStruct({
      types: TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: 'TransferWithAuthorization',
      data: auth,
    });
    const t = (type: string) => ({ type });
    expect(struct).toBe(
      keccak256(
        encodeAbiParameters(
          [t('bytes32'), t('address'), t('address'), t('uint256'), t('uint256'), t('uint256'), t('bytes32')],
          [typehash, auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce],
        ),
      ),
    );
  });
});

describe('wire', () => {
  it('headers round-trip UTF-8 and refuse junk and oversized values', () => {
    expect(x402Decode(x402Encode({ a: 'é', n: 1 }))).toEqual({ a: 'é', n: 1 });
    expect(reason(() => x402Decode('%%%'))).toBe('invalid_payload');
    expect(reason(() => x402Decode(btoa('not json')))).toBe('invalid_payload');
    expect(reason(() => x402Decode('A'.repeat(20_000)))).toBe('invalid_payload');
  });

  it('parses a standard payload, normalised', async () => {
    const p = parseX402Payment(await payload());
    expect(p.authorization).toEqual(auth);
    expect(p.serviceId).toBe(serviceId);
    expect(x402Key(p.authorization)).toBe(`${auth.from}:${auth.nonce}`);
    await expect(checkX402Signature(cfg, p)).resolves.toBeUndefined();
  });

  it('refuses malformed payloads', async () => {
    const good = await payload();
    const alter = (f: (p: typeof good) => unknown) => {
      const p = structuredClone(good);
      f(p);
      return reason(() => parseX402Payment(p));
    };
    expect(reason(() => parseX402Payment(null))).toBe('invalid_payload');
    expect(alter((p) => (p.x402Version = 1))).toBe('invalid_x402_version');
    expect(alter((p) => delete (p as Partial<typeof p>).payload)).toBe('invalid_payload');
    expect(alter((p) => (p.payload.signature = '0x1234'))).toBe('invalid_exact_evm_payload_signature');
    expect(alter((p) => (p.payload.authorization.from = 'me'))).toBe('invalid_payload');
    expect(alter((p) => (p.payload.authorization.value = '-1'))).toBe('invalid_payload');
    expect(alter((p) => (p.payload.authorization.value = '5e4'))).toBe('invalid_payload');
    expect(alter((p) => (p.payload.authorization.nonce = '0x00'))).toBe('invalid_payload');
    expect(alter((p) => (p.accepted.scheme = 'upto'))).toBe('unsupported_scheme');
  });

  it('refuses malformed requirements', () => {
    const bad = (o: Record<string, unknown>) => reason(() => parseX402Requirements({ ...req, ...o }));
    expect(reason(() => parseX402Requirements([]))).toBe('invalid_payment_requirements');
    for (const o of [
      { network: 1 },
      { amount: 50_000 },
      { asset: 'USD' },
      { payTo: 'merchant' },
      { maxTimeoutSeconds: '60' },
      { extra: {} },
      { extra: { serviceId, assetTransferMethod: 'permit2' } },
    ])
      expect(bad(o)).toBe('invalid_payment_requirements');
    expect(bad({})).toBeNull();
  });
});

describe('checks', () => {
  it('terms: network, asset, service, payTo and the exact amount, on both requirements and payload', async () => {
    const p = parseX402Payment(await payload());
    const ask = { ...req, serviceId };
    const check = (pp = p, r: typeof ask = ask) => reason(() => checkX402Terms(cfg, pp, r));
    expect(check()).toBeNull();
    expect(check(p, { ...ask, network: 'eip155:1' })).toBe('invalid_network');
    expect(check({ ...p, accepted: { ...p.accepted, network: 'eip155:1' } })).toBe('invalid_network');
    expect(check(p, { ...ask, asset: other })).toBe('invalid_payment_requirements');
    expect(check(p, { ...ask, serviceId: `0x${'cd'.repeat(32)}` })).toBe('invalid_payment_requirements');
    expect(check(p, { ...ask, payTo: other })).toBe('invalid_exact_evm_payload_recipient_mismatch');
    expect(check(p, { ...ask, amount: '50001' })).toBe('invalid_exact_evm_payload_authorization_value_mismatch');
  });

  it('service: the chain decides price and payTo', () => {
    const check = (s: Partial<X402Service>) => reason(() => checkX402Service(cfg, auth, { ...svc, ...s }));
    expect(check({})).toBeNull();
    expect(check({ active: false })).toBe('chainpe_service_unavailable');
    expect(check({ payTo: other })).toBe('invalid_exact_evm_payload_recipient_mismatch');
    expect(check({ price: 49_999n })).toBe('invalid_exact_evm_payload_authorization_value_mismatch');
    expect(check({ price: 50_001n })).toBe('invalid_exact_evm_payload_authorization_value_mismatch');
  });

  it('window boundaries', () => {
    const at = (now: bigint, a: Partial<X402Authorization> = {}) =>
      reason(() => checkX402Window({ ...auth, ...a }, now));
    expect(at(1_000n)).toBe('invalid_exact_evm_payload_authorization_valid_after'); // the token needs now > validAfter
    expect(at(1_001n)).toBeNull();
    expect(at(1_970n)).toBeNull();
    expect(at(1_971n)).toBe('invalid_exact_evm_payload_authorization_valid_before');
    expect(at(2_000n)).toBe('invalid_exact_evm_payload_authorization_valid_before');
    expect(at(1_500n, { validBefore: 1_500n + 3_601n })).toBe('invalid_exact_evm_payload_authorization_valid_before');
  });

  it('signature: another signer or garbage', async () => {
    const p = parseX402Payment(await payload());
    await expect(checkX402Signature(cfg, { ...p, authorization: { ...auth, value: 1n } })).rejects.toThrow(/signed/);
    await expect(checkX402Signature(cfg, { ...p, signature: `0x${'ff'.repeat(65)}` })).rejects.toThrow(X402Error);
  });
});

describe('chain proof', () => {
  const log = (eventName: 'AuthorizationUsed' | 'Transfer', args: object, data: `0x${string}`, logIndex: number) =>
    ({
      address: TOKEN,
      topics: encodeEventTopics({ abi: eip3009Abi, eventName, args } as never),
      data,
      logIndex,
      transactionHash: `0x${'aa'.repeat(32)}`,
    }) as unknown as Log;
  const used = (nonce = auth.nonce, i = 0) => log('AuthorizationUsed', { authorizer: auth.from, nonce }, '0x', i);
  const transfer = (to: Address, value: bigint, i = 1) =>
    log('Transfer', { from: auth.from, to }, encodeAbiParameters([{ type: 'uint256' }], [value]), i);

  it('needs AuthorizationUsed directly followed by the exact Transfer, from the token', () => {
    expect(logsProveTransfer([used(), transfer(payTo, 50_000n)], TOKEN, auth)).toBe(true);
    expect(logsProveTransfer([used(), transfer(other, 50_000n)], TOKEN, auth)).toBe(false);
    expect(logsProveTransfer([used(), transfer(payTo, 49_999n)], TOKEN, auth)).toBe(false);
    expect(logsProveTransfer([transfer(payTo, 50_000n)], TOKEN, auth)).toBe(false);
    expect(logsProveTransfer([used(serviceId), transfer(payTo, 50_000n)], TOKEN, auth)).toBe(false);
    // the nonce paid somebody else; an unrelated transfer to payTo is in the same transaction
    expect(logsProveTransfer([used(), transfer(other, 1n), transfer(payTo, 50_000n, 2)], TOKEN, auth)).toBe(false);
    const fake = [used(), transfer(payTo, 50_000n)].map((l) => ({ ...l, address: other }));
    expect(logsProveTransfer(fake, TOKEN, auth)).toBe(false);
  });

  const chain = (
    o: {
      status?: string;
      logs?: Log[];
      found?: Log[];
      head?: bigint;
      canonical?: boolean;
      /** authorizationState now, and at an older block */
      used?: [boolean, boolean | 'error'];
      balance?: bigint;
      now?: bigint;
      receipt?: boolean;
    } = {},
  ) =>
    ({
      readContract: async (c: { functionName: string; blockNumber?: bigint }) => {
        if (c.functionName === 'balanceOf') return o.balance ?? 50_000n;
        const [now, before] = o.used ?? [true, true];
        if (c.blockNumber === undefined) return now;
        if (before === 'error') throw new Error('missing trie node');
        return before;
      },
      getBlockNumber: async () => o.head ?? 5_000n,
      getLogs: async () => o.found ?? [used()],
      getTransactionReceipt: async () => {
        if (o.receipt === false) throw new TransactionReceiptNotFoundError({ hash: '0x' });
        return {
          status: o.status ?? 'success',
          logs: o.logs ?? [used(), transfer(payTo, 50_000n)],
          transactionHash: `0x${'aa'.repeat(32)}`,
          blockNumber: 4_998n,
          blockHash: '0xb1',
        };
      },
      getBlock: async () => ({ hash: (o.canonical ?? true) ? '0xb1' : '0xb2', timestamp: o.now ?? 1_500n }),
    }) as never;

  it('authorizationFate: settled, spent only when that is final, unsure before', async () => {
    const fate = async (o: Parameters<typeof chain>[0]) => (await authorizationFate(chain(o), cfg, auth)).state;
    expect(await fate({ used: [false, false] })).toBe('unused');
    expect(await authorizationFate(chain(), cfg, auth)).toMatchObject({ state: 'settled', blockNumber: 4_998n });
    const elsewhere = [used(), transfer(other, 50_000n)];
    expect(await fate({ logs: elsewhere })).toBe('spent'); // 3 confirmations
    expect(await fate({ logs: elsewhere, head: 4_999n })).toBe('unsure');
    expect(await fate({ receipt: false })).toBe('unsure');
    // used, no log (cancelled, or the node's log index is behind): final once it was already used some blocks ago
    expect(await fate({ found: [], used: [true, false] })).toBe('unsure');
    expect(await fate({ found: [], used: [true, 'error'] })).toBe('unsure');
    expect(await fate({ found: [], head: 5n })).toBe('unsure');
    expect(await fate({ found: [] })).toBe('spent');
  });

  it('checkX402Payable: an unused one needs window and balance; a settled one is good until the redeem window is over', async () => {
    const check = async (o: Parameters<typeof chain>[0]) => {
      try {
        return (await checkX402Payable(chain(o), cfg, auth)).state;
      } catch (e) {
        return (e as X402Error).reason;
      }
    };
    const unused = { used: [false, false] as [boolean, boolean] };
    expect(await check(unused)).toBe('unused');
    expect(await check({ ...unused, balance: 49_999n })).toBe('insufficient_funds');
    expect(await check({ ...unused, now: 1_980n })).toBe('invalid_exact_evm_payload_authorization_valid_before');
    expect(await check({ now: 2_500n, balance: 0n })).toBe('settled');
    expect(await check({ now: 2_000n + 86_400n })).toBe('settled');
    expect(await check({ now: 2_001n + 86_400n })).toBe('chainpe_redeem_window_over');
    expect(await check({ logs: [used(), transfer(other, 50_000n)] })).toBe('invalid_exact_evm_nonce_already_used');
    expect(await check({ receipt: false })).toBe('unsure');
  });

  it('transferConfirmed: 3 confirmations on the canonical chain', async () => {
    const tx = `0x${'aa'.repeat(32)}` as const;
    expect(await transferConfirmed(chain(), cfg, auth, tx)).toBe(true); // 4998, 4999, 5000
    expect(await transferConfirmed(chain({ head: 4_999n }), cfg, auth, tx)).toBe(false);
    expect(await transferConfirmed(chain({ canonical: false }), cfg, auth, tx)).toBe(false);
    expect(await transferConfirmed(chain({ status: 'reverted' }), cfg, auth, tx)).toBe(false);
  });
});
