/**
 * Policies. PaymentPolicy is the authority for every limit: these routes build unsigned owner txs
 * (the owner signs and sends them from their wallet), read the indexed mirror (spending_policies, policy_balances, policy_allowlists)
 * plus the live remaining caps, evaluate an intent against a session (previewPay + explanation, domain/policyEval.ts), and list the
 * payments waiting for the owner's approval.
 * Auth: a dashboard session or an API key; both resolve to the user's address, which is the owner the routes act for (an API key lets
 * `chainpe policy approve` on the owner's machine list and approve).
 */
import { sql } from 'drizzle-orm';
import { Router } from 'express';
import { encodeFunctionData, type Hex } from 'viem';
import { z } from 'zod';
import {
  MAX_ALLOWLIST_BATCH,
  categoryHash,
  identityRegistryAbi,
  paymentPolicyAbi,
  presetConfig,
  requireContract,
  sessionConfigFromJson,
  sessionConfigToJson,
  validateSessionConfig,
  type Address,
  type SessionConfig,
} from '@chainpe-aevum/shared';
import { principal, requireAuth } from '../auth/index.ts';
import { h, type Ctx } from '../app.ts';
import { intentFromJson } from '../domain/intents.ts';
import { evaluatePolicy } from '../domain/policyEval.ts';
import { ownerApprovalTypedJson, readSession, requirePolicy, spendTypedJson } from '../domain/vault.ts';
import { ApiError } from '../errors.ts';
import { cs, parse, rows, zAddress, zBytes32, zDecimal } from './util.ts';

const zU = zDecimal;
/** Partial SessionConfig in its JSON form (numbers as decimal strings). */
const zConfig = z
  .strictObject({
    maxPerTx: zU,
    dailyCap: zU,
    totalCap: zU,
    approvalThreshold: zU,
    validAfter: zU,
    expiry: zU,
    minTrustScore: zU,
    minConfidence: zU,
    maxScoreAge: zU,
    blockedRiskFlags: zU,
    fullTrustScore: zU,
    reducedMaxPerTx: zU,
    approvalBelowScore: zU,
    approvalBelowConfidence: zU,
    recipientAllowlistOnly: z.boolean(),
    categoryAllowlistOnly: z.boolean(),
    escrowOnly: z.boolean(),
  })
  .partial();
/** A category is a slug ("research") or its keccak256 hash. */
const zCategory = z.string().min(1).max(100);
const catValue = (c: string) => (/^0x[0-9a-fA-F]{64}$/.test(c) ? (c.toLowerCase() as Hex) : categoryHash(c));

type Tx = { to: Address; data: Hex; description: string };

function allowlistTxs(
  policy: Address,
  sessionKey: Address,
  kind: 'recipient' | 'category',
  values: string[],
  allowed: boolean,
): Tx[] {
  const out: Tx[] = [];
  for (let i = 0; i < values.length; i += MAX_ALLOWLIST_BATCH) {
    const chunk = values.slice(i, i + MAX_ALLOWLIST_BATCH);
    out.push(
      kind === 'recipient'
        ? {
            to: policy,
            data: encodeFunctionData({
              abi: paymentPolicyAbi,
              functionName: 'setRecipients',
              args: [sessionKey, chunk.map((x) => BigInt(x)), allowed],
            }),
            description: `setRecipients(${chunk.join(', ')}, ${allowed})`,
          }
        : {
            to: policy,
            data: encodeFunctionData({
              abi: paymentPolicyAbi,
              functionName: 'setCategories',
              args: [sessionKey, chunk.map(catValue), allowed],
            }),
            description: `setCategories(${chunk.join(', ')}, ${allowed})`,
          },
    );
  }
  return out;
}

const blockTime = async (ctx: Ctx) => (await ctx.client.getBlock({ blockTag: 'latest' })).timestamp;

function checkedConfig(c: SessionConfig, now: bigint): SessionConfig {
  const bad = validateSessionConfig(c, now);
  if (bad)
    throw new ApiError('VALIDATION_ERROR', `invalid session config: ${bad}`, {
      reason: 'InvalidSessionConfig',
      field: bad,
    });
  return c;
}

interface SessionRow {
  session_key: string;
  owner: string;
  agent_id: string;
  config: Record<string, unknown>;
  spent_total_atomic: string;
  active: boolean;
  frozen: boolean;
  label: string | null;
  created_block: string;
  updated_block: string;
  finality: string;
  balance_atomic: string | null;
}

export function policyRoutes(ctx: Ctx): Router {
  const r = Router();

  const sessionJson = async (s: SessionRow) => {
    const policy = requirePolicy(ctx.cfg);
    const key = s.session_key as Address;
    const read = (fn: string) =>
      ctx.client.readContract({
        address: policy,
        abi: paymentPolicyAbi,
        functionName: fn,
        args: [key],
      }) as Promise<bigint>;
    const [daily, total] = await Promise.all([read('dailyRemaining'), read('totalRemaining')]);
    const allow = await rows<{ kind: string; value: string; allowed: boolean }>(
      ctx,
      sql`SELECT kind, value, allowed FROM policy_allowlists WHERE chain_id = ${ctx.cfg.chainId} AND session_key = ${s.session_key}
          ORDER BY kind, value`,
    );
    const cfg = sessionConfigFromJson(s.config);
    const now = await blockTime(ctx);
    return {
      sessionKey: cs(s.session_key),
      owner: cs(s.owner),
      agentId: s.agent_id,
      config: sessionConfigToJson(cfg),
      spentTotalAtomic: s.spent_total_atomic,
      remaining: { dailyAtomic: daily.toString(), totalAtomic: total.toString() },
      ownerBalanceAtomic: s.balance_atomic ?? '0',
      active: s.active,
      frozen: s.frozen,
      expired: now > cfg.expiry,
      label: s.label,
      recipients: allow.filter((a) => a.kind === 'recipient' && a.allowed).map((a) => a.value),
      categories: allow.filter((a) => a.kind === 'category' && a.allowed).map((a) => a.value),
      createdBlock: parseInt(s.created_block, 10),
      updatedBlock: parseInt(s.updated_block, 10),
      finality: s.finality,
    };
  };
  const SESSION_SELECT = sql`
    SELECT p.session_key, p.owner, p.agent_id::text, p.config, p.spent_total_atomic::text, p.active, p.frozen, p.label,
      p.created_block::text, p.updated_block::text, p.finality, b.balance_atomic::text
    FROM spending_policies p LEFT JOIN policy_balances b ON b.chain_id = p.chain_id AND b.owner = p.owner`;

  r.post(
    '/policies/sessions/prepare',
    requireAuth,
    h(async (req, res) => {
      const policy = requirePolicy(ctx.cfg);
      const b = parse(
        z.strictObject({
          agentId: zDecimal,
          sessionKey: zAddress,
          preset: z.enum(['standard', 'strict', 'custom']).default('standard'),
          config: zConfig.default({}),
          recipients: z.array(zDecimal).max(500).optional(),
          categories: z.array(zCategory).max(500).optional(),
        }),
        req.body,
      );
      const user = principal(res)!.address as Address;
      const ok = (await ctx.client.readContract({
        address: requireContract(ctx.cfg, 'identityRegistry'),
        abi: identityRegistryAbi,
        functionName: 'isAuthorizedOrOwner',
        args: [user, BigInt(b.agentId)],
      })) as boolean;
      if (!ok) throw new ApiError('NOT_AGENT_OWNER', `you are not the owner or an operator of agent ${b.agentId}`);
      if (await readSession(ctx.client, ctx.cfg, b.sessionKey as Address))
        throw new ApiError('VALIDATION_ERROR', 'this session key is already used (revocation is permanent)', {
          reason: 'SessionExists',
        });
      const c = b.config;
      for (const k of ['maxPerTx', 'dailyCap', 'totalCap', 'expiry'] as const)
        if (c[k] === undefined) throw new ApiError('VALIDATION_ERROR', `config.${k} is required`);
      const base = presetConfig(b.preset, {
        agentId: BigInt(b.agentId),
        maxPerTx: BigInt(c.maxPerTx!),
        dailyCap: BigInt(c.dailyCap!),
        totalCap: BigInt(c.totalCap!),
        expiry: BigInt(c.expiry!),
      });
      const merged = sessionConfigFromJson({ ...sessionConfigToJson(base), ...c, agentId: b.agentId });
      if (b.recipients?.length) merged.recipientAllowlistOnly = c.recipientAllowlistOnly ?? true;
      if (b.categories?.length) merged.categoryAllowlistOnly = c.categoryAllowlistOnly ?? true;
      const cfg = checkedConfig(merged, await blockTime(ctx));
      const key = b.sessionKey as Address;
      const txs: Tx[] = [
        {
          to: policy,
          data: encodeFunctionData({ abi: paymentPolicyAbi, functionName: 'createSession', args: [key, cfg] }),
          description: `createSession(${key}, ${b.preset})`,
        },
        ...allowlistTxs(policy, key, 'recipient', b.recipients ?? [], true),
        ...allowlistTxs(policy, key, 'category', b.categories ?? [], true),
      ];
      res.json({ preset: b.preset, config: sessionConfigToJson(cfg), from: cs(user), tx: txs[0], txs });
    }),
  );

  r.post(
    '/policies/sessions/:sessionKey/update/prepare',
    requireAuth,
    h(async (req, res) => {
      const policy = requirePolicy(ctx.cfg);
      const key = parse(zAddress, String(req.params.sessionKey)) as Address;
      const b = parse(
        z.strictObject({
          config: zConfig.optional(),
          recipients: z.strictObject({ agentIds: z.array(zDecimal).min(1).max(500), allowed: z.boolean() }).optional(),
          categories: z.strictObject({ values: z.array(zCategory).min(1).max(500), allowed: z.boolean() }).optional(),
        }),
        req.body,
      );
      const sess = await readSession(ctx.client, ctx.cfg, key);
      if (!sess) throw new ApiError('NOT_FOUND', `no session ${key}`);
      const user = principal(res)!.address;
      if (sess.owner.toLowerCase() !== user.toLowerCase())
        throw new ApiError('FORBIDDEN', 'only the session owner can update it', { reason: 'NotSessionOwner' });
      if (!sess.active) throw new ApiError('POLICY_REJECTED', 'the session is revoked', { reason: 'SessionInactive' });
      const txs: Tx[] = [];
      let cfg: SessionConfig | null = null;
      if (b.config && Object.keys(b.config).length) {
        if ('agentId' in (b.config as Record<string, unknown>))
          throw new ApiError('VALIDATION_ERROR', 'agentId cannot change', { field: 'agentId' });
        cfg = checkedConfig(
          sessionConfigFromJson({ ...sessionConfigToJson(sess.cfg), ...b.config }),
          await blockTime(ctx),
        );
        txs.push({
          to: policy,
          data: encodeFunctionData({ abi: paymentPolicyAbi, functionName: 'updateSession', args: [key, cfg] }),
          description: `updateSession(${key})`,
        });
      }
      if (b.recipients)
        txs.push(...allowlistTxs(policy, key, 'recipient', b.recipients.agentIds, b.recipients.allowed));
      if (b.categories) txs.push(...allowlistTxs(policy, key, 'category', b.categories.values, b.categories.allowed));
      if (txs.length === 0)
        throw new ApiError('VALIDATION_ERROR', 'nothing to update (config, recipients or categories)');
      res.json({ from: cs(sess.owner), config: cfg ? sessionConfigToJson(cfg) : null, txs });
    }),
  );

  r.get(
    '/policies/sessions',
    requireAuth,
    h(async (_req, res) => {
      requirePolicy(ctx.cfg);
      const user = principal(res)!.address.toLowerCase();
      const list = await rows<SessionRow>(
        ctx,
        sql`${SESSION_SELECT} WHERE p.chain_id = ${ctx.cfg.chainId} AND p.owner = ${user} ORDER BY p.created_block DESC, p.session_key`,
      );
      const bal = await rows<{ balance_atomic: string; frozen: boolean }>(
        ctx,
        sql`SELECT balance_atomic::text, frozen FROM policy_balances WHERE chain_id = ${ctx.cfg.chainId} AND owner = ${user}`,
      );
      res.json({
        owner: cs(user),
        balanceAtomic: bal[0]?.balance_atomic ?? '0',
        frozen: bal[0]?.frozen ?? false,
        data: await Promise.all(list.map(sessionJson)),
      });
    }),
  );

  r.get(
    '/policies/sessions/:sessionKey',
    requireAuth,
    h(async (req, res) => {
      requirePolicy(ctx.cfg);
      const key = parse(zAddress, String(req.params.sessionKey)).toLowerCase();
      const [s] = await rows<SessionRow>(
        ctx,
        sql`${SESSION_SELECT} WHERE p.chain_id = ${ctx.cfg.chainId} AND p.session_key = ${key}`,
      );
      if (!s) throw new ApiError('NOT_FOUND', `no indexed session ${key}`);
      res.json(await sessionJson(s));
    }),
  );

  r.post(
    '/policies/evaluate',
    requireAuth,
    h(async (req, res) => {
      requirePolicy(ctx.cfg);
      const b = parse(
        z.strictObject({
          sessionKey: zAddress,
          intent: z.strictObject({
            requestId: zBytes32,
            payerAgentId: zDecimal,
            payeeAgentId: zDecimal,
            serviceId: zBytes32,
            payer: zAddress,
            payTo: zAddress,
            amount: zDecimal,
            mode: z.union([z.literal(0), z.literal(1), z.literal('0'), z.literal('1')]),
            validAfter: zDecimal,
            validBefore: zDecimal,
            salt: zBytes32,
          }),
        }),
        req.body,
      );
      const ev = await evaluatePolicy(ctx.client, ctx.cfg, intentFromJson(b.intent), b.sessionKey as Address);
      if (!ev.parity)
        ctx.log.warn(
          { sessionKey: b.sessionKey, reason: ev.reason, offchain: ev.offchainReason },
          'policy explanation differs from previewPay',
        );
      res.json(ev);
    }),
  );

  r.get(
    '/policies/approvals',
    requireAuth,
    h(async (_req, res) => {
      requirePolicy(ctx.cfg);
      const user = principal(res)!.address.toLowerCase();
      const list = await rows<{
        id: string;
        intent_hash: string;
        request_id: string;
        target: string;
        session_key: string;
        intent: Record<string, unknown>;
        amount_atomic: string;
        spend_deadline: string;
        valid_before: string;
        created_at: string;
        score: number | null;
        confidence: number | null;
        provider_name: string | null;
      }>(
        ctx,
        sql`SELECT i.id, i.intent_hash, i.request_id, i.target, i.session_key, i.intent, i.amount_atomic::text, i.spend_deadline::text,
              i.valid_before, i.created_at, t.score, t.confidence, a.name AS provider_name
            FROM payment_intents i
            JOIN spending_policies p ON p.chain_id = i.chain_id AND p.session_key = i.session_key
            LEFT JOIN LATERAL (SELECT score, confidence FROM trust_scores ts WHERE ts.chain_id = i.chain_id
              AND ts.agent_id = (i.intent->>'payeeAgentId')::numeric ORDER BY model_version DESC LIMIT 1) t ON true
            LEFT JOIN agents a ON a.chain_id = i.chain_id AND a.agent_id = (i.intent->>'payeeAgentId')::numeric
            WHERE i.chain_id = ${ctx.cfg.chainId} AND i.via_policy AND i.status = 'awaiting_approval' AND p.owner = ${user}
              AND i.valid_before > now()
            ORDER BY i.created_at`,
      );
      res.json({
        data: list.map((i) => {
          const m = {
            sessionKey: i.session_key as Address,
            intentHash: i.intent_hash as Hex,
            target: i.target as Address,
            deadline: BigInt(i.spend_deadline),
          };
          return {
            intentId: i.id,
            paymentId: i.intent_hash,
            requestId: i.request_id,
            sessionKey: cs(i.session_key),
            amountAtomic: i.amount_atomic,
            payeeAgentId: String(i.intent.payeeAgentId),
            payeeName: i.provider_name,
            serviceId: String(i.intent.serviceId),
            mode: String(i.intent.mode) === '1' ? 'escrow' : 'direct',
            trust: { score: i.score, confidence: i.confidence },
            validBefore: new Date(i.valid_before).toISOString(),
            createdAt: new Date(i.created_at).toISOString(),
            typedData: {
              spend: spendTypedJson(ctx.cfg, m),
              ownerApproval: ownerApprovalTypedJson(ctx.cfg, { ...m, owner: user as Address }),
            },
          };
        }),
      });
    }),
  );

  return r;
}
