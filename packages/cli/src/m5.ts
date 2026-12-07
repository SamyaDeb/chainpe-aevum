/**
 * M5 commands: `policy …` (deposit, withdraw, session create/list/show/update/revoke, freeze, unfreeze,
 * refunds claim, approve, evaluate), `reputation show/give/respond`, `trust evaluate/history`.
 * Keys: the owner key is the CLI key (`--key`); a session key is generated on this machine and stored in the encrypted keystore under
 * its own name (`session-<first 8 hex>` unless `--name`); only its address is printed or sent anywhere.
 * Refusals use the plain sentences of §6 (`policyReasonText`, code in brackets).
 */
import type { Command } from 'commander';
import { formatEther, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  ChainPeError,
  fromAtomic,
  policyReasonText,
  toAtomic,
  type Address,
  type Hex32,
  type PolicyPreset,
} from '@chainpe-aevum/shared';
import { decryptKey } from './keystore.ts';
import { durationS, type Context } from './context.ts';
import { CliError } from './output.ts';

type Wrap = (
  fn: (ctx: Context, ...args: never[]) => Promise<{ data: unknown; text: string }>,
) => (...args: unknown[]) => Promise<void>;

const SPEND_CONFIRM_LIMIT = toAtomic('1');
const short = (h: string) => (h.length > 14 ? `${h.slice(0, 8)}…${h.slice(-6)}` : h);
const usd = (v: bigint | string) => `${fromAtomic(BigInt(v))} tUSD8`;
const isAddr = (v: string) => /^0x[0-9a-fA-F]{40}$/.test(v);

function agentIdOf(v: string | undefined, ctx: Context): bigint {
  const id = v ?? ctx.config().agentId;
  if (!id || !/^\d{1,78}$/.test(id))
    throw new CliError(
      'VALIDATION_ERROR',
      'pass --agent <agentId> (or set a default agentId with `chainpe agent register`)',
    );
  return BigInt(id);
}

/** A session key reference: an address, or a keystore name (resolved to its address; the key is unlocked only to sign). */
function sessionAddress(ctx: Context, ref: string): Address {
  if (isAddr(ref)) return ref as Address;
  const hit = ctx.keys.list().find((k) => k.name === ref);
  if (!hit) throw new CliError('NOT_FOUND', `no session key named "${ref}" in the keystore (chainpe keys list)`);
  return `0x${hit.address.replace(/^0x/, '')}` as Address;
}

function sessionAccount(ctx: Context, ref: string) {
  const name = isAddr(ref)
    ? ctx.keys.list().find((k) => `0x${k.address.replace(/^0x/, '')}`.toLowerCase() === ref.toLowerCase())?.name
    : ref;
  if (!name) throw new CliError('NOT_FOUND', `the session key ${ref} is not in this machine's keystore`);
  return privateKeyToAccount(decryptKey(ctx.keys.load(name), ctx.passphrase()));
}

const ids = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

/** Throws the §6 sentence for a PaymentPolicy reason (code = the reason, as `[Reason]`). */
function policyError(reason: string, c: Parameters<typeof policyReasonText>[1] = {}): never {
  throw new CliError(reason, policyReasonText(reason, c));
}

export function registerM5(program: Command, wrap: Wrap, trust: Command): void {
  // ------------------------------------------------------------------ policy
  const policy = program
    .command('policy')
    .description('PaymentPolicy: the owner vault and agent sessions with on-chain limits');

  policy
    .command('deposit <amount>')
    .description('deposit tUSD8 into your vault (EIP-3009 authorization: one tx, no standing allowance)')
    .option('--approve', 'use approve + deposit instead')
    .action(
      wrap(async (ctx, amount: string, f: { approve?: boolean }) => {
        const cp = ctx.sdk();
        const v = toAtomic(amount);
        const tx = await cp.policy.deposit(v, { method: f.approve ? 'approve' : 'authorization' });
        const bal = await cp.policy.balance();
        return {
          data: {
            amountAtomic: v.toString(),
            balanceAtomic: bal.toString(),
            txHash: tx,
            explorerUrl: cp.explorer(tx) || null,
          },
          text: `✓ deposited ${usd(v)} · vault balance ${usd(bal)} · tx ${short(tx)}`,
        };
      }),
    );

  policy
    .command('withdraw <amount>')
    .description('withdraw tUSD8 from your vault (works even when paused or frozen)')
    .action(
      wrap(async (ctx, amount: string) => {
        const cp = ctx.sdk();
        const v = amount === 'all' ? await cp.policy.balance() : toAtomic(amount);
        const tx = await cp.policy.withdraw(v);
        const bal = await cp.policy.balance();
        return {
          data: { amountAtomic: v.toString(), balanceAtomic: bal.toString(), txHash: tx },
          text: `✓ withdrew ${usd(v)} · vault balance ${usd(bal)} · tx ${short(tx)}`,
        };
      }),
    );

  const session = policy.command('session').description('agent sessions (one session key = one payer agent + limits)');
  session
    .command('create')
    .description('generate a session key here, create the session from the owner key, fund the key for giveFeedback')
    .option('--agent <id>', 'payer agent the session is bound to (default: your agent)')
    .option('--preset <preset>', 'standard | strict | custom', 'standard')
    .requiredOption('--max-tx <tUSD8>', 'per-payment limit')
    .requiredOption('--daily <tUSD8>', 'daily limit (UTC day)')
    .requiredOption('--total <tUSD8>', 'total limit of this session')
    .option('--expires <dur>', 'lifetime (e.g. 7d, 12h)', '7d')
    .option('--approval-above <tUSD8>', 'owner co-signs payments above this amount')
    .option('--escrow-only', 'pay only in escrow mode')
    .option('--recipients <ids>', 'approved payee agent ids, comma separated')
    .option('--categories <slugs>', 'approved service categories, comma separated')
    .option('--feedback-gas <tQDAY>', 'tQDAY sent to the session key so it can send giveFeedback', '0.05')
    .option('--name <name>', 'keystore name of the new session key')
    .action(
      wrap(
        async (
          ctx,
          f: {
            agent?: string;
            preset: string;
            maxTx: string;
            daily: string;
            total: string;
            expires: string;
            approvalAbove?: string;
            escrowOnly?: boolean;
            recipients?: string;
            categories?: string;
            feedbackGas: string;
            name?: string;
          },
        ) => {
          if (!['standard', 'strict', 'custom'].includes(f.preset))
            throw new CliError('VALIDATION_ERROR', `--preset must be standard, strict or custom (got "${f.preset}")`);
          if (!/^\d+(\.\d{1,18})?$/.test(f.feedbackGas))
            throw new CliError('VALIDATION_ERROR', '--feedback-gas must be a tQDAY amount like 0.05');
          const cp = ctx.sdk();
          const agentId = agentIdOf(f.agent, ctx);
          const recipients = ids(f.recipients).map((x) => {
            if (!/^\d{1,78}$/.test(x)) throw new CliError('VALIDATION_ERROR', `recipient "${x}" must be an agent id`);
            return BigInt(x);
          });
          // validate everything before a key is created or a tx is sent
          const input = {
            sessionKey: '0x0000000000000000000000000000000000000001' as Address,
            agentId,
            preset: f.preset as PolicyPreset,
            maxPerTx: toAtomic(f.maxTx),
            dailyCap: toAtomic(f.daily),
            totalCap: toAtomic(f.total),
            expiresInS: BigInt(durationS(f.expires)),
            ...(f.approvalAbove ? { approvalThreshold: toAtomic(f.approvalAbove) } : {}),
            ...(f.escrowOnly ? { escrowOnly: true } : {}),
            ...(recipients.length ? { recipients } : {}),
            ...(ids(f.categories).length ? { categories: ids(f.categories) } : {}),
          };
          await cp.policy.buildConfig(input).catch((e: unknown) => {
            throw e instanceof ChainPeError ? new CliError('VALIDATION_ERROR', e.message) : e;
          });
          if (f.name && ctx.keys.list().some((k) => k.name === f.name))
            throw new CliError('VALIDATION_ERROR', `a key named "${f.name}" already exists`);
          let name = f.name ?? '';
          const address = ctx.createKey((a) => (name ||= `session-${a.slice(2, 10).toLowerCase()}`));
          const created = await cp.policy.createSession({ ...input, sessionKey: address as Address });
          let gasTx: string | null = null;
          const gas = parseEther(f.feedbackGas);
          if (gas > 0n) {
            gasTx = await cp.wallet!.sendTransaction({
              account: cp.account!,
              chain: cp.publicClient.chain,
              to: address as Address,
              value: gas,
            });
            await cp.publicClient.waitForTransactionReceipt({ hash: gasTx as Hex32 });
          }
          return {
            data: {
              sessionKey: address,
              keyName: name,
              agentId: agentId.toString(),
              preset: f.preset,
              config: created.configJson,
              txHash: created.txHash,
              txs: created.txs,
              feedbackGas: formatEther(gas),
              feedbackGasTx: gasTx,
            },
            text: [
              `✓ session created for agent #${agentId} (${f.preset}) · key ${address} (keystore "${name}") · tx ${short(created.txHash)}`,
              `  limits: ${usd(created.config.maxPerTx)} per payment, ${usd(created.config.dailyCap)} per day, ${usd(created.config.totalCap)} in total; expires ${new Date(parseInt(created.config.expiry.toString(), 10) * 1000).toISOString()}`,
              `  sent ${formatEther(gas)} tQDAY to the session key for giveFeedback`,
            ].join('\n'),
          };
        },
      ),
    );

  session
    .command('list')
    .description('your sessions (indexed) with what they may still spend')
    .action(
      wrap(async (ctx) => {
        const r = await ctx.sdk({ withAccount: false }).requireApi().typed.call('listSessions');
        const text =
          r.data
            .map(
              (x) =>
                `${x.sessionKey}  agent #${x.agentId}  ${x.active ? (x.expired ? 'expired' : 'active') : 'revoked'}${x.frozen ? ' (frozen)' : ''}  today ${usd(x.remaining.dailyAtomic)} left · total ${usd(x.remaining.totalAtomic)} left`,
            )
            .join('\n') || 'no sessions';
        return { data: r, text: `vault balance ${usd(r.balanceAtomic)}${r.frozen ? ' (frozen)' : ''}\n${text}` };
      }),
    );

  session
    .command('show <key>')
    .description('one session (address or keystore name): on-chain config and remaining limits')
    .action(
      wrap(async (ctx, ref: string) => {
        const cp = ctx.sdk({ withAccount: false });
        const key = sessionAddress(ctx, ref);
        const s = await cp.policy.getSession(key);
        if (!s) policyError('SessionNotFound');
        const rem = await cp.policy.remaining(key);
        const now = (await cp.publicClient.getBlock()).timestamp;
        const state = !s.active ? 'revoked' : now > s.config.expiry ? 'expired' : 'active';
        return {
          data: {
            sessionKey: key,
            owner: s.owner,
            state,
            config: Object.fromEntries(
              Object.entries(s.config).map(([k, v]) => [k, typeof v === 'boolean' ? v : v.toString()]),
            ),
            spentTotalAtomic: s.spentTotal.toString(),
            remaining: { dailyAtomic: rem.daily.toString(), totalAtomic: rem.total.toString() },
          },
          text: `session ${key} · agent #${s.config.agentId} · ${state} · today ${usd(rem.daily)} left · total ${usd(rem.total)} left · min trust ${s.config.minTrustScore}`,
        };
      }),
    );

  session
    .command('update <key>')
    .description('change limits or allowlists of a session (owner key)')
    .option('--max-tx <tUSD8>')
    .option('--daily <tUSD8>')
    .option('--total <tUSD8>')
    .option('--approval-above <tUSD8>')
    .option('--recipients <ids>', 'add approved payee agent ids')
    .option('--categories <slugs>', 'add approved categories')
    .action(
      wrap(
        async (
          ctx,
          ref: string,
          f: {
            maxTx?: string;
            daily?: string;
            total?: string;
            approvalAbove?: string;
            recipients?: string;
            categories?: string;
          },
        ) => {
          const cp = ctx.sdk();
          const key = sessionAddress(ctx, ref);
          const changes = {
            ...(f.maxTx ? { maxPerTx: toAtomic(f.maxTx) } : {}),
            ...(f.daily ? { dailyCap: toAtomic(f.daily) } : {}),
            ...(f.total ? { totalCap: toAtomic(f.total) } : {}),
            ...(f.approvalAbove ? { approvalThreshold: toAtomic(f.approvalAbove) } : {}),
            ...(f.recipients ? { recipientAllowlistOnly: true } : {}),
            ...(f.categories ? { categoryAllowlistOnly: true } : {}),
          };
          const txs: string[] = [];
          if (Object.keys(changes).length) txs.push((await cp.policy.updateSession(key, changes)).txHash);
          if (f.recipients)
            txs.push(
              ...(await cp.policy.setRecipients(
                key,
                ids(f.recipients).map((x) => BigInt(x)),
                true,
              )),
            );
          if (f.categories) txs.push(...(await cp.policy.setCategories(key, ids(f.categories), true)));
          if (!txs.length)
            throw new CliError(
              'VALIDATION_ERROR',
              'nothing to update (pass --max-tx, --daily, --total, --approval-above, --recipients or --categories)',
            );
          return { data: { sessionKey: key, txs }, text: `✓ session ${short(key)} updated · ${txs.length} tx` };
        },
      ),
    );

  session
    .command('revoke <key>')
    .description('revoke a session at once (permanent; funds stay in your vault)')
    .action(
      wrap(async (ctx, ref: string) => {
        const cp = ctx.sdk();
        const key = sessionAddress(ctx, ref);
        const tx = await cp.policy.revoke(key);
        return { data: { sessionKey: key, txHash: tx }, text: `✓ session ${short(key)} revoked · tx ${short(tx)}` };
      }),
    );

  for (const [cmd, fn, done] of [
    ['freeze', 'freeze', 'all your sessions are frozen (withdrawals still work)'],
    ['unfreeze', 'unfreeze', 'your sessions are active again'],
  ] as const) {
    policy
      .command(cmd)
      .description(cmd === 'freeze' ? 'emergency stop: freeze every session of this owner' : 'lift the freeze')
      .action(
        wrap(async (ctx) => {
          const tx = await ctx.sdk().policy[fn]();
          return { data: { txHash: tx }, text: `✓ ${done} · tx ${short(tx)}` };
        }),
      );
  }

  policy
    .command('refunds')
    .command('claim [paymentId]')
    .description('credit refunded vault payments back to your vault balance (the keeper also does this)')
    .action(
      wrap(async (ctx, pid?: string) => {
        const cp = ctx.sdk();
        const candidates: Hex32[] = [];
        if (pid) {
          if (!/^0x[0-9a-fA-F]{64}$/.test(pid)) throw new CliError('VALIDATION_ERROR', 'paymentId must be 0x + 64 hex');
          candidates.push(pid as Hex32);
        } else {
          const agent = ctx.config().agentId;
          if (!agent) throw new CliError('VALIDATION_ERROR', 'pass a paymentId (or set a default agentId)');
          const h = await cp.payments.history({ agentId: BigInt(agent), role: 'payer', limit: 100 });
          for (const p of h.data)
            if (BigInt(String(p.refundedAtomic ?? '0')) > 0n) candidates.push(p.paymentId as Hex32);
        }
        const claimed: Array<{ paymentId: string; txHash: string }> = [];
        for (const id of candidates) {
          const spend = (await cp.publicClient.readContract({
            address: cp.policy.address(),
            abi: (await import('@chainpe-aevum/shared')).paymentPolicyAbi,
            functionName: 'spends',
            args: [id],
          })) as readonly [Address, Address, Address, bigint, bigint];
          if (/^0x0{40}$/i.test(spend[0])) {
            if (pid) throw new CliError('UnknownSpend', `payment ${id} was not made by the vault [UnknownSpend]`);
            continue;
          }
          try {
            claimed.push({ paymentId: id, txHash: await cp.policy.claimRefund(id) });
          } catch (e) {
            if (pid)
              throw new CliError(
                'NothingToClaim',
                `nothing to claim for ${id}: the refund was already credited [NothingToClaim]`,
              );
            void e;
          }
        }
        return {
          data: { claimed },
          text: claimed.length
            ? claimed.map((c) => `✓ claimed ${short(c.paymentId)} · tx ${short(c.txHash)}`).join('\n')
            : 'nothing to claim',
        };
      }),
    );

  policy
    .command('approve <intentId>')
    .description('owner: review a payment waiting for your approval and sign OwnerApproval')
    .action(
      wrap(async (ctx, intentId: string) => {
        const cp = ctx.sdk();
        const api = cp.requireApi();
        const i = await api.typed.call('getIntent', { params: { intentId } });
        if (!i.viaPolicy) throw new CliError('VALIDATION_ERROR', `intent ${intentId} is not a vault payment`);
        const amount = BigInt(String(i.intent.amount));
        const payee = String(i.intent.payeeAgentId);
        const t = await api.typed.call('getTrust', { params: { agentId: payee } }).catch(() => null);
        const summary = `pay ${usd(amount)} to agent #${payee}${t ? ` (trust ${t.score}/100, confidence ${t.confidence})` : ' (no trust score yet)'} in ${String(i.intent.mode) === '1' ? 'escrow' : 'direct'} mode`;
        if (i.status !== 'awaiting_approval')
          throw new CliError('VALIDATION_ERROR', `intent ${intentId} is ${i.status}; nothing to approve`);
        if (amount > SPEND_CONFIRM_LIMIT && !ctx.opts.yesSpend)
          throw new CliError('CONFIRMATION_REQUIRED', `${summary}: above 1 tUSD8, pass --yes-spend to approve`);
        if (!ctx.opts.yes && !ctx.opts.yesSpend)
          throw new CliError('CONFIRMATION_REQUIRED', `${summary}: pass --yes to approve`);
        const r = await cp.policy.approve(intentId);
        return {
          data: { intentId, status: r.status, amountAtomic: amount.toString(), payeeAgentId: payee },
          text: `✓ approved: ${summary} · the relayer submits it now`,
        };
      }),
    );

  policy
    .command('evaluate')
    .description('what your session would do with a payment (previewPay + the reason in plain words)')
    .requiredOption('--session <key>', 'session key address or keystore name')
    .requiredOption('--agent <payee>', 'payee agent id')
    .requiredOption('--amount <tUSD8>')
    .option(
      '--service <serviceId>',
      'the payee service (default: its active service at this price, else the first active one)',
    )
    .option('--mode <mode>', 'direct | escrow (default: escrow when the service accepts it)')
    .action(
      wrap(async (ctx, f: { session: string; agent: string; amount: string; service?: string; mode?: string }) => {
        const cp = ctx.sdk({ withAccount: false });
        const key = sessionAddress(ctx, f.session);
        const payee = agentIdOf(f.agent, ctx);
        const amount = toAtomic(f.amount);
        const sess = await cp.policy.getSession(key);
        if (!sess) policyError('SessionNotFound');
        let serviceId = f.service as Hex32 | undefined;
        if (!serviceId) {
          const ins = (await cp.agents.inspect(payee)) as {
            services: Array<{ serviceId: Hex32; priceAtomic: string; active: boolean }>;
          };
          const active = ins.services.filter((x) => x.active);
          serviceId = (active.find((x) => BigInt(x.priceAtomic) === amount) ?? active[0])?.serviceId;
          if (!serviceId) throw new CliError('NOT_FOUND', `agent #${payee} has no active service`);
        }
        const svc = await cp.services.getOnChain(serviceId);
        const mode = f.mode ?? ((svc.modes & 2) !== 0 ? 'escrow' : 'direct');
        const now = (await cp.publicClient.getBlock()).timestamp;
        const zero = `0x${'00'.repeat(32)}` as Hex32;
        const d = await cp.policy.preview(
          {
            requestId: zero,
            payerAgentId: sess.config.agentId,
            payeeAgentId: payee,
            serviceId,
            payer: cp.policy.address(),
            payTo: svc.payTo,
            amount,
            mode: mode === 'escrow' ? 1 : 0,
            validAfter: now - 60n,
            validBefore: now + 600n,
            salt: zero,
          },
          key,
        );
        return {
          data: { ...d, serviceId, mode },
          text: d.ok
            ? d.needsOwnerApproval
              ? `allowed with owner approval (${d.tier} tier): ${d.reasonText}`
              : `allowed (${d.tier} tier)`
            : (d.reasonText ?? `blocked [${d.reason}]`),
        };
      }),
    );

  // ------------------------------------------------------------------ reputation
  const reputation = program.command('reputation').description('ERC-8004 feedback (counted and uncounted)');
  reputation
    .command('show <agentId>')
    .option('--all', 'include uncounted feedback')
    .action(
      wrap(async (ctx, id: string, f: { all?: boolean }) => {
        const cp = ctx.sdk({ withAccount: false });
        const agentId = agentIdOf(id, ctx);
        const [summary, list] = await Promise.all([
          cp.reputation.summary(agentId),
          cp.reputation.list(agentId, f.all ? {} : { counted: true }),
        ]);
        const lines = [
          `Agent #${agentId}: ${summary.counted} counted of ${summary.total} feedback${summary.meanValue !== null ? `, mean ${summary.meanValue}` : ''}`,
          ...list.data.map(
            (x) =>
              `  ${x.value.padStart(3)}  ${x.client}  ${x.counted ? 'counted' : `not counted (${x.rejectionReason ?? '?'})`}${x.revoked ? ' revoked' : ''}`,
          ),
        ];
        return { data: { summary, feedback: list.data }, text: lines.join('\n') };
      }),
    );
  reputation
    .command('give <requestId> <value>')
    .description('rate a finished request 0–100 (from your key, or --session for a vault payment)')
    .option('--comment <text>')
    .option('--session <key>', 'the session key that paid (keystore name or address)')
    .action(
      wrap(async (ctx, rid: string, value: string, f: { comment?: string; session?: string }) => {
        if (!/^\d{1,3}$/.test(value) || parseInt(value, 10) > 100)
          throw new CliError('VALIDATION_ERROR', 'value must be 0..100');
        if (!/^0x[0-9a-fA-F]{64}$/.test(rid)) throw new CliError('VALIDATION_ERROR', 'requestId must be 0x + 64 hex');
        const cp = f.session ? ctx.sdk({ withAccount: false }) : ctx.sdk();
        const tx = await cp.reputation.give(
          rid as Hex32,
          parseInt(value, 10),
          f.comment,
          f.session ? { from: sessionAccount(ctx, f.session) } : {},
        );
        return {
          data: { requestId: rid, value: parseInt(value, 10), txHash: tx },
          text: `✓ feedback ${value} sent · tx ${short(tx)}`,
        };
      }),
    );
  reputation
    .command('respond <agentId> <client> <index>')
    .requiredOption('--text <text>')
    .action(
      wrap(async (ctx, id: string, client: string, index: string, f: { text: string }) => {
        if (!isAddr(client)) throw new CliError('VALIDATION_ERROR', 'client must be an address');
        if (!/^\d{1,19}$/.test(index)) throw new CliError('VALIDATION_ERROR', 'index must be a feedback index');
        const tx = await ctx.sdk().reputation.respond(agentIdOf(id, ctx), client as Address, BigInt(index), f.text);
        return { data: { txHash: tx }, text: `✓ response appended · tx ${short(tx)}` };
      }),
    );

  // ------------------------------------------------------------------ trust evaluate / history
  trust
    .command('evaluate <agentId>')
    .description('full trust report, and what your session would do with --amount and --session')
    .option('--amount <tUSD8>')
    .option('--session <key>', 'session key address or keystore name')
    .action(
      wrap(async (ctx, id: string, f: { amount?: string; session?: string }) => {
        const cp = ctx.sdk({ withAccount: false });
        const agentId = agentIdOf(id, ctx);
        const e = await cp.trust.evaluate(agentId, {
          ...(f.amount ? { amount: toAtomic(f.amount) } : {}),
          ...(f.session ? { sessionKey: sessionAddress(ctx, f.session) } : {}),
        });
        const r = e.report;
        const lines = [
          `Agent #${agentId} trust ${r.score}/100 (${r.band}), confidence ${r.confidence} · model v${r.modelVersion}`,
          ...(r.explanation ? [r.explanation] : []),
          ...(r.flags ?? []).map((x) => `flag ${String(x.code)}: ${String(x.sentence ?? '')}`),
        ];
        if (e.decision)
          lines.push(
            e.decision.ok
              ? `your session: allowed (${e.decision.tier} tier)${e.decision.needsOwnerApproval ? ', needs owner approval' : ''}`
              : `your session: ${e.decision.reasonText}`,
          );
        return { data: { report: r, decision: e.decision ?? null }, text: lines.join('\n') };
      }),
    );
  trust
    .command('history <agentId>')
    .option('--days <n>', 'window', '30')
    .action(
      wrap(async (ctx, id: string, f: { days: string }) => {
        if (!/^\d{1,4}$/.test(f.days)) throw new CliError('VALIDATION_ERROR', '--days must be a number of days');
        const agentId = agentIdOf(id, ctx);
        const from = new Date(Date.now() - parseInt(f.days, 10) * 86_400_000);
        const h = await ctx.sdk({ withAccount: false }).trust.history(agentId, { from });
        const pts = [...h.data].reverse() as Array<{ score: number; confidence: number; computedAt: string }>;
        const bars = '▁▂▃▄▅▆▇█';
        const spark = pts.map((p) => bars[Math.min(7, Math.floor((p.score / 100) * 8))]).join('');
        const table = pts
          .map((p) => `  ${p.computedAt}  ${String(p.score).padStart(3)}  confidence ${p.confidence}`)
          .join('\n');
        return {
          data: h,
          text: pts.length
            ? `Agent #${agentId} ${spark}\n${table}`
            : `Agent #${agentId}: no scores in the last ${f.days} days`,
        };
      }),
    );
}

export { sessionAccount, sessionAddress };
