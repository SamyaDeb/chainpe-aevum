/**
 * services/relayer: the only hot key; it pays gas and submits what users signed, nothing else.
 *   1. pull `payment_intents` with status `signed` (SKIP LOCKED; NOTIFY relayer_intents + a poll);
 *   2. pre-flight: ≥ 30 s left, on-chain idempotency (already settled/funded → included, no tx), eth_call of the exact tx; a revert is
 *      decoded → `failed` + `last_error_code`, nothing is sent;
 *   3. settleWithAuthorization / fundWithAuthorization, or PaymentPolicy.pay for vault intents (pre-flight adds previewPay, policy.ts);
 *      type-2 fees (maxFee = 2·baseFee + priority) or legacy (RELAYER_TX_TYPE);
 *   4. nonce from the DB nonce manager under a row lock; stuck tx (not mined after stuckAfterMs) → same nonce, fees + 20 %, max 3 bumps;
 *   5. receipts → `included` (the indexer promotes to `confirmed`; the relayer does it itself if the indexer lags);
 *   6. out of gas → pause (relayer_state.paused, API answers 503 RELAYER_OUT_OF_GAS), resume when funded;
 *   7. session-signed consumer actions (consumer_actions: confirmEscrow / disputeEscrow / confirmDirect, M5) with the same pre-flight.
 *      A reservation never outlives a transaction that was not sent (it rolls back), and a nonce whose transaction vanished is filled
 *      with a 0-value self-transfer (`fillNonce`, `healNonces`): one hole would freeze every later payment;
 * 8. x402 settlements (x402.ts): plain EIP-3009 transfers to a service's payTo, queued by POST /v1/x402/settle.
 */
import { sql } from 'drizzle-orm';
import {
  createWalletClient,
  encodeFunctionData,
  http,
  type Account,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import type { Db } from '@chainpe-aevum/db';
import {
  MODE,
  agentPaymentEscrowAbi,
  chainPePaymentAbi,
  requireContract,
  toViemChain,
  type Address,
  type Hex32,
  type NetworkConfig,
  type PaymentIntent,
} from '@chainpe-aevum/shared';
import { PauseQueue, RefuseRow, decodeRevert, isNonceTooLow, isOutOfGas, isTransient } from './errors.ts';
import { NonceManager } from './nonces.ts';
import { processX402 } from './x402.ts';
import { consumerActionData, policyPayData, previewPay, type ConsumerActionKind } from './policy.ts';

export const MIN_SECONDS_LEFT = 30n;
export const MAX_BUMPS = 3;
export const BUMP_PERCENT = 120n;

export interface Logger {
  info(o: Record<string, unknown>, m?: string): void;
  warn(o: Record<string, unknown>, m?: string): void;
  error(o: Record<string, unknown>, m?: string): void;
}
const quiet: Logger = { info() {}, warn() {}, error() {} };

export interface RelayerOptions {
  db: Db;
  cfg: NetworkConfig;
  client: PublicClient;
  /** viem LocalAccount from RELAYER_PRIVATE_KEY (never logged) */
  account: Account;
  txType?: 'eip1559' | 'legacy';
  stuckAfterMs?: number;
  /** pause threshold: below this the queue pauses (wei). Default: enough for one 600k-gas tx. */
  minGasWei?: bigint;
  /** alert threshold (RELAYER_MIN_GAS_BALANCE, wei) */
  alertGasWei?: bigint;
  /** X402_ENABLED: settle x402 payments. Off: `x402_settlements` is ignored. */
  x402?: boolean;
  logger?: Logger;
}

interface IntentRow {
  id: string;
  intent_hash: string;
  request_id: string;
  target: string;
  via_policy: boolean;
  intent: Record<string, string | number>;
  status: string;
  token_signature: string | null;
  session_key: string | null;
  session_signature: string | null;
  owner_signature: string | null;
  spend_deadline: string | null;
  tx_hash: string | null;
  tx_nonce: number | string | null;
  tx_sent_at: string | null;
  tx_fees: {
    maxFeePerGas?: string;
    maxPriorityFeePerGas?: string;
    gasPrice?: string;
    gas?: string;
    bumps?: number;
  } | null;
  submit_attempts: number;
}

export function intentFromRow(j: Record<string, string | number>): PaymentIntent {
  return {
    requestId: String(j.requestId) as Hex32,
    payerAgentId: BigInt(String(j.payerAgentId)),
    payeeAgentId: BigInt(String(j.payeeAgentId)),
    serviceId: String(j.serviceId) as Hex32,
    payer: String(j.payer) as Address,
    payTo: String(j.payTo) as Address,
    amount: BigInt(String(j.amount)),
    mode: String(j.mode) === '1' ? MODE.ESCROW : MODE.DIRECT,
    validAfter: BigInt(String(j.validAfter)),
    validBefore: BigInt(String(j.validBefore)),
    salt: String(j.salt) as Hex32,
  };
}

export type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | { gasPrice: bigint };

/** the fees of the last send, as stored in `tx_fees` */
export function feesOf(f: Record<string, unknown> | null): Fees | undefined {
  if (f?.gasPrice) return { gasPrice: BigInt(String(f.gasPrice)) };
  if (!f?.maxFeePerGas) return undefined;
  return {
    maxFeePerGas: BigInt(String(f.maxFeePerGas)),
    maxPriorityFeePerGas: BigInt(String(f.maxPriorityFeePerGas)),
  };
}

export class Relayer {
  readonly db: Db;
  readonly cfg: NetworkConfig;
  readonly client: PublicClient;
  readonly wallet: WalletClient;
  readonly account: Account;
  readonly nonces: NonceManager;
  readonly txType: 'eip1559' | 'legacy';
  readonly stuckAfterMs: number;
  readonly minGasWei: bigint;
  readonly alertGasWei: bigint;
  readonly x402: boolean;
  readonly log: Logger;
  paused = false;
  /** the unmined, unowned nonce `healNonces` is watching */
  private hole = { nonce: -1, since: 0, tries: 0 };
  /** wei needed to resume after an out-of-gas pause (the cost that failed, at least minGasWei) */
  private resumeAtWei = 0n;

  constructor(o: RelayerOptions) {
    this.db = o.db;
    this.cfg = o.cfg;
    this.client = o.client;
    this.account = o.account;
    this.wallet = createWalletClient({ account: o.account, chain: toViemChain(o.cfg), transport: http(o.cfg.rpcUrl) });
    this.txType = o.txType ?? 'eip1559';
    this.stuckAfterMs = o.stuckAfterMs ?? 30_000;
    this.minGasWei = o.minGasWei ?? 0n;
    this.alertGasWei = o.alertGasWei ?? 2n * 10n ** 18n;
    this.x402 = o.x402 ?? false;
    this.log = o.logger ?? quiet;
    this.nonces = new NonceManager(o.cfg.chainId, o.account.address, async () =>
      this.client.getTransactionCount({ address: o.account.address, blockTag: 'pending' }),
    );
  }

  async fees(): Promise<Fees> {
    if (this.txType === 'legacy') return { gasPrice: await this.client.getGasPrice() };
    const block = await this.client.getBlock({ blockTag: 'latest' });
    const base = block.baseFeePerGas ?? (await this.client.getGasPrice());
    let priority: bigint;
    try {
      priority = await this.client.estimateMaxPriorityFeePerGas();
    } catch {
      priority = 1_000_000_000n;
    }
    return { maxFeePerGas: 2n * base + priority, maxPriorityFeePerGas: priority };
  }

  static bump(f: Fees): Fees {
    return 'gasPrice' in f
      ? { gasPrice: (f.gasPrice * BUMP_PERCENT) / 100n + 1n }
      : {
          maxFeePerGas: (f.maxFeePerGas * BUMP_PERCENT) / 100n + 1n,
          maxPriorityFeePerGas: (f.maxPriorityFeePerGas * BUMP_PERCENT) / 100n + 1n,
        };
  }

  private callData(i: IntentRow): { to: Address; data: Hex } {
    const intent = intentFromRow(i.intent);
    if (i.via_policy) {
      return policyPayData(this.cfg, {
        intent,
        sessionKey: i.session_key as Address,
        deadline: BigInt(i.spend_deadline!),
        sessionSignature: i.session_signature as Hex,
        ownerSignature: (i.owner_signature ?? '0x') as Hex,
      });
    }
    const sig = i.token_signature as Hex;
    if (intent.mode === MODE.DIRECT) {
      return {
        to: requireContract(this.cfg, 'chainPePayment'),
        data: encodeFunctionData({
          abi: chainPePaymentAbi,
          functionName: 'settleWithAuthorization',
          args: [intent, sig],
        }),
      };
    }
    return {
      to: requireContract(this.cfg, 'agentPaymentEscrow'),
      data: encodeFunctionData({
        abi: agentPaymentEscrowAbi,
        functionName: 'fundWithAuthorization',
        args: [intent, sig],
      }),
    };
  }

  /** Is this payment already on chain (settled or funded by anyone)? */
  /** the payment that already used this requestId for the same (payer, payerAgentId), or null. The contract would revert
   *  RequestAlreadyPaid; another payer's payment with the same requestId does not count. */
  private async requestPaidBy(i: IntentRow): Promise<Hex32 | null> {
    const intent = intentFromRow(i.intent);
    const direct = intent.mode === MODE.DIRECT;
    const prior = (await this.client.readContract({
      address: requireContract(this.cfg, direct ? 'chainPePayment' : 'agentPaymentEscrow'),
      abi: direct ? chainPePaymentAbi : agentPaymentEscrowAbi,
      functionName: 'paymentOf',
      args: [intent.payer, intent.payerAgentId, intent.requestId],
    })) as Hex32;
    return /^0x0{64}$/.test(prior) ? null : prior;
  }

  private async onChain(i: IntentRow): Promise<boolean> {
    const intent = intentFromRow(i.intent);
    const pid = i.intent_hash as Hex32;
    if (intent.mode === MODE.DIRECT) {
      const r = (await this.client.readContract({
        address: requireContract(this.cfg, 'chainPePayment'),
        abi: chainPePaymentAbi,
        functionName: 'getReceipt',
        args: [pid],
      })) as { status: number };
      return r.status !== 0;
    }
    const e = (await this.client.readContract({
      address: requireContract(this.cfg, 'agentPaymentEscrow'),
      abi: agentPaymentEscrowAbi,
      functionName: 'getEscrow',
      args: [pid],
    })) as { status: number };
    return e.status !== 0;
  }

  private async setIntent(id: string, set: ReturnType<typeof sql>) {
    await this.db.execute(sql`UPDATE payment_intents SET ${set}, updated_at = now() WHERE id = ${id}`);
  }

  async heartbeat(): Promise<{ balance: bigint; queue: number }> {
    const balance = await this.client.getBalance({ address: this.account.address });
    const q = (
      await this.db.execute(
        sql`SELECT count(*)::int AS n FROM payment_intents WHERE chain_id = ${this.cfg.chainId} AND status = 'signed'`,
      )
    ).rows[0] as { n: number };
    if (this.paused && balance >= this.resumeAtWei && balance > this.minGasWei) this.paused = false; // funded again
    if (balance < this.alertGasWei)
      this.log.warn({ alert: 'relayer_gas_low', balanceWei: balance.toString() }, 'relayer gas balance low');
    await this.db.execute(sql`
      INSERT INTO relayer_state (chain_id, address, paused, pause_reason, gas_balance, queue_depth, heartbeat_at)
      VALUES (${this.cfg.chainId}, ${this.account.address.toLowerCase()}, ${this.paused},
        ${this.paused ? 'RELAYER_OUT_OF_GAS: the relayer cannot pay gas; top it up with tQDAY' : null}, ${balance.toString()}, ${q.n}, now())
      ON CONFLICT (chain_id, address) DO UPDATE SET paused = EXCLUDED.paused, pause_reason = EXCLUDED.pause_reason,
        gas_balance = EXCLUDED.gas_balance, queue_depth = EXCLUDED.queue_depth, heartbeat_at = now()`);
    return { balance, queue: q.n };
  }

  async pause(reason: string, neededWei = 10n ** 16n) {
    this.paused = true;
    this.resumeAtWei = neededWei > this.minGasWei ? neededWei : this.minGasWei + 1n;
    this.log.error({ alert: 'relayer_out_of_gas', reason }, 'relayer paused');
    await this.heartbeat();
  }

  /** One pass over the queue: new signed intents, then in-flight ones. */
  async processOnce(): Promise<void> {
    await this.heartbeat();
    if (!this.paused) {
      const ids = (
        await this.db.execute(sql`
          SELECT id FROM payment_intents WHERE chain_id = ${this.cfg.chainId} AND status = 'signed'
          ORDER BY created_at LIMIT 20`)
      ).rows as Array<{ id: string }>;
      await this.each(ids, 3, async (id) => {
        await this.submitIntent(id);
        return !this.paused;
      });
    }
    const inflight = (
      await this.db.execute(
        sql`SELECT id FROM payment_intents WHERE chain_id = ${this.cfg.chainId} AND status = 'submitted' ORDER BY tx_sent_at`,
      )
    ).rows as Array<{ id: string }>;
    await this.each(inflight, 10, async (id) => {
      await this.track(id);
      return true;
    });
    await this.confirmIfIndexerLags();
    if (!this.paused && this.cfg.contracts.paymentPolicy) await this.processActions();
    await this.healNonces();
    if (this.x402) await processX402(this); // last: ChainPe payments never wait behind x402 ones
  }

  /**
   * One row's trouble must not stop the others, the tracking, the nonce healing or the keeper: log it and go on. After `maxErrors` in one
   * pass it is an outage, not a row: leave the rest for the next pass.
   */
  private async each(rows: Array<{ id: string }>, maxErrors: number, fn: (id: string) => Promise<boolean>) {
    let errors = 0;
    for (const { id } of rows) {
      try {
        if (!(await fn(id))) return;
      } catch (e) {
        this.log.warn(
          { intentId: id, err: e instanceof Error ? e.message.split('\n')[0] : String(e) },
          'payment left for the next pass',
        );
        if (++errors >= maxErrors) return;
      }
    }
  }

  /** Is this nonce used up, counted `confirmations` blocks back (so neither a reorg nor a lagging node decides it)? */
  private async nonceSpentForGood(nonce: number): Promise<boolean> {
    const head = await this.client.getBlockNumber({ cacheTime: 0 });
    const back = BigInt(this.cfg.confirmations);
    if (head < back) return false;
    const n = await this.client.getTransactionCount({ address: this.account.address, blockNumber: head - back });
    return n > nonce;
  }

  /** Is a ChainPe payment or consumer action waiting to be sent? */
  async chainpeWaiting(): Promise<boolean> {
    const r = await this.db.execute(sql`
      SELECT 1 WHERE EXISTS (SELECT 1 FROM payment_intents WHERE chain_id = ${this.cfg.chainId} AND status = 'signed')
        OR EXISTS (SELECT 1 FROM consumer_actions WHERE chain_id = ${this.cfg.chainId} AND status = 'signed')`);
    return r.rows.length > 0;
  }

  minedNonce(): Promise<number> {
    return this.client.getTransactionCount({ address: this.account.address, blockTag: 'latest' });
  }

  /**
   * Use up a nonce whose transaction will not be mined any more: a 0-value transfer to ourselves in its place (or instead of it, when it
   * still sits in a mempool). Does nothing when the nonce is mined. Never throws: `healNonces` comes back to it.
   */
  async fillNonce(nonce: number, prev?: Fees, raises = 1): Promise<boolean> {
    try {
      if ((await this.minedNonce()) > nonce) return false;
      let fees = prev ?? (await this.fees());
      for (let i = 0; i < raises; i++) fees = Relayer.bump(fees);
      const hash = await this.wallet.sendTransaction({
        account: this.account,
        chain: toViemChain(this.cfg),
        to: this.account.address,
        value: 0n,
        gas: 30_000n,
        nonce,
        ...fees,
      } as Parameters<WalletClient['sendTransaction']>[0]);
      this.log.warn({ nonce, txHash: hash }, 'unused nonce filled');
      return true;
    } catch (e) {
      this.log.warn({ nonce, err: e instanceof Error ? e.message.split('\n')[0] : String(e) }, 'nonce not filled yet');
      return false;
    }
  }

  /**
   * The lowest unmined nonce must belong to a transaction somebody follows. If no row owns it for `stuckAfterMs`, fill it and every other
   * unowned one up to the next free nonce (a crash, a lost mempool, a row that was given up).
   */
  async healNonces(): Promise<void> {
    const addr = this.account.address.toLowerCase();
    const row = (
      await this.db.execute(
        sql`SELECT next_nonce::text AS n FROM relayer_nonces WHERE chain_id = ${this.cfg.chainId} AND address = ${addr}`,
      )
    ).rows[0] as { n: string } | undefined;
    if (!row) return;
    const next = parseInt(row.n, 10);
    const mined = await this.minedNonce();
    if (mined >= next) {
      this.hole.nonce = -1;
      return;
    }
    const owned = new Set(
      (
        (
          await this.db.execute(sql`
            SELECT tx_nonce::text AS n FROM payment_intents
              WHERE chain_id = ${this.cfg.chainId} AND status IN ('submitted','included') AND tx_nonce >= ${mined}
            UNION SELECT tx_nonce::text FROM consumer_actions
              WHERE chain_id = ${this.cfg.chainId} AND status = 'submitted' AND tx_nonce >= ${mined} AND updated_at > now() - interval '10 minutes'
            UNION SELECT tx_nonce::text FROM x402_settlements
              WHERE ${this.x402} AND chain_id = ${this.cfg.chainId} AND status IN ('submitted','included') AND tx_nonce >= ${mined}`)
        ).rows as Array<{ n: string }>
      ).map((x) => parseInt(x.n, 10)),
    );
    if (owned.has(mined)) {
      this.hole.nonce = -1;
      return;
    }
    if (this.hole.nonce !== mined) {
      this.hole = { nonce: mined, since: Date.now(), tries: 0 };
      return;
    }
    if (Date.now() - this.hole.since < this.stuckAfterMs) return;
    this.hole.since = Date.now();
    this.hole.tries = Math.min(this.hole.tries + 1, 10);
    for (let n = mined; n < next && n < mined + 20; n++)
      if (!owned.has(n)) await this.fillNonce(n, undefined, this.hole.tries);
  }

  /**
   * Run one submit transaction. PauseQueue and RefuseRow roll it back first (with its nonce reservation) and are handled afterwards, so
   * nothing reserves a nonce that no transaction uses.
   */
  async submitTx<T>(
    fn: (q: Parameters<Parameters<Db['transaction']>[0]>[0]) => Promise<T>,
    refuse: (code: string, message: string) => Promise<unknown>,
  ): Promise<T | 'paused' | 'failed'> {
    try {
      return await this.db.transaction(fn);
    } catch (e) {
      if (e instanceof PauseQueue) {
        await this.pause(e.reason, e.neededWei);
        return 'paused';
      }
      if (e instanceof RefuseRow) {
        await refuse(e.code, e.message);
        return 'failed';
      }
      if (isNonceTooLow(e)) await this.nonces.resync(this.db); // the next pass starts from the chain's nonce
      throw e;
    }
  }

  /** §3.5: the indexer promotes to confirmed; if it lags, the relayer does it with the same rule (N confirmations + hash re-check). */
  async confirmIfIndexerLags(): Promise<number> {
    const rows = (
      await this.db.execute(sql`
        SELECT id, tx_hash FROM payment_intents WHERE chain_id = ${this.cfg.chainId} AND status = 'included' AND tx_hash IS NOT NULL LIMIT 50`)
    ).rows as Array<{ id: string; tx_hash: string }>;
    if (rows.length === 0) return 0;
    const head = await this.client.getBlockNumber({ cacheTime: 0 });
    let n = 0;
    for (const r of rows) {
      const rc = await this.client.getTransactionReceipt({ hash: r.tx_hash as Hex }).catch(() => null);
      if (!rc || rc.status !== 'success' || head - rc.blockNumber + 1n < BigInt(this.cfg.confirmations)) continue;
      const canon = await this.client.getBlock({ blockNumber: rc.blockNumber });
      if (canon.hash !== rc.blockHash) continue;
      await this.setIntent(r.id, sql`status = 'confirmed'`);
      n++;
    }
    return n;
  }

  /** Pre-flight + send for one signed intent. Idempotent: the row is locked (SKIP LOCKED) and only `signed` rows are sent. */
  async submitIntent(id: string): Promise<'sent' | 'failed' | 'skipped' | 'included' | 'paused'> {
    const refuse = async (code: string, msg: string) => {
      await this.setIntent(
        id,
        sql`status = CASE WHEN status = 'signed' THEN 'failed'::intent_status ELSE status END, last_error_code = ${code},
          last_error = ${msg.slice(0, 500)}`,
      );
      this.log.warn({ intentId: id, code }, 'intent refused by the node');
    };
    return this.submitTx<'sent' | 'failed' | 'skipped' | 'included' | 'paused'>(async (q) => {
      const i = (
        await q.execute(sql`
          SELECT id, intent_hash, request_id, target, via_policy, intent, status, token_signature, session_key, session_signature,
            owner_signature, spend_deadline::text, tx_hash, tx_nonce, tx_sent_at, tx_fees, submit_attempts
          FROM payment_intents WHERE id = ${id} FOR UPDATE SKIP LOCKED`)
      ).rows[0] as IntentRow | undefined;
      if (!i || i.status !== 'signed' || i.tx_hash) return 'skipped';
      if (i.via_policy ? !i.session_signature || !i.session_key || !i.spend_deadline : !i.token_signature)
        return 'skipped';
      if (i.via_policy && !this.cfg.contracts.paymentPolicy) return 'skipped';
      const intent = intentFromRow(i.intent);
      const fail = async (code: string, msg: string) => {
        await q.execute(sql`
          UPDATE payment_intents SET status = ${code === 'INTENT_EXPIRED' ? 'expired' : 'failed'}::intent_status, last_error_code = ${code},
            last_error = ${msg.slice(0, 500)}, updated_at = now() WHERE id = ${id}`);
        this.log.warn({ intentId: id, code }, 'intent failed pre-flight');
        return 'failed' as const;
      };
      const now = (await this.client.getBlock({ blockTag: 'latest' })).timestamp;
      const left = intent.validBefore - now;
      if (left <= 0n) return fail('INTENT_EXPIRED', 'validBefore passed');
      if (left < MIN_SECONDS_LEFT) return fail('INTENT_TOO_CLOSE_TO_EXPIRY', `${left} s left (< ${MIN_SECONDS_LEFT})`);
      if (i.via_policy) {
        const dl = BigInt(i.spend_deadline!) - now;
        if (dl <= 0n) return fail('AuthDeadlinePassed', 'Spend deadline passed');
        if (dl < MIN_SECONDS_LEFT) return fail('INTENT_TOO_CLOSE_TO_EXPIRY', `${dl} s left on the Spend deadline`);
      }
      if (await this.onChain(i)) {
        // BE-REL-2: someone (or an earlier attempt) already put this payment on chain: never send twice
        await q.execute(
          sql`UPDATE payment_intents SET status = 'included', last_error_code = NULL, updated_at = now() WHERE id = ${id}`,
        );
        return 'included';
      }
      const prior = await this.requestPaidBy(i);
      if (prior) return fail('REQUEST_ALREADY_PAID', `this payer already paid the request (payment ${prior})`);
      if (i.via_policy) {
        // the vault's own checks first, so the stored code is the named reason (OverDailyCap, TrustScoreTooLow, …), not a raw revert
        const pv = await previewPay(this.client, this.cfg, intent, i.session_key as Address);
        if (!pv.ok) return fail(pv.reason ?? 'POLICY_REJECTED', `previewPay: ${pv.reason}`);
        if (pv.needsOwnerApproval && (!i.owner_signature || i.owner_signature === '0x'))
          return fail('OwnerApprovalRequired', 'previewPay: the owner must co-sign this payment');
      }
      const { to, data } = this.callData(i);
      let gas: bigint;
      try {
        await this.client.call({ account: this.account, to, data });
        gas = ((await this.client.estimateGas({ account: this.account, to, data })) * 120n) / 100n;
      } catch (e) {
        if (isOutOfGas(e)) throw new PauseQueue('estimate: insufficient funds');
        if (isTransient(e)) throw e; // the node was not reached: that says nothing about the payment
        const d = decodeRevert(e);
        return fail(d.code, d.message);
      }
      const fees = await this.fees();
      const price = 'gasPrice' in fees ? fees.gasPrice : fees.maxFeePerGas;
      const balance = await this.client.getBalance({ address: this.account.address });
      if (balance < gas * price || balance <= this.minGasWei)
        throw new PauseQueue(`balance ${balance} < ${gas * price}`, gas * price);
      let nonce = await this.nonces.reserve(q);
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const hash = await this.wallet.sendTransaction({
            account: this.account,
            chain: toViemChain(this.cfg),
            to,
            data,
            gas,
            nonce,
            ...fees,
          } as Parameters<WalletClient['sendTransaction']>[0]);
          await q.execute(sql`
            UPDATE payment_intents SET status = 'submitted', tx_hash = ${hash}, tx_nonce = ${nonce}, tx_sent_at = now(),
              tx_fees = ${JSON.stringify({ ...Object.fromEntries(Object.entries(fees).map(([k, v]) => [k, v.toString()])), gas: gas.toString(), bumps: 0 })}::jsonb,
              submit_attempts = submit_attempts + 1, last_error_code = NULL, last_error = NULL, updated_at = now()
            WHERE id = ${id}`);
          this.log.info({ intentId: id, paymentId: i.intent_hash, txHash: hash, nonce }, 'submitted');
          return 'sent';
        } catch (e) {
          if (isNonceTooLow(e) && attempt === 0) {
            await this.nonces.resync(q);
            nonce = await this.nonces.reserve(q);
            continue;
          }
          if (isOutOfGas(e)) throw new PauseQueue('send: insufficient funds');
          if (isTransient(e)) throw e; // retried on the next pass (the transaction rolls back the nonce reservation)
          const d = decodeRevert(e);
          throw new RefuseRow(d.code, d.message);
        }
      }
      return 'skipped';
    }, refuse);
  }

  /** `validBefore` has passed in a block that already has the network's confirmations: no block can include it any more. */
  async expiredForGood(validBefore: bigint): Promise<boolean> {
    const head = await this.client.getBlockNumber({ cacheTime: 0 });
    const deep = head - BigInt(this.cfg.confirmations) + 1n;
    if (deep <= 0n) return false;
    return (await this.client.getBlock({ blockNumber: deep })).timestamp >= validBefore;
  }

  /** Receipt tracking + stuck-tx bump for a submitted intent. */
  async track(id: string): Promise<'included' | 'failed' | 'bumped' | 'pending'> {
    const i = (await this.db.execute(sql`SELECT * FROM payment_intents WHERE id = ${id}`))
      .rows[0] as unknown as IntentRow & { tx_sent_at: string };
    if (!i?.tx_hash) return 'pending';
    const receipt = await this.client.getTransactionReceipt({ hash: i.tx_hash as Hex }).catch(() => null);
    if (receipt) {
      if (receipt.status === 'success') {
        await this.setIntent(
          id,
          sql`status = CASE WHEN status = 'submitted' THEN 'included'::intent_status ELSE status END`,
        );
        return 'included';
      }
      await this.setIntent(
        id,
        sql`status = 'failed', last_error_code = 'REVERTED', last_error = ${'tx reverted on chain'}`,
      );
      return 'failed';
    }
    if (await this.onChain(i)) {
      await this.setIntent(id, sql`status = 'included'`); // mined under another hash (e.g. an earlier bump)
      return 'included';
    }
    const age = Date.now() - new Date(i.tx_sent_at).getTime();
    const bumps = i.tx_fees?.bumps ?? 0;
    if (age < this.stuckAfterMs) return 'pending';
    const ownNonce = parseInt(String(i.tx_nonce), 10);
    // Its nonce is gone but the payment is not on chain: an earlier copy (before a fee bump) was mined and reverted, or the nonce was
    // filled. The hash we follow can never be mined, so re-sending it would fail forever.
    if ((await this.nonceSpentForGood(ownNonce)) && !(await this.onChain(i))) {
      await this.setIntent(
        id,
        sql`status = 'failed', last_error_code = 'REVERTED', last_error = 'an earlier copy of this transaction used its nonce without paying'`,
      );
      return 'failed';
    }
    if (bumps >= MAX_BUMPS) {
      // given up on it: once the authorization is expired for good it can only revert, so free its nonce for the payments behind it
      if (!(await this.expiredForGood(intentFromRow(i.intent).validBefore)) || (await this.onChain(i)))
        return 'pending';
      await this.fillNonce(parseInt(String(i.tx_nonce), 10), feesOf(i.tx_fees));
      await this.setIntent(id, sql`status = 'expired', last_error_code = 'INTENT_EXPIRED', last_error = 'never mined'`);
      return 'failed';
    }
    // stuck: same nonce, fees + 20 %
    const prev = feesOf(i.tx_fees) ?? (await this.fees()); // a row re-queued after a reorg has no fees recorded
    const fees = Relayer.bump(prev);
    const { to, data } = this.callData(i);
    const nonce = typeof i.tx_nonce === 'number' ? i.tx_nonce : parseInt(String(i.tx_nonce), 10);
    const hash = await this.wallet.sendTransaction({
      account: this.account,
      chain: toViemChain(this.cfg),
      to,
      data,
      gas: BigInt(i.tx_fees?.gas ?? '600000'),
      nonce,
      ...fees,
    } as Parameters<WalletClient['sendTransaction']>[0]);
    await this.setIntent(
      id,
      sql`tx_hash = ${hash}, tx_sent_at = now(), submit_attempts = submit_attempts + 1,
        tx_fees = ${JSON.stringify({ ...Object.fromEntries(Object.entries(fees).map(([k, v]) => [k, v.toString()])), gas: i.tx_fees?.gas ?? '600000', bumps: bumps + 1 })}::jsonb`,
    );
    this.log.warn({ intentId: id, txHash: hash, nonce, bump: bumps + 1 }, 'stuck tx re-sent with +20 % fees');
    return 'bumped';
  }

  // ---------------------------------------------------------------- consumer actions

  /** Signed consumer actions: pre-flight (eth_call) → send; submitted ones: receipt → included / failed. */
  async processActions(): Promise<void> {
    const signed = (
      await this.db.execute(sql`
        SELECT id FROM consumer_actions WHERE chain_id = ${this.cfg.chainId} AND status = 'signed' ORDER BY created_at LIMIT 20`)
    ).rows as Array<{ id: string }>;
    for (const { id } of signed) {
      await this.submitAction(id);
      if (this.paused) return;
    }
    const sent = (
      await this.db.execute(sql`
        SELECT id, tx_hash FROM consumer_actions WHERE chain_id = ${this.cfg.chainId} AND status = 'submitted' AND tx_hash IS NOT NULL`)
    ).rows as Array<{ id: string; tx_hash: string }>;
    for (const a of sent) {
      const rc = await this.client.getTransactionReceipt({ hash: a.tx_hash as Hex }).catch(() => null);
      if (!rc) continue;
      await this.db.execute(sql`
        UPDATE consumer_actions SET status = ${rc.status === 'success' ? 'included' : 'failed'},
          last_error_code = ${rc.status === 'success' ? null : 'REVERTED'}, updated_at = now() WHERE id = ${a.id}`);
    }
  }

  async submitAction(id: string): Promise<'sent' | 'failed' | 'skipped' | 'paused'> {
    const refuse = async (code: string, msg: string) => {
      await this.db.execute(sql`
        UPDATE consumer_actions SET status = 'failed', last_error_code = ${code}, last_error = ${msg.slice(0, 500)}, updated_at = now()
        WHERE id = ${id} AND status = 'signed'`);
      this.log.warn({ actionId: id, code }, 'consumer action refused by the node');
    };
    return this.submitTx<'sent' | 'failed' | 'skipped' | 'paused'>(async (q) => {
      const a = (
        await q.execute(sql`
          SELECT id, payment_id, kind, deadline::text, data, signature, status FROM consumer_actions
          WHERE id = ${id} FOR UPDATE SKIP LOCKED`)
      ).rows[0] as
        | {
            id: string;
            payment_id: Hex32;
            kind: ConsumerActionKind;
            deadline: string;
            data: { reasonHash?: Hex32; reasonUri?: string; outcome?: 'satisfied' | 'unsatisfied' };
            signature: Hex;
            status: string;
          }
        | undefined;
      if (!a || a.status !== 'signed') return 'skipped';
      const fail = async (code: string, msg: string) => {
        await q.execute(sql`
          UPDATE consumer_actions SET status = 'failed', last_error_code = ${code}, last_error = ${msg.slice(0, 500)}, updated_at = now()
          WHERE id = ${id}`);
        this.log.warn({ actionId: id, code }, 'consumer action failed pre-flight');
        return 'failed' as const;
      };
      const now = (await this.client.getBlock({ blockTag: 'latest' })).timestamp;
      if (BigInt(a.deadline) <= now) return fail('AuthDeadlinePassed', 'ConsumerAction deadline passed');
      const { to, data } = consumerActionData(this.cfg, {
        kind: a.kind,
        paymentId: a.payment_id,
        deadline: BigInt(a.deadline),
        signature: a.signature,
        ...(a.data.reasonHash ? { reasonHash: a.data.reasonHash, reasonUri: a.data.reasonUri ?? '' } : {}),
        ...(a.data.outcome ? { outcome: a.data.outcome } : {}),
      });
      let gas: bigint;
      try {
        await this.client.call({ account: this.account, to, data });
        gas = ((await this.client.estimateGas({ account: this.account, to, data })) * 120n) / 100n;
      } catch (e) {
        if (isOutOfGas(e)) throw new PauseQueue('estimate: insufficient funds');
        if (isTransient(e)) throw e; // the node was not reached: that says nothing about the payment
        const d = decodeRevert(e);
        return fail(d.code, d.message);
      }
      const fees = await this.fees();
      const nonce = await this.nonces.reserve(q);
      try {
        const hash = await this.wallet.sendTransaction({
          account: this.account,
          chain: toViemChain(this.cfg),
          to,
          data,
          gas,
          nonce,
          ...fees,
        } as Parameters<WalletClient['sendTransaction']>[0]);
        await q.execute(sql`
          UPDATE consumer_actions SET status = 'submitted', tx_hash = ${hash}, tx_nonce = ${nonce},
            submit_attempts = submit_attempts + 1, last_error_code = NULL, last_error = NULL, updated_at = now() WHERE id = ${id}`);
        this.log.info(
          { actionId: id, paymentId: a.payment_id, kind: a.kind, txHash: hash },
          'consumer action submitted',
        );
        return 'sent';
      } catch (e) {
        if (isOutOfGas(e)) throw new PauseQueue('send: insufficient funds');
        if (isTransient(e)) throw e;
        const d = decodeRevert(e);
        throw new RefuseRow(d.code, d.message);
      }
    }, refuse);
  }
}
