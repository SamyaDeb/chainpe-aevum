/**
 * x402 settlements (docs/adr/011-x402-v2-facilitator.md): the API stores a checked EIP-3009 authorization (`signed`), this process
 * submits `transferWithAuthorization` on the token and follows it to `confirmed`. It pays gas only: recipient and amount are what the
 * payer signed.
 *   signed → (re-check nonce, window, service, eth_call) → submitted → included → confirmed, or failed
 *   - the signed transaction, its nonce and hash are committed as `submitted` BEFORE the first broadcast, and broadcast again until it is
 *     mined: `signed` therefore means "no transaction of ours exists", whatever crashed or timed out;
 *   - `failed` is final only when the reason has the network's confirmations and the authorization was read again after it;
 *   - a nonce spent by the same transfer (front-run) is `included` with that transaction; one that disappears (reorg) is settled again;
 *   - a given-up transaction's nonce is filled, so ChainPe payments behind it are never blocked;
 *   - at most two rows per pass, after all ChainPe work, and none while a ChainPe payment waits.
 */
import { sql } from 'drizzle-orm';
import { TransactionReceiptNotFoundError, keccak256, type Hex, type TransactionReceipt } from 'viem';
import {
  X402_MIN_SECONDS_LEFT,
  X402Error,
  authorizationFate,
  checkX402Service,
  logsProveTransfer,
  paymentToken,
  requireContract,
  serviceRegistryAbi,
  toViemChain,
  transferWithAuthorizationData,
  type Address,
  type Hex32,
  type X402Authorization,
  type X402Service,
} from '@chainpe-aevum/shared';
import { PauseQueue, decodeRevert, isInMempool, isNonceTooLow, isOutOfGas, isTransient } from './errors.ts';
import { MAX_BUMPS, Relayer, feesOf, type Fees } from './relayer.ts';

export const X402_ROWS_PER_PASS = 2;
/** transactions signed for one authorization before it is given up (each is gas we may pay) */
const MAX_ATTEMPTS = 8;

interface Row {
  id: string;
  from_address: string;
  nonce: string;
  service_id: string;
  pay_to: string;
  value_atomic: string;
  valid_after: string;
  valid_before: string;
  signature: string;
  status: string;
  tx_hash: string | null;
  tx_nonce: string | number | null;
  raw_tx: string | null;
  tx_sent_at: string | null;
  tx_fees: ({ bumps?: number; gas?: string } & Record<string, string | number>) | null;
  submit_attempts: number;
}

const COLS =
  sql.raw(`id, from_address, nonce, service_id, pay_to, value_atomic::text, valid_after::text, valid_before::text, signature,
  status, tx_hash, tx_nonce, raw_tx, tx_sent_at, tx_fees, submit_attempts`);

const authOf = (i: Row): X402Authorization => ({
  from: i.from_address as Address,
  to: i.pay_to as Address,
  value: BigInt(i.value_atomic),
  validAfter: BigInt(i.valid_after),
  validBefore: BigInt(i.valid_before),
  nonce: i.nonce as Hex32,
});
const nonceOf = (i: Row) => (i.tx_nonce === null ? null : parseInt(String(i.tx_nonce), 10));

const feesJson = (f: Fees, gas: bigint, bumps: number) =>
  JSON.stringify({
    ...Object.fromEntries(Object.entries(f).map(([k, v]) => [k, (v as bigint).toString()])),
    gas: gas.toString(),
    bumps,
  });

type Q = Pick<Relayer['db'], 'execute'>;
const set = (q: Q, id: string, fields: ReturnType<typeof sql>) =>
  q.execute(sql`UPDATE x402_settlements SET ${fields}, updated_at = now() WHERE id = ${id}`);
const failed = (q: Q, id: string, code: string, message: string) =>
  set(q, id, sql`status = 'failed', last_error_code = ${code}, last_error = ${message.slice(0, 300)}`);

/** Stop following our own transaction: whatever it was, its nonce must not stay unmined. */
async function letGo(r: Relayer, i: Row) {
  const nonce = nonceOf(i);
  if (nonce !== null) await r.fillNonce(nonce, feesOf(i.tx_fees));
}

/** null only when the node says the transaction has no receipt; an RPC failure throws (it must not look like a reorg). */
async function receipt(r: Relayer, hash: Hex): Promise<TransactionReceipt | null> {
  try {
    return await r.client.getTransactionReceipt({ hash });
  } catch (e) {
    if (e instanceof TransactionReceiptNotFoundError) return null;
    throw e;
  }
}

/** One pass: at most X402_ROWS_PER_PASS rows (new and in-flight ones share the budget), least recently touched first. */
export async function processX402(r: Relayer): Promise<void> {
  const pick = async (where: ReturnType<typeof sql>) =>
    (
      await r.db.execute(
        sql`SELECT id FROM x402_settlements WHERE chain_id = ${r.cfg.chainId} AND ${where} ORDER BY updated_at LIMIT ${X402_ROWS_PER_PASS}`,
      )
    ).rows as Array<{ id: string }>;
  const queued = r.paused ? [] : (await pick(sql`status = 'signed'`)).map((x) => ({ ...x, fn: submitX402 }));
  const flying = (await pick(sql`status IN ('submitted','included')`)).map((x) => ({ ...x, fn: trackX402 }));
  // one of each when both wait, else two of whichever there is
  const work = [...flying.slice(0, 1), ...queued.slice(0, 1), ...flying.slice(1), ...queued.slice(1)];
  for (const { id, fn } of work.slice(0, X402_ROWS_PER_PASS)) {
    if (await r.chainpeWaiting()) return;
    if (r.paused && fn === submitX402) continue;
    try {
      await fn(r, id);
    } catch (e) {
      // to the back of the line: a row that keeps failing must not stop the others
      await r.db.execute(sql`UPDATE x402_settlements SET updated_at = now() WHERE id = ${id}`);
      r.log.warn({ x402: id, err: e instanceof Error ? e.message.split('\n')[0] : String(e) }, 'x402 pass failed');
    }
  }
}

async function sign(r: Relayer, a: X402Authorization, signature: Hex, gas: bigint, nonce: number, fees: Fees) {
  const raw = await r.wallet.signTransaction({
    account: r.account,
    chain: toViemChain(r.cfg),
    to: paymentToken(r.cfg).address,
    data: transferWithAuthorizationData(a, signature),
    gas,
    nonce,
    ...fees,
  } as Parameters<typeof r.wallet.signTransaction>[0]);
  return { raw: raw as Hex, hash: keccak256(raw as Hex) };
}

/** Send a committed transaction (again). Every outcome is safe: the row already says `submitted`, so `trackX402` follows it up. */
async function broadcast(r: Relayer, id: string, raw: Hex, nonce: number, fees?: Fees): Promise<void> {
  try {
    await r.client.sendRawTransaction({ serializedTransaction: raw });
  } catch (e) {
    if (isInMempool(e) || isNonceTooLow(e)) return; // there already, or the nonce is mined (by it, or trackX402 sees that it is dead)
    if (isOutOfGas(e)) return r.paused ? undefined : r.pause('x402 send: insufficient funds');
    r.log.warn({ x402: id, nonce, err: e instanceof Error ? e.message.split('\n')[0] : String(e) }, 'x402 broadcast');
    if (!isTransient(e)) await r.fillNonce(nonce, fees); // the node refuses this transaction: do not let its nonce block the queue
  }
}

/** Pre-flight, sign, commit, then send one queued authorization. The row is locked, so two passes sign at most one transaction. */
export async function submitX402(
  r: Relayer,
  id: string,
): Promise<'sent' | 'included' | 'failed' | 'skipped' | 'waiting' | 'paused'> {
  let out: { raw: Hex; nonce: number; fees: Fees } | undefined;
  const result = await r.submitTx<'sent' | 'included' | 'failed' | 'skipped' | 'waiting'>(
    async (q) => {
      const i = (
        await q.execute(
          sql`SELECT ${COLS} FROM x402_settlements WHERE id = ${id} AND chain_id = ${r.cfg.chainId} FOR UPDATE SKIP LOCKED`,
        )
      ).rows[0] as unknown as Row | undefined;
      if (!i || i.status !== 'signed') return 'skipped';
      const a = authOf(i);
      const fail = async (code: string, message: string) => {
        await failed(q, id, code, message);
        r.log.warn({ x402: id, code }, 'x402 settlement failed pre-flight');
        return 'failed' as const;
      };
      const fate = await authorizationFate(r.client, r.cfg, a);
      if (fate.state === 'settled') {
        await set(
          q,
          id,
          sql`status = 'included', tx_hash = ${fate.txHash}, tx_nonce = NULL, raw_tx = NULL, block_number = ${fate.blockNumber.toString()}::bigint`,
        );
        return 'included';
      }
      if (fate.state === 'spent')
        return fail('AUTHORIZATION_USED', 'the nonce was spent on another transfer or cancelled');
      if (fate.state === 'unsure') {
        await set(q, id, sql`status = 'signed'`);
        return 'waiting';
      }
      if (i.submit_attempts >= MAX_ATTEMPTS)
        return fail('TOO_MANY_ATTEMPTS', `${i.submit_attempts} transactions were not mined`);
      const now = (await r.client.getBlock({ blockTag: 'latest' })).timestamp;
      if (a.validBefore - now < X402_MIN_SECONDS_LEFT)
        return fail('INTENT_EXPIRED', 'the authorization is (nearly) expired');
      try {
        // no contract checks price and payTo for a plain transfer, so re-read them right before sending
        const s = (await r.client.readContract({
          address: requireContract(r.cfg, 'serviceRegistry'),
          abi: serviceRegistryAbi,
          functionName: 'getService',
          args: [i.service_id],
        })) as X402Service;
        checkX402Service(r.cfg, a, s);
      } catch (e) {
        if (e instanceof X402Error) return fail('SERVICE_CHANGED', e.message);
        throw e;
      }
      const to = paymentToken(r.cfg).address;
      const data = transferWithAuthorizationData(a, i.signature as Hex);
      let gas: bigint;
      try {
        await r.client.call({ account: r.account, to, data });
        gas = ((await r.client.estimateGas({ account: r.account, to, data })) * 120n) / 100n;
      } catch (e) {
        if (isOutOfGas(e)) throw new PauseQueue('x402 estimate: insufficient funds');
        if (isTransient(e)) throw e;
        const d = decodeRevert(e);
        return fail(d.code, d.message);
      }
      const fees = await r.fees();
      const price = 'gasPrice' in fees ? fees.gasPrice : fees.maxFeePerGas;
      const balance = await r.client.getBalance({ address: r.account.address });
      if (balance < gas * price || balance <= r.minGasWei)
        throw new PauseQueue(`balance ${balance} < ${gas * price}`, gas * price);
      let nonce = await r.nonces.reserve(q);
      if (nonce < (await r.minedNonce())) {
        await r.nonces.resync(q); // the DB is behind the chain (a manual send)
        nonce = await r.nonces.reserve(q);
      }
      const { raw, hash } = await sign(r, a, i.signature as Hex, gas, nonce, fees);
      await set(
        q,
        id,
        sql`status = 'submitted', tx_hash = ${hash}, tx_nonce = ${nonce}, raw_tx = ${raw}, tx_sent_at = now(),
          tx_fees = ${feesJson(fees, gas, 0)}::jsonb, submit_attempts = submit_attempts + 1, block_number = NULL,
          last_error_code = NULL, last_error = NULL`,
      );
      out = { raw, nonce, fees };
      return 'sent';
    },
    (code, message) => failed(r.db, id, code, message),
  );
  if (result === 'sent' && out) {
    r.log.info({ x402: id, txHash: keccak256(out.raw), nonce: out.nonce }, 'x402 transfer submitted');
    await broadcast(r, id, out.raw, out.nonce, out.fees);
  }
  return result;
}

/** Receipt → included → confirmed; front-run, reorg, revert, expiry and stuck transactions. */
export async function trackX402(r: Relayer, id: string): Promise<string> {
  const i = (await r.db.execute(sql`SELECT ${COLS} FROM x402_settlements WHERE id = ${id}`)).rows[0] as unknown as
    Row | undefined;
  if (!i?.tx_hash || !['submitted', 'included'].includes(i.status)) return 'skipped';
  const a = authOf(i);
  const token = paymentToken(r.cfg).address;
  const keep = async (status = i.status) => {
    await set(r.db, id, sql`status = ${status}`);
    return status;
  };
  const giveUp = async (code: string, message: string) => {
    await letGo(r, i);
    await failed(r.db, id, code, message);
    return 'failed';
  };
  const deep = async (rc: TransactionReceipt) =>
    (await r.client.getBlockNumber({ cacheTime: 0 })) - rc.blockNumber + 1n >= BigInt(r.cfg.confirmations) &&
    (await r.client.getBlock({ blockNumber: rc.blockNumber })).hash === rc.blockHash;

  const rc = await receipt(r, i.tx_hash as Hex);
  if (rc?.status === 'success' && logsProveTransfer(rc.logs, token, a)) {
    const status = (await deep(rc)) ? 'confirmed' : 'included';
    await set(r.db, id, sql`status = ${status}, block_number = ${rc.blockNumber.toString()}::bigint`);
    return status;
  }
  // no (good) receipt for the hash we follow: another transaction may have used the authorization, or it fell out of the chain
  const fate = await authorizationFate(r.client, r.cfg, a);
  if (fate.state === 'settled') {
    await letGo(r, i);
    await set(
      r.db,
      id,
      sql`status = 'included', tx_hash = ${fate.txHash}, tx_nonce = NULL, raw_tx = NULL, block_number = ${fate.blockNumber.toString()}::bigint`,
    );
    return 'included';
  }
  if (fate.state === 'spent')
    return giveUp('AUTHORIZATION_USED', 'the nonce was spent on another transfer or cancelled');
  if (fate.state === 'unsure') return keep();
  if (rc) return (await deep(rc)) ? giveUp('REVERTED', 'the transfer reverted on chain') : keep('submitted');
  const nonce = nonceOf(i);
  if (nonce === null || !i.raw_tx) {
    // a front-runner's transaction was reorged out: settle it ourselves (the pre-flight runs again)
    await set(r.db, id, sql`status = 'signed', tx_hash = NULL, tx_nonce = NULL, block_number = NULL`);
    return 'signed';
  }
  if (await r.expiredForGood(a.validBefore)) {
    // read again after the expiry is final: only now can nothing spend it any more
    if ((await authorizationFate(r.client, r.cfg, a)).state !== 'unused') return keep();
    return giveUp('INTENT_EXPIRED', 'not mined before validBefore: it can no longer move money');
  }
  if ((await r.client.getBlock({ blockTag: 'latest' })).timestamp >= a.validBefore) return keep('submitted'); // not final yet
  if ((await r.minedNonce()) > nonce && !(await receipt(r, i.tx_hash as Hex))) {
    // the nonce went to another transaction: this one is dead, sign a new one
    await set(
      r.db,
      id,
      sql`status = 'signed', tx_hash = NULL, tx_nonce = NULL, raw_tx = NULL, tx_fees = NULL, block_number = NULL`,
    );
    return 'signed';
  }
  const bumps = i.tx_fees?.bumps ?? 0;
  if (Date.now() - new Date(i.tx_sent_at!).getTime() < r.stuckAfterMs || bumps >= MAX_BUMPS) {
    await broadcast(r, id, i.raw_tx as Hex, nonce, feesOf(i.tx_fees)); // idempotent: lost, reorged out, or never sent
    return keep('submitted');
  }
  const fees = Relayer.bump(feesOf(i.tx_fees)!);
  const gas = BigInt(i.tx_fees!.gas!);
  const next = await sign(r, a, i.signature as Hex, gas, nonce, fees);
  await set(
    r.db,
    id,
    sql`status = 'submitted', tx_hash = ${next.hash}, raw_tx = ${next.raw}, tx_sent_at = now(), submit_attempts = submit_attempts + 1,
      tx_fees = ${feesJson(fees, gas, bumps + 1)}::jsonb, block_number = NULL`,
  );
  await broadcast(r, id, next.raw, nonce, fees);
  r.log.warn({ x402: id, txHash: next.hash, bump: bumps + 1 }, 'stuck x402 transfer re-sent with +20 % fees');
  return 'bumped';
}
