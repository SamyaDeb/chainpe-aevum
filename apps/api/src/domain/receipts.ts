/**
 * GET /payments/{id}/verify: re-read the chain and compare field by field with the indexed row.
 * `compare` is pure (one mismatch per field is unit-tested); `readChainPayment` does the eth_calls.
 */
import type { PublicClient } from 'viem';
import { agentPaymentEscrowAbi, chainPePaymentAbi, requireContract, type NetworkConfig } from '@chainpe-aevum/shared';

export interface PaymentFacts {
  requestId: string;
  serviceId: string;
  payer: string;
  payTo: string;
  amount: string;
  payerAgentId: string;
  payeeAgentId: string;
  status: string; // receipt_status (direct) or escrow_status (escrow)
  refunded: string;
}

export const VERIFY_FIELDS = [
  'requestId',
  'serviceId',
  'payer',
  'payTo',
  'amount',
  'payerAgentId',
  'payeeAgentId',
  'status',
  'refunded',
] as const;

export function compare(db: PaymentFacts, chain: PaymentFacts | null) {
  const fields: Record<string, { db: string; chain: string | null; ok: boolean }> = {};
  for (const f of VERIFY_FIELDS) {
    const c = chain ? chain[f] : null;
    fields[f] = { db: db[f], chain: c, ok: c !== null && db[f].toLowerCase() === c.toLowerCase() };
  }
  return { match: chain !== null && Object.values(fields).every((x) => x.ok), fields };
}

const RECEIPT_STATUS = ['none', 'settled', 'partially_refunded', 'refunded'];
const ESCROW_STATUS = ['none', 'funded', 'submitted', 'released', 'refunded', 'disputed', 'resolved'];

export async function readChainPayment(
  client: Pick<PublicClient, 'readContract'>,
  cfg: NetworkConfig,
  mode: 'direct' | 'escrow',
  paymentId: `0x${string}`,
): Promise<PaymentFacts | null> {
  if (mode === 'direct') {
    const r = (await client.readContract({
      address: requireContract(cfg, 'chainPePayment'),
      abi: chainPePaymentAbi,
      functionName: 'getReceipt',
      args: [paymentId],
    })) as {
      requestId: string;
      serviceId: string;
      payer: string;
      payTo: string;
      amount: bigint;
      refunded: bigint;
      payerAgentId: bigint;
      payeeAgentId: bigint;
      status: number;
    };
    if (r.status === 0) return null;
    return {
      requestId: r.requestId,
      serviceId: r.serviceId,
      payer: r.payer,
      payTo: r.payTo,
      amount: r.amount.toString(),
      payerAgentId: r.payerAgentId.toString(),
      payeeAgentId: r.payeeAgentId.toString(),
      status: RECEIPT_STATUS[r.status] ?? String(r.status),
      refunded: r.refunded.toString(),
    };
  }
  const e = (await client.readContract({
    address: requireContract(cfg, 'agentPaymentEscrow'),
    abi: agentPaymentEscrowAbi,
    functionName: 'getEscrow',
    args: [paymentId],
  })) as {
    requestId: string;
    serviceId: string;
    payer: string;
    payTo: string;
    amount: bigint;
    payerAgentId: bigint;
    payeeAgentId: bigint;
    status: number;
  };
  if (e.status === 0) return null;
  const refunded = (await client.readContract({
    address: requireContract(cfg, 'agentPaymentEscrow'),
    abi: agentPaymentEscrowAbi,
    functionName: 'payerRefunded',
    args: [paymentId],
  })) as bigint;
  return {
    requestId: e.requestId,
    serviceId: e.serviceId,
    payer: e.payer,
    payTo: e.payTo,
    amount: e.amount.toString(),
    payerAgentId: e.payerAgentId.toString(),
    payeeAgentId: e.payeeAgentId.toString(),
    status: ESCROW_STATUS[e.status] ?? String(e.status),
    refunded: refunded.toString(),
  };
}
