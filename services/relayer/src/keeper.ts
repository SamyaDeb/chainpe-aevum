/**
 * Keeper loop, every KEEPER_INTERVAL_S: permissionless escrow exits that are due, judged with the
 * chain's block time (not the wall clock), each pre-flighted with eth_call so nothing that would revert is sent:
 *   releaseAfterReview   status submitted, now > reviewDeadline
 * refundExpired status funded, now > completionDeadline (a pause extends it on chain,: the eth_call pre-flight
 *                        reverts TooEarly until the effective deadline, so the action is skipped, not sent)
 *   resolveDisputeTimeout status disputed, now > disputeDeadline
 *   releaseWithValidation status submitted, a ValidationResponse is indexed for its validationRequestHash (the contract checks
 *                        validator, score, freshness and the grace period; a failing pre-flight just waits)
 *   claimRefund (PaymentPolicy, M5) a vault payment (payments.session_key set) whose indexed refund (refunded_atomic: EscrowRefunded,
 *                        DisputeResolved payer share, PaymentRefunded) exceeds what RefundCredited already credited to the owner
 */
import { sql } from 'drizzle-orm';
import { encodeFunctionData, type Hex } from 'viem';
import { agentPaymentEscrowAbi, paymentPolicyAbi, requireContract, toViemChain } from '@chainpe-aevum/shared';
import type { Relayer } from './relayer.ts';

export type KeeperAction =
  'releaseAfterReview' | 'refundExpired' | 'resolveDisputeTimeout' | 'releaseWithValidation' | 'claimRefund';

export interface KeeperResult {
  paymentId: string;
  action: KeeperAction;
  txHash?: string;
  skipped?: string;
}

export async function dueEscrows(r: Relayer, nowS: bigint) {
  const now = new Date(parseInt(nowS.toString(), 10) * 1000).toISOString();
  return (
    await r.db.execute(sql`
      SELECT payment_id, 'releaseAfterReview' AS action FROM service_requests
        WHERE chain_id = ${r.cfg.chainId} AND mode = 'escrow' AND status = 'submitted' AND review_deadline < ${now}
      UNION ALL
      SELECT payment_id, 'refundExpired' FROM service_requests
        WHERE chain_id = ${r.cfg.chainId} AND mode = 'escrow' AND status = 'funded' AND completion_deadline < ${now}
      UNION ALL
      SELECT payment_id, 'resolveDisputeTimeout' FROM service_requests
        WHERE chain_id = ${r.cfg.chainId} AND mode = 'escrow' AND status = 'disputed' AND dispute_deadline < ${now}
      UNION ALL
      SELECT r.payment_id, 'releaseWithValidation' FROM service_requests r
        JOIN validation_records v ON v.chain_id = r.chain_id AND v.request_hash = r.validation_request_hash AND v.response IS NOT NULL
        WHERE r.chain_id = ${r.cfg.chainId} AND r.mode = 'escrow' AND r.status = 'submitted' AND r.review_deadline >= ${now}
      UNION ALL
      SELECT payment_id, 'claimRefund' FROM payments
        WHERE chain_id = ${r.cfg.chainId} AND session_key IS NOT NULL AND NOT removed AND refunded_atomic > refund_credited_atomic
      ORDER BY 1`)
  ).rows as Array<{ payment_id: string; action: KeeperAction }>;
}

/** One keeper pass. Sends each due action at most once per pass, through the same nonce manager as payments. */
export async function runKeeper(r: Relayer): Promise<KeeperResult[]> {
  if (r.paused) return [];
  const block = await r.client.getBlock({ blockTag: 'latest' });
  const out: KeeperResult[] = [];
  const escrow = requireContract(r.cfg, 'agentPaymentEscrow');
  const policy = r.cfg.contracts.paymentPolicy;
  for (const d of await dueEscrows(r, block.timestamp)) {
    if (d.action === 'claimRefund' && !policy) continue;
    const to = d.action === 'claimRefund' ? policy! : escrow;
    const data =
      d.action === 'claimRefund'
        ? encodeFunctionData({ abi: paymentPolicyAbi, functionName: 'claimRefund', args: [d.payment_id as Hex] })
        : encodeFunctionData({
            abi: agentPaymentEscrowAbi,
            functionName: d.action,
            args: [d.payment_id as Hex],
          });
    try {
      await r.client.call({ account: r.account, to, data });
    } catch (e) {
      out.push({
        paymentId: d.payment_id,
        action: d.action,
        skipped: e instanceof Error ? e.message.split('\n')[0] : String(e),
      });
      continue;
    }
    const gas = ((await r.client.estimateGas({ account: r.account, to, data })) * 120n) / 100n;
    const hash = await r.db.transaction(async (q) => {
      const nonce = await r.nonces.reserve(q);
      return r.wallet.sendTransaction({
        account: r.account,
        chain: toViemChain(r.cfg),
        to,
        data,
        gas,
        nonce,
      } as Parameters<typeof r.wallet.sendTransaction>[0]);
    });
    await r.client.waitForTransactionReceipt({ hash });
    await r.db.execute(sql`
      INSERT INTO audit_log (actor, action, subject, details)
      VALUES (${`keeper:${r.account.address.toLowerCase()}`}, ${d.action}, ${d.payment_id}, ${JSON.stringify({ txHash: hash })}::jsonb)`);
    r.log.info({ paymentId: d.payment_id, action: d.action, txHash: hash }, 'keeper action sent');
    out.push({ paymentId: d.payment_id, action: d.action, txHash: hash });
  }
  return out;
}
