/**
 * evidence helper: one payment to a ChainPe endpoint with the off-the-shelf x402 client (`@x402/fetch`), no ChainPe payment code.
 * MOVES MONEY: run it only when the operator asked for it. The key stays in a Foundry keystore: `cast wallet sign` signs, this process
 * never sees it. Without --yes it prints the offer and signs nothing.
 *
 *   npx tsx scripts/x402-pay.ts <url> --account <keystore name> --password-file <file> --max 0.005 [--body '{"…"}'] [--yes]
 */
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { ExactEvmScheme } from '@x402/evm';
import { decodePaymentResponseHeader, wrapFetchWithPaymentFromConfig } from '@x402/fetch';
import {
  getNetwork,
  explorerLink,
  fromAtomic,
  toAtomic,
  x402Decode,
  type X402PaymentRequired,
} from '@chainpe-aevum/shared';

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    account: { type: 'string' },
    'password-file': { type: 'string' },
    max: { type: 'string' },
    body: { type: 'string', default: '{}' },
    yes: { type: 'boolean', default: false },
  },
});
const url = positionals[0];
if (!url || !o.account || !o['password-file'] || !o.max)
  throw new Error(
    'usage: x402-pay.ts <url> --account <name> --password-file <file> --max <tUSD8> [--body <json>] [--yes]',
  );
const cfg = getNetwork(process.env.CHAINPE_NETWORK ?? 'aevum-testnet');
const max = toAtomic(o.max);
const wallet = ['--account', o.account, '--password-file', o['password-file']];
const cast = (...args: string[]) => execFileSync('cast', ['wallet', ...args], { encoding: 'utf8' }).trim();

const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: o.body };
const unpaid = await fetch(url, init);
const header = unpaid.headers.get('PAYMENT-REQUIRED');
if (unpaid.status !== 402 || !header) throw new Error(`no x402 offer at ${url} (HTTP ${unpaid.status})`);
const offer = (x402Decode(header) as X402PaymentRequired).accepts[0]!;
console.log(`offer: ${fromAtomic(BigInt(offer.amount))} tUSD8 to ${offer.payTo} on ${offer.network}`);
if (offer.network !== cfg.caip2 || BigInt(offer.amount) > max) throw new Error(`not ${cfg.caip2}, or above --max`);
if (!o.yes) {
  console.log('dry run: nothing signed. Add --yes to pay.');
  process.exit(0);
}

const address = cast('address', ...wallet) as `0x${string}`;
const signer = {
  address,
  signTypedData: async (t: { domain: object; types: object; primaryType: string; message: object }) => {
    const types = {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
      ...t.types,
    };
    const json = JSON.stringify({ ...t, types }, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    return cast('sign', '--data', json, ...wallet) as `0x${string}`;
  },
};
// remember the signed request, so a pending settlement can be asked again with the SAME signature (never a new payment)
let signed: Request | undefined;
const recording: typeof fetch = (input, req) => {
  const r = new Request(input, req);
  if (r.headers.has('PAYMENT-SIGNATURE') || r.headers.has('X-PAYMENT')) signed = r.clone();
  return fetch(r);
};
const pay = wrapFetchWithPaymentFromConfig(recording, {
  schemes: [{ network: cfg.caip2, client: new ExactEvmScheme(signer) }],
  spendControls: { allowedAssets: true },
  paymentRequirementsSelector: (_v, accepts) => {
    const a = accepts.find((x) => x.network === cfg.caip2 && BigInt(x.amount) <= max);
    if (!a) throw new Error('the offer changed: above --max or another network');
    return a;
  },
});
let res = await pay(url, init);
let paid = res.headers.get('PAYMENT-RESPONSE');
let settled = paid ? decodePaymentResponseHeader(paid) : null;
// "settlement_pending" (sent, not confirmed yet), or a settle timeout or an unreadable chain where the server says to send the same
// payment again: ask again with the same PAYMENT-SIGNATURE. This signs nothing new, so it can never pay twice.
const SAME_AGAIN = /send the same (payment|PAYMENT-SIGNATURE) again/i;
const askAgain = async (r: Response, s: typeof settled) =>
  s?.errorReason === 'settlement_pending' ||
  SAME_AGAIN.test(s?.errorMessage ?? '') ||
  SAME_AGAIN.test(await r.clone().text());
for (let i = 0; i < 12 && !res.ok && signed && (await askAgain(res, settled)); i++) {
  console.log('confirming on chain… asking again with the same signed payment');
  await new Promise((r) => setTimeout(r, 5000));
  res = await fetch(signed.clone());
  paid = res.headers.get('PAYMENT-RESPONSE');
  settled = paid ? decodePaymentResponseHeader(paid) : null;
}
console.log(`HTTP ${res.status}`, settled ?? '(no PAYMENT-RESPONSE)');
if (settled?.transaction) console.log(explorerLink(cfg, 'tx', settled.transaction));
console.log((await res.text()).slice(0, 2000));
process.exit(res.ok ? 0 : 1);
