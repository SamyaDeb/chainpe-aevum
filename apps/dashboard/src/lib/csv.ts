/** CSV export of payments: amounts are exact decimal strings from bigint (never floats), plus the raw atomic value. */
import type { Payment } from '../api/generated.ts';
import { exactDecimal } from './amount.ts';
import { atomic } from './view.ts';

const HEADER = [
  'block_time',
  'payment_id',
  'request_id',
  'direction',
  'payer_agent_id',
  'payee_agent_id',
  'payer',
  'pay_to',
  'amount_tusd8',
  'amount_atomic',
  'refunded_tusd8',
  'mode',
  'status',
  'finality',
  'confirmations',
  'tx_hash',
] as const;

export function csvCell(v: string): string {
  // also neutralises spreadsheet formulas (=, +, -, @ at the start)
  const s = /^[=+\-@]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function paymentsCsv(rows: Payment[], perspectiveAgentId?: string): string {
  const lines = [HEADER.join(',')];
  for (const p of rows) {
    const amount = atomic(p.amountAtomic) ?? 0n;
    const refunded = atomic(p.refundedAtomic) ?? 0n;
    const direction = !perspectiveAgentId
      ? ''
      : p.payeeAgentId === perspectiveAgentId
        ? 'in'
        : p.payerAgentId === perspectiveAgentId
          ? 'out'
          : '';
    lines.push(
      [
        p.blockTime ?? '',
        p.paymentId,
        p.requestId,
        direction,
        p.payerAgentId ?? '',
        p.payeeAgentId ?? '',
        p.payer,
        p.payTo ?? '',
        exactDecimal(amount),
        amount.toString(),
        exactDecimal(refunded),
        p.mode,
        (p.mode === 'escrow' ? p.escrowStatus : p.receiptStatus) ?? '',
        p.finality,
        p.confirmations === null || p.confirmations === undefined ? '' : String(p.confirmations),
        p.txHash ?? '',
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

export function downloadText(filename: string, text: string, type = 'text/csv;charset=utf-8'): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
