/**
 * x402 v2 facilitator (docs/adr/011-x402-v2-facilitator.md). `verifyX402` runs every check of against the chain and writes
 * nothing; `settleX402` queues the authorization for the relayer process (the API holds no key) and waits for the confirmations.
 * Idempotent on (chain, asset, from, nonce): the unique key decides, whatever runs in parallel.
 * The answer "failed" is never given without reading the chain last, and it says so when the authorization can still be used.
 */
import { sql } from 'drizzle-orm';
import { BaseError, HttpRequestError, LimitExceededRpcError, TimeoutError } from 'viem';
import {
  X402Error,
  authorizationFate,
  checkX402Payable,
  checkX402Redeemable,
  checkX402Service,
  checkX402Signature,
  checkX402Terms,
  parseX402Payment,
  parseX402Requirements,
  paymentToken,
  requireContract,
  serviceRegistryAbi,
  transferWithAuthorizationData,
  type AuthorizationFate,
  type X402Payment,
  type X402Reason,
  type X402Service,
  type X402SettleResponse,
} from '@chainpe-aevum/shared';
import type { Ctx } from '../app.ts';
import { ApiError } from '../errors.ts';
import { cs, rows } from '../routes/util.ts';

const POLL_MS = 400;
/** unfinished settlements one payer, and everybody together, can have in the queue */
const MAX_OPEN_PER_PAYER = 3;
const MAX_OPEN = 20;

interface Row {
  id: string;
  service_id: string;
  pay_to: string;
  value_atomic: string;
  status: string;
  tx_hash: string | null;
  last_error_code: string | null;
}

/** A node that does not answer says nothing about the payment: 502, so the caller retries instead of dropping a good payment. */
function rpcFailure(e: unknown): never {
  if (e instanceof X402Error || e instanceof ApiError) throw e;
  throw new ApiError('RPC_ERROR', 'the chain could not be read; try again');
}

/** Parse + everything that needs no chain read: version, terms (network, asset, payTo, amount, service) and the payer's signature. */
export async function parseSettleBody(
  ctx: Ctx,
  body: { paymentPayload: unknown; paymentRequirements: unknown },
): Promise<X402Payment> {
  const p = parseX402Payment(body.paymentPayload);
  checkX402Terms(ctx.cfg, p, parseX402Requirements(body.paymentRequirements));
  await checkX402Signature(ctx.cfg, p);
  return p;
}

async function readService(ctx: Ctx, serviceId: string): Promise<X402Service> {
  return (await ctx.client
    .readContract({
      address: requireContract(ctx.cfg, 'serviceRegistry'),
      abi: serviceRegistryAbi,
      functionName: 'getService',
      args: [serviceId],
    })
    .catch(rpcFailure)) as X402Service;
}

const tryAgain = () =>
  new ApiError('RPC_ERROR', 'the authorization was just used and is not readable yet; send the same payment again');

/** The on-chain checks. `settled` (with its transaction) when the same transfer already happened, whatever is left of its window. */
export async function checkOnChain(
  ctx: Ctx,
  p: X402Payment,
): Promise<Extract<AuthorizationFate, { state: 'settled' | 'unused' }>> {
  const a = p.authorization;
  const [service, fate] = await Promise.all([
    readService(ctx, p.serviceId),
    checkX402Payable(ctx.client, ctx.cfg, a).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    ),
  ]);
  checkX402Service(ctx.cfg, a, service);
  if ('error' in fate) rpcFailure(fate.error);
  if (fate.value.state === 'settled') return fate.value;
  if (fate.value.state !== 'unused') throw tryAgain();
  try {
    await ctx.client.call({ to: paymentToken(ctx.cfg).address, data: transferWithAuthorizationData(a, p.signature) });
  } catch (e) {
    const outage = [HttpRequestError, TimeoutError, LimitExceededRpcError];
    if (e instanceof BaseError && e.walk((x) => outage.some((t) => x instanceof t))) rpcFailure(e);
    throw new X402Error('invalid_exact_evm_transaction_simulation_failed', 'the token would refuse this transfer');
  }
  return fate.value;
}

export async function verifyX402(ctx: Ctx, body: { paymentPayload: unknown; paymentRequirements: unknown }) {
  const p = await parseSettleBody(ctx, body);
  if ((await checkOnChain(ctx, p)).state === 'settled')
    throw new X402Error('invalid_exact_evm_nonce_already_used', 'this authorization is already settled; call settle');
  return { isValid: true, payer: cs(p.authorization.from)! };
}

async function relayerReady(ctx: Ctx): Promise<void> {
  const [rel] = await rows<{ paused: boolean; fresh: boolean }>(
    ctx,
    sql`SELECT paused, heartbeat_at > now() - interval '2 minutes' AS fresh FROM relayer_state
        WHERE chain_id = ${ctx.cfg.chainId} ORDER BY heartbeat_at DESC LIMIT 1`,
  );
  if (!rel?.fresh) throw new ApiError('RELAYER_UNAVAILABLE', 'the relayer is not running; nothing was sent');
  if (rel.paused) throw new ApiError('RELAYER_OUT_OF_GAS', 'the relayer is paused (out of gas); nothing was sent');
}

/**
 * Queue a payment for the relayer, or record one that is already on chain. One transaction under one lock, so parallel requests cannot
 * pass the same limits together. The limits count gas we may pay: transactions signed in the last 24 h plus those still queued.
 */
async function enqueue(ctx: Ctx, p: X402Payment, fate: Extract<AuthorizationFate, { state: 'settled' | 'unused' }>) {
  const a = p.authorization;
  const asset = paymentToken(ctx.cfg).address.toLowerCase();
  const env = (v: string | undefined, d: string) => parseInt(v ?? d, 10);
  await ctx.db.transaction(async (q) => {
    await q.execute(sql`SELECT pg_advisory_xact_lock(402, ${ctx.cfg.chainId})`);
    if (fate.state === 'unused') {
      const live = (
        await q.execute(sql`
          SELECT 1 FROM x402_settlements WHERE chain_id = ${ctx.cfg.chainId} AND asset = ${asset} AND from_address = ${a.from}
            AND nonce = ${a.nonce} AND status <> 'failed'`)
      ).rows;
      if (live.length > 0) return;
      const used = (
        await q.execute(sql`
          WITH r AS (
            SELECT from_address, pay_to, status IN ('signed','submitted','included') AS open,
              submit_attempts + (status = 'signed')::int AS txs
            FROM x402_settlements WHERE chain_id = ${ctx.cfg.chainId} AND updated_at > now() - interval '24 hours')
          SELECT coalesce(sum(txs), 0)::int AS all_txs,
            coalesce(sum(txs) FILTER (WHERE from_address = ${a.from}), 0)::int AS payer_txs,
            coalesce(sum(txs) FILTER (WHERE pay_to = ${a.to}), 0)::int AS payee_txs,
            (count(*) FILTER (WHERE open))::int AS all_open,
            (count(*) FILTER (WHERE open AND from_address = ${a.from}))::int AS payer_open
          FROM r`)
      ).rows[0] as Record<'all_txs' | 'payer_txs' | 'payee_txs' | 'all_open' | 'payer_open', number>;
      const limits: Array<[boolean, string]> = [
        [used.payer_open >= MAX_OPEN_PER_PAYER, 'this payer has too many unfinished settlements'],
        [used.all_open >= MAX_OPEN, 'the settlement queue is full'],
        [used.payer_txs >= env(ctx.env.X402_DAILY_PER_PAYER, '50'), 'this payer reached its daily settlement limit'],
        [used.payee_txs >= env(ctx.env.X402_DAILY_PER_PAYEE, '100'), 'this seller reached its daily settlement limit'],
        [
          used.all_txs >= env(ctx.env.X402_DAILY_SETTLEMENTS, '500'),
          'the facilitator reached its daily settlement limit',
        ],
      ];
      const hit = limits.find(([over]) => over);
      if (hit) throw new ApiError('RATE_LIMITED', `${hit[1]}; nothing was sent`);
    }
    const status = fate.state === 'settled' ? 'included' : 'signed';
    const tx = fate.state === 'settled' ? fate.txHash : null;
    const block = fate.state === 'settled' ? fate.blockNumber.toString() : null;
    // a failed settlement may be tried again (checkOnChain just looked); any other existing row wins
    await q.execute(sql`
      INSERT INTO x402_settlements (chain_id, asset, from_address, nonce, service_id, pay_to, value_atomic, valid_after, valid_before,
        signature, status, tx_hash, block_number)
      VALUES (${ctx.cfg.chainId}, ${asset}, ${a.from}, ${a.nonce}, ${p.serviceId}, ${a.to}, ${a.value.toString()}::numeric,
        ${a.validAfter.toString()}::numeric, ${a.validBefore.toString()}::numeric, ${p.signature}, ${status}, ${tx}, ${block}::bigint)
      ON CONFLICT (chain_id, asset, from_address, nonce) DO UPDATE SET status = EXCLUDED.status, service_id = EXCLUDED.service_id,
        pay_to = EXCLUDED.pay_to, value_atomic = EXCLUDED.value_atomic, valid_after = EXCLUDED.valid_after,
        valid_before = EXCLUDED.valid_before, signature = EXCLUDED.signature, tx_hash = EXCLUDED.tx_hash,
        block_number = EXCLUDED.block_number, tx_nonce = NULL, raw_tx = NULL, tx_fees = NULL, last_error_code = NULL, last_error = NULL,
        updated_at = now()
      WHERE x402_settlements.status = 'failed'`);
    await q.execute(sql`SELECT pg_notify('relayer_intents', 'x402')`);
  });
}

const REASON_OF: Record<string, X402Reason> = {
  AUTHORIZATION_USED: 'invalid_exact_evm_nonce_already_used',
  INSUFFICIENT_BALANCE: 'insufficient_funds',
  INVALID_SIGNATURE: 'invalid_exact_evm_payload_signature',
  INTENT_EXPIRED: 'invalid_exact_evm_payload_authorization_valid_before',
  SERVICE_CHANGED: 'chainpe_service_unavailable',
  REVERTED: 'invalid_transaction_state',
  SETTLE_TIMEOUT: 'unexpected_settle_error',
};

/**
 * Settle one checked payment (from `parseSettleBody`). Never reports success before the network's confirmations. `deadline` (ms) is
 * counted from the start of the HTTP request: the caller still has to serve its own client.
 */
export async function settleX402(ctx: Ctx, p: X402Payment, deadline: number): Promise<X402SettleResponse> {
  const a = p.authorization;
  const asset = paymentToken(ctx.cfg).address.toLowerCase();
  const key = sql`chain_id = ${ctx.cfg.chainId} AND asset = ${asset} AND from_address = ${a.from} AND nonce = ${a.nonce}`;
  const read = async () =>
    (
      await rows<Row>(
        ctx,
        sql`SELECT id, service_id, pay_to, value_atomic::text, status, tx_hash, last_error_code FROM x402_settlements WHERE ${key}`,
      )
    )[0];
  let row = await read();
  if (!row || row.status === 'failed') {
    const fate = await checkOnChain(ctx, p);
    if (fate.state === 'unused') await relayerReady(ctx);
    await enqueue(ctx, p, fate);
    row = await read();
  }
  if (row!.service_id !== p.serviceId || row!.pay_to.toLowerCase() !== a.to || BigInt(row!.value_atomic) !== a.value)
    throw new X402Error('invalid_exact_evm_nonce_already_used', 'this authorization already paid for another service');

  while (!['confirmed', 'failed'].includes(row!.status) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    row = await read();
  }
  if (row!.status === 'signed') {
    // no transaction of ours exists (the relayer commits `submitted` before it sends): withdraw it, so none will
    await ctx.db.execute(sql`
      UPDATE x402_settlements SET status = 'failed', last_error_code = 'SETTLE_TIMEOUT', updated_at = now()
      WHERE ${key} AND status = 'signed'`);
    row = await read();
  }
  const now = (await ctx.client.getBlock({ blockTag: 'latest' }).catch(rpcFailure)).timestamp;
  const base = { payer: cs(a.from)!, network: ctx.cfg.caip2 };
  const pending = (transaction: string): X402SettleResponse => ({
    success: false,
    ...base,
    transaction,
    errorReason: 'settlement_pending',
    errorMessage: 'sent but not confirmed yet: send the same payment again to get the result, do not sign a new one',
  });
  if (row!.status === 'confirmed') {
    checkX402Redeemable(a, now);
    return { success: true, ...base, transaction: row!.tx_hash!, amount: a.value.toString() };
  }
  if (row!.status !== 'failed') return pending(row!.tx_hash ?? '');

  // "failed" is a statement about the chain, so look at it last
  const fate = await authorizationFate(ctx.client, ctx.cfg, a).catch(rpcFailure);
  if (fate.state === 'settled') {
    await enqueue(ctx, p, fate);
    return pending(fate.txHash);
  }
  if (fate.state === 'unsure') throw tryAgain();
  const usable = fate.state === 'unused' && now < a.validBefore;
  const code = row!.last_error_code ?? 'unknown';
  return {
    success: false,
    ...base,
    transaction: '',
    errorReason: REASON_OF[code] ?? 'invalid_transaction_state',
    errorMessage: usable
      ? `this facilitator did not make the transfer (${code}); the authorization stays valid until ${a.validBefore}: send the same payment again instead of signing a new one`
      : `the transfer was not made (${code})`,
  };
}
