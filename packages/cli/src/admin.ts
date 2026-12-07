/**
 * Dispute desk (`chainpe admin dispute …`):
 *   list                      disputes from the API (default: open)
 *   show <paymentId|requestId> the evidence view: every document both sides (and the validator) put forward, each re-fetched and
 *                             hash-checked (ChainPe content-addressed store first, else the URI through the SSRF-guarded safeFetch),
 *                             cross-checked with the escrow on-chain, plus the arbiter checklist
 *   resolve <id> --payer-share-bps <0..10000> --note <text> [--delivered … --matches … --validator …] [--dry-run] --yes
 *                             stores the ruling document through the API (which checks ARBITER_ROLE and logs it in audit_log), then
 *                             sends `resolveDispute(paymentId, bps, rulingHash)` from the CLI key, which must hold ARBITER_ROLE
 * The arbiter key is the CLI key (`--key arbiter` in the encrypted keystore; CHAINPE_PRIVATE_KEY in CI only). It is never printed.
 * The arbiter can only split the escrow between payer and payTo: no command here can send funds anywhere else.
 */
import type { Command } from 'commander';
import { decodeEventLog, keccak256, toBytes, type Hex } from 'viem';
import { agentPaymentEscrowAbi, fromAtomic, requireContract, type Hex32 } from '@chainpe-aevum/shared';
import { parseJsonLimited, safeFetch, type SafeFetchOptions } from '@chainpe-aevum/shared/node';
import type { Context } from './context.ts';
import { CliError } from './output.ts';

type Wrap = (
  fn: (ctx: Context, ...args: never[]) => Promise<{ data: unknown; text: string }>,
) => (...args: unknown[]) => Promise<void>;

export const ARBITER_ROLE = keccak256(toBytes('ARBITER_ROLE'));
const ESCROW_STATUS = ['NONE', 'FUNDED', 'SUBMITTED', 'RELEASED', 'REFUNDED', 'DISPUTED', 'RESOLVED'] as const;
const short = (h: string) => (h.length > 14 ? `${h.slice(0, 8)}…${h.slice(-6)}` : h);

interface DisputeDoc {
  role: 'reason' | 'evidence' | 'validation' | 'statement' | 'ruling';
  side: string;
  uri: string | null;
  hash: string;
  by: string | null;
  at?: string;
  response?: number | null;
}

interface DisputeDetail {
  paymentId: Hex32;
  requestId: Hex32;
  status: 'open' | 'resolved' | 'resolved_timeout';
  opener: string;
  disputeDeadline: string | null;
  serviceId: string | null;
  providerAgentId: string | null;
  consumerAgentId: string | null;
  payer: string | null;
  payTo: string | null;
  viaPolicy: boolean;
  amountAtomic: string | null;
  payerShareBps: number | null;
  rulingHash: string | null;
  statements: number;
  documents: DisputeDoc[];
}

export interface CheckedDoc extends DisputeDoc {
  hashOk: boolean;
  source: 'store' | 'uri' | null;
  error?: string;
  /** a one-line summary of the document content (never more than 200 chars) */
  summary?: string;
}

interface OnchainEscrow {
  status: number;
  amount: bigint;
  payer: string;
  payTo: string;
  disputeDeadline: bigint;
  evidenceHash: string;
}

const isId = (v: string) => /^0x[0-9a-fA-F]{64}$/.test(v);

function idArg(v: string): Hex32 {
  if (!isId(v)) throw new CliError('VALIDATION_ERROR', 'pass a paymentId or requestId (0x + 64 hex)');
  return v.toLowerCase() as Hex32;
}

/** Fetch one document and check keccak256(bytes) == hash: the API's content-addressed store first, else the URI (SSRF-guarded). */
async function fetchChecked(ctx: Context, d: DisputeDoc, fetchOpts: SafeFetchOptions): Promise<CheckedDoc> {
  const api = ctx.apiUrl()?.replace(/\/$/, '');
  let bytes: Uint8Array | null = null;
  let source: CheckedDoc['source'] = null;
  let error: string | undefined;
  if (api) {
    try {
      const r = await fetch(`${api}/evidence/${d.hash}`);
      if (r.ok) {
        bytes = new Uint8Array(await r.arrayBuffer());
        source = 'store';
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }
  if (!bytes && d.uri) {
    try {
      const r = await safeFetch(d.uri, fetchOpts);
      if (r.status >= 200 && r.status < 300) {
        bytes = r.body;
        source = 'uri';
      } else error = `HTTP ${r.status}`;
    } catch (e) {
      error = (e as { code?: string }).code ?? (e instanceof Error ? e.message : String(e));
    }
  }
  if (!bytes) return { ...d, hashOk: false, source: null, error: error ?? 'not retrievable' };
  const hashOk = keccak256(bytes) === d.hash.toLowerCase();
  let summary: string | undefined;
  if (hashOk) {
    try {
      summary = summarize(d.role, parseJsonLimited(Buffer.from(bytes).toString('utf8')) as Record<string, unknown>);
    } catch {
      summary = 'not JSON';
    }
  }
  return { ...d, hashOk, source, ...(hashOk ? {} : { error: 'HASH MISMATCH' }), ...(summary ? { summary } : {}) };
}

function summarize(role: DisputeDoc['role'], j: Record<string, unknown>): string {
  const cut = (s: string) => (s.length > 200 ? `${s.slice(0, 197)}…` : s);
  switch (role) {
    case 'reason':
      return cut(`${String(j.reasonCode ?? '?')}: ${String(j.reasonText ?? '')}`);
    case 'evidence':
      return cut(`outputHash ${String(j.outputHash ?? '?')}${j.outputUri ? ` · output ${String(j.outputUri)}` : ''}`);
    case 'validation': {
      const checks = Array.isArray(j.checks)
        ? (j.checks as Array<{ name: string; passed: boolean; applicable?: boolean }>)
        : [];
      return cut(
        `response ${String(j.response ?? '?')} · ${checks
          .filter((c) => c.applicable !== false)
          .map((c) => `${c.name} ${c.passed ? 'pass' : 'FAIL'}`)
          .join(', ')}`,
      );
    }
    case 'statement':
      return cut(`${String(j.note ?? '')} ${JSON.stringify(j.document ?? {})}`.trim());
    case 'ruling':
      return cut(`payerShareBps ${String(j.payerShareBps ?? '?')}: ${String(j.note ?? '')}`);
  }
}

async function load(ctx: Context, id: Hex32) {
  const cp = ctx.sdk({ withAccount: false });
  const d = await cp.requireApi().get<DisputeDetail>(`/disputes/${id}`);
  const raw = (await cp.publicClient.readContract({
    address: requireContract(cp.cfg, 'agentPaymentEscrow'),
    abi: agentPaymentEscrowAbi,
    functionName: 'getEscrow',
    args: [d.paymentId],
  })) as unknown as OnchainEscrow;
  const fetchOpts: SafeFetchOptions = cp.cfg.id === 'local' ? { allowHttp: true, allowPrivate: true } : {};
  const docs = await Promise.all(d.documents.map((x) => fetchChecked(ctx, x, fetchOpts)));
  const now = (await cp.publicClient.getBlock()).timestamp;
  const onchain = {
    status: ESCROW_STATUS[raw.status] ?? String(raw.status),
    amountAtomic: raw.amount.toString(),
    payer: raw.payer,
    payTo: raw.payTo,
    disputeDeadline: raw.disputeDeadline.toString(),
    evidenceHash: raw.evidenceHash,
    evidenceMatchesIndex:
      !d.documents.some((x) => x.role === 'evidence') ||
      d.documents.some((x) => x.role === 'evidence' && x.hash.toLowerCase() === raw.evidenceHash.toLowerCase()),
    secondsLeft: raw.disputeDeadline > now ? (raw.disputeDeadline - now).toString() : '0',
  };
  return { d, docs, onchain, now, rawDeadline: raw.disputeDeadline, rawStatus: raw.status };
}

function docLine(x: CheckedDoc): string {
  const mark = x.hashOk ? '✓' : '✗';
  const state = x.hashOk ? `hash ok (${x.source})` : (x.error ?? 'HASH MISMATCH');
  return `  ${mark} ${x.role.padEnd(10)} ${x.side.padEnd(9)} ${short(x.hash)}  ${state}${x.summary ? ` · ${x.summary}` : ''}`;
}

export function registerAdmin(program: Command, wrap: Wrap): void {
  const admin = program.command('admin').description('ops only (dispute desk: needs the ARBITER_ROLE key to resolve)');
  const dispute = admin.command('dispute').description('dispute desk: list, evidence view, ruling');

  dispute
    .command('list')
    .option('--status <s>', 'open | resolved | resolved_timeout | all', 'open')
    .option('--limit <n>', '1..100', '20')
    .action(
      wrap(async (ctx, f: { status: string; limit: string }) => {
        if (!['open', 'resolved', 'resolved_timeout', 'all'].includes(f.status))
          throw new CliError('VALIDATION_ERROR', '--status must be open | resolved | resolved_timeout | all');
        const r = await ctx
          .sdk({ withAccount: false })
          .requireApi()
          .get<{ data: Array<Omit<DisputeDetail, 'documents'>> }>(
            `/disputes?status=${f.status}&limit=${encodeURIComponent(f.limit)}`,
          );
        const text =
          r.data
            .map(
              (x) =>
                `${x.paymentId}  ${x.status.padEnd(16)} ${x.amountAtomic ? `${fromAtomic(BigInt(x.amountAtomic))} tUSD8` : '?'}  provider #${x.providerAgentId ?? '?'}  deadline ${x.disputeDeadline ?? '?'}  statements ${x.statements}`,
            )
            .join('\n') || `no ${f.status === 'all' ? '' : `${f.status} `}disputes`;
        return { data: r.data, text };
      }),
    );

  dispute
    .command('show <id>')
    .description('evidence view: both sides’ documents, each re-fetched and hash-checked, next to the escrow on-chain')
    .action(
      wrap(async (ctx, id: string) => {
        const { d, docs, onchain } = await load(ctx, idArg(id));
        const lines = [
          `Dispute on payment ${d.paymentId} (request ${d.requestId}) · ${d.status.toUpperCase()}`,
          `  ${d.amountAtomic ? `${fromAtomic(BigInt(d.amountAtomic))} tUSD8` : '?'} · consumer #${d.consumerAgentId ?? '0'} (payer ${d.payer}${d.viaPolicy ? ', vault' : ''}) → provider #${d.providerAgentId} (payTo ${d.payTo}) · opened by ${d.opener}`,
          `  on-chain: ${onchain.status}, deadline ${d.disputeDeadline ?? '?'} (${onchain.secondsLeft} s left), evidenceHash ${onchain.evidenceMatchesIndex ? 'matches the index' : 'DIFFERS FROM THE INDEX'}`,
          'Documents:',
          ...(docs.length ? docs.map(docLine) : ['  (none)']),
          `Checklist: was the evidence delivered? does it match the service description? what does the validator report say?`,
          d.status === 'open'
            ? `Rule with: chainpe admin dispute resolve ${d.paymentId} --payer-share-bps <0..10000> --note "<reason>" --yes`
            : `Resolved: payer share ${d.payerShareBps ?? '?'} bps${d.rulingHash ? ` · ruling ${short(d.rulingHash)}` : ''}`,
        ];
        const bad = docs.filter((x) => !x.hashOk).length;
        if (bad) lines.push(`Warning: ${bad} document(s) failed the hash check: treat their content as unverified.`);
        return { data: { ...d, documents: docs, onchain }, text: lines.join('\n') };
      }),
    );

  dispute
    .command('resolve <id>')
    .description(
      'rule a dispute: payer share in bps (10000 = full refund, 0 = provider paid); sends resolveDispute (ARBITER_ROLE)',
    )
    .requiredOption('--payer-share-bps <bps>', '0..10000')
    .requiredOption('--note <text>', 'the reason for the ruling (stored in the ruling document)')
    .option('--delivered <v>', 'checklist: yes | no | unclear')
    .option('--matches <v>', 'checklist: output matches the service description: yes | no | unclear')
    .option('--validator <v>', 'checklist: validator report: pass | fail | none')
    .option('--dry-run', 'check everything and simulate; store nothing, send nothing')
    .action(
      wrap(
        async (
          ctx,
          id: string,
          f: {
            payerShareBps: string;
            note: string;
            delivered?: string;
            matches?: string;
            validator?: string;
            dryRun?: boolean;
          },
        ) => {
          if (!/^\d{1,5}$/.test(f.payerShareBps) || parseInt(f.payerShareBps, 10) > 10_000)
            throw new CliError('VALIDATION_ERROR', '--payer-share-bps must be an integer 0..10000');
          const bps = parseInt(f.payerShareBps, 10);
          if (f.note.trim().length === 0 || f.note.length > 4000)
            throw new CliError('VALIDATION_ERROR', '--note must be 1..4000 characters');
          const pick = (v: string | undefined, allowed: string[], flag: string) => {
            if (v !== undefined && !allowed.includes(v))
              throw new CliError('VALIDATION_ERROR', `${flag} must be ${allowed.join(' | ')}`);
            return v;
          };
          const delivered = pick(f.delivered, ['yes', 'no', 'unclear'], '--delivered');
          const matches = pick(f.matches, ['yes', 'no', 'unclear'], '--matches');
          const validatorReport = pick(f.validator, ['pass', 'fail', 'none'], '--validator');
          const checklist =
            delivered || matches || validatorReport
              ? {
                  delivered: delivered ?? 'unclear',
                  matchesDescription: matches ?? 'unclear',
                  validatorReport: validatorReport ?? 'none',
                }
              : undefined;

          const { d, docs, now, rawDeadline, rawStatus } = await load(ctx, idArg(id));
          if (d.status !== 'open' || ESCROW_STATUS[rawStatus] !== 'DISPUTED')
            throw new CliError(
              'DISPUTE_CLOSED',
              `the dispute on ${d.paymentId} is ${d.status} (escrow ${ESCROW_STATUS[rawStatus]})`,
            );
          if (now > rawDeadline)
            throw new CliError(
              'DISPUTE_EXPIRED',
              `the 7-day ruling window ended at ${new Date(parseInt(rawDeadline.toString(), 10) * 1000).toISOString()}: the keeper settles it 50/50 with resolveDisputeTimeout`,
            );
          const cp = ctx.sdk();
          const arbiter = cp.account!.address;
          const escrow = requireContract(cp.cfg, 'agentPaymentEscrow');
          const hasRole = (await cp.publicClient.readContract({
            address: escrow,
            abi: agentPaymentEscrowAbi,
            functionName: 'hasRole',
            args: [ARBITER_ROLE, arbiter],
          })) as boolean;
          if (!hasRole) throw new CliError('NOT_ARBITER', `${arbiter} does not hold ARBITER_ROLE on the escrow`);
          const amount = BigInt(d.amountAtomic ?? '0');
          const toPayer = (amount * BigInt(bps)) / 10_000n;
          const split = `${fromAtomic(toPayer)} tUSD8 back to the payer, ${fromAtomic(amount - toPayer)} tUSD8 to the provider`;
          const documents = docs.map((x) => ({ role: x.role, hash: x.hash, hashOk: x.hashOk }));
          if (f.dryRun) {
            const draft = keccak256(toBytes(JSON.stringify({ paymentId: d.paymentId, bps, note: f.note })));
            await cp.publicClient.simulateContract({
              account: cp.account!,
              address: escrow,
              abi: agentPaymentEscrowAbi,
              functionName: 'resolveDispute',
              args: [d.paymentId, bps, draft],
            });
            return {
              data: {
                paymentId: d.paymentId,
                payerShareBps: bps,
                toPayerAtomic: toPayer,
                sent: false,
                reason: 'dry run',
                documents,
              },
              text: `Dry run: resolveDispute(${short(d.paymentId)}, ${bps} bps) from ${arbiter} would succeed: ${split}. Nothing stored or sent.`,
            };
          }
          if (!ctx.opts.yes)
            throw new CliError(
              'CONFIRMATION_REQUIRED',
              `this ruling is final (${split}): pass --yes to store the ruling and send resolveDispute`,
            );
          const ruling = await cp
            .requireApi()
            .post<{ rulingHash: Hex32; rulingUri: string }>(`/disputes/${d.paymentId}/ruling`, {
              payerShareBps: bps,
              note: f.note,
              ...(checklist ? { checklist } : {}),
              documents,
            });
          // the stored ruling must hash to rulingHash (content-addressed store): check before anchoring it on-chain
          const stored = await fetchChecked(
            ctx,
            { role: 'ruling', side: 'arbiter', uri: ruling.rulingUri, hash: ruling.rulingHash, by: arbiter },
            cp.cfg.id === 'local' ? { allowHttp: true, allowPrivate: true } : {},
          );
          if (!stored.hashOk)
            throw new CliError('HASH_MISMATCH', `the stored ruling does not hash to ${ruling.rulingHash}`);
          const { request } = await cp.publicClient.simulateContract({
            account: cp.account!,
            address: escrow,
            abi: agentPaymentEscrowAbi,
            functionName: 'resolveDispute',
            args: [d.paymentId, bps, ruling.rulingHash],
          });
          const txHash = await cp.wallet!.writeContract(request);
          const rc = await cp.publicClient.waitForTransactionReceipt({ hash: txHash });
          if (rc.status !== 'success') throw new CliError('TX_REVERTED', `resolveDispute reverted in tx ${txHash}`);
          let ev: { toPayer: bigint; toPayTo: bigint } | null = null;
          for (const l of rc.logs) {
            try {
              const x = decodeEventLog({ abi: agentPaymentEscrowAbi, data: l.data, topics: l.topics });
              if (x.eventName === 'DisputeResolved') ev = x.args as unknown as { toPayer: bigint; toPayTo: bigint };
            } catch {
              // another contract's log
            }
          }
          const link = cp.cfg.explorerUrl ? `${cp.cfg.explorerUrl}/tx/${txHash}` : null;
          return {
            data: {
              paymentId: d.paymentId,
              payerShareBps: bps,
              rulingHash: ruling.rulingHash,
              rulingUri: ruling.rulingUri,
              txHash,
              toPayerAtomic: ev?.toPayer ?? toPayer,
              toPayToAtomic: ev?.toPayTo ?? amount - toPayer,
              blockNumber: rc.blockNumber,
              explorerUrl: link,
              sent: true,
            },
            text: `✓ resolved ${short(d.paymentId)}: ${split} · ruling ${short(ruling.rulingHash)} · tx ${short(txHash as Hex)}${link ? ` · ${link}` : ''}`,
          };
        },
      ),
    );
}
