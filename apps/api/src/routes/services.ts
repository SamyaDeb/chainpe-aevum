/** Services: metadata upload, service read, discovery (discovery.ts), request service (quote + intent). */
import { sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { randomBytes32, validateDocument, type Address, type Hex32 } from '@chainpe-aevum/shared';
import { principal, requireAuth, requireFreshIndex, requireScope } from '../auth/index.ts';
import { h, type Ctx } from '../app.ts';
import { buildIntent, intentToJson } from '../domain/intents.ts';
import { isVault, readSession, spendTypedJson } from '../domain/vault.ts';
import { acceptedModes, quote, type ServiceRow } from '../domain/quotes.ts';
import { ApiError } from '../errors.ts';
import { discover } from './discovery.ts';
import { storeDocument } from './evidence.ts';
import { cs, idempotent, one, parse, zAddress, zBytes32, zDecimal } from './util.ts';

export async function getServiceRow(ctx: Ctx, serviceId: string) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(serviceId)) throw new ApiError('VALIDATION_ERROR', 'serviceId must be 0x + 64 hex');
  return one<ServiceRow & Record<string, unknown>>(
    ctx,
    sql`SELECT s.service_id, s.agent_id::text, s.name, s.category_hash, s.category_slug, s.pay_to, s.token, s.price_atomic::text,
          s.modes, s.required_validator, s.min_validation_score, s.completion_window_s, s.review_window_s, s.endpoint, s.metadata_uri,
          s.metadata_hash, s.metadata, s.metadata_valid, s.active, s.version, s.availability_24h::text, s.finality, a.name AS provider_name
        FROM agent_services s LEFT JOIN agents a ON a.chain_id = s.chain_id AND a.agent_id = s.agent_id
        WHERE s.chain_id = ${ctx.cfg.chainId} AND s.service_id = ${serviceId.toLowerCase()}`,
    `service ${serviceId} is not indexed`,
  );
}

export function serviceJson(s: ServiceRow & Record<string, unknown>) {
  return {
    serviceId: s.service_id,
    agentId: s.agent_id,
    name: s.name,
    category: s.category_slug ?? null,
    categoryHash: s.category_hash,
    payTo: cs(s.pay_to),
    token: cs(s.token as string),
    priceAtomic: s.price_atomic,
    modes: acceptedModes(s.modes),
    validator: cs(s.required_validator),
    minValidationScore: s.min_validation_score,
    completionWindowS: s.completion_window_s,
    reviewWindowS: s.review_window_s,
    endpoint: s.endpoint,
    metadataURI: s.metadata_uri,
    metadataHash: s.metadata_hash,
    metadataValid: s.metadata_valid,
    metadata: s.metadata ?? null,
    active: s.active,
    version: s.version,
    availability24h: s.availability_24h ?? null,
    finality: s.finality,
    provider: { agentId: s.agent_id, name: s.provider_name ?? null },
  };
}

export function serviceRoutes(ctx: Ctx): Router {
  const r = Router();
  r.post(
    '/services/metadata',
    requireAuth,
    requireScope('services:write'),
    h(async (req, res) => {
      const v = validateDocument('service-metadata', req.body);
      if (!v.ok)
        throw new ApiError('VALIDATION_ERROR', 'metadata does not match service-metadata.schema.json', {
          issues: v.errors,
        });
      const s = await storeDocument(ctx, req.body, principal(res)!.userId);
      res.status(201).json({ uri: s.uri, hash: s.hash });
    }),
  );
  r.get(
    '/services',
    h(async (req, res) => res.json(await discover(ctx, req.query))),
  );
  r.get(
    '/services/:serviceId',
    h(async (req, res) => {
      res.json(serviceJson(await getServiceRow(ctx, String(req.params.serviceId))));
    }),
  );
  r.post(
    '/services/:serviceId/requests',
    requireAuth,
    requireScope('intents:write'),
    requireFreshIndex(ctx.auth),
    idempotent(ctx),
    h(async (req, res) => {
      if (ctx.env.PAYMENTS_DISABLED === '1')
        throw new ApiError('PAYMENTS_DISABLED', 'payments are disabled by the operator');
      const b = parse(
        z.strictObject({
          consumerAgentId: zDecimal.optional(),
          payer: zAddress,
          inputHash: zBytes32,
          mode: z.enum(['direct', 'escrow']).optional(),
          clientNonce: zBytes32,
          /** PaymentPolicy payments (payer = the vault): the session key that will sign Spend */
          sessionKey: zAddress.optional(),
        }),
        req.body,
      );
      const viaPolicy = isVault(ctx.cfg, b.payer);
      if (b.sessionKey && !viaPolicy)
        throw new ApiError('VALIDATION_ERROR', 'sessionKey is only for PaymentPolicy payments (payer = the vault)');
      if (viaPolicy && !b.sessionKey)
        throw new ApiError('VALIDATION_ERROR', 'a PaymentPolicy payment needs the sessionKey that will sign it');
      let consumerAgentId = b.consumerAgentId;
      if (viaPolicy) {
        const sess = await readSession(ctx.client, ctx.cfg, b.sessionKey as Address);
        if (!sess)
          throw new ApiError('POLICY_REJECTED', 'no PaymentPolicy session for this key', { reason: 'SessionNotFound' });
        consumerAgentId ??= sess.cfg.agentId.toString(); // the session's payer agent (AgentMismatch otherwise)
      }
      const s = await getServiceRow(ctx, String(req.params.serviceId));
      const q = quote(s, b.mode);
      const nowS = BigInt(Math.floor(ctx.now().getTime() / 1000));
      const built = buildIntent({
        cfg: ctx.cfg,
        serviceId: s.service_id as Hex32,
        payeeAgentId: BigInt(s.agent_id),
        payerAgentId: BigInt(consumerAgentId ?? '0'),
        payer: b.payer.toLowerCase() as Address,
        payTo: s.pay_to as Address,
        amount: BigInt(s.price_atomic),
        mode: q.mode,
        clientNonce: b.clientNonce.toLowerCase() as Hex32,
        salt: randomBytes32(),
        nowS,
      });
      const rid = built.intent.requestId;
      const payer = b.payer.toLowerCase();
      const payerAgentId = built.intent.payerAgentId.toString();
      // the request key is (requestId, payer, payerAgentId); another payer's payment with this requestId is not ours
      const paid = (
        await ctx.db.execute(
          sql`SELECT payment_id FROM service_requests WHERE chain_id = ${ctx.cfg.chainId} AND request_id = ${rid}
                AND payer = ${payer} AND payer_agent_id = ${payerAgentId}::numeric AND payment_id IS NOT NULL`,
        )
      ).rows;
      if (paid.length > 0)
        throw new ApiError('REQUEST_ALREADY_PAID', 'this request is already paid; use a new clientNonce');
      await ctx.db.transaction(async (t) => {
        await t.execute(sql`
          INSERT INTO service_requests (chain_id, request_id, service_id, provider_agent_id, consumer_agent_id, payer, payer_agent_id,
            mode, status, amount_atomic, input_hash)
          VALUES (${ctx.cfg.chainId}, ${rid}, ${s.service_id}, ${s.agent_id}, ${consumerAgentId === '0' ? null : (consumerAgentId ?? null)},
            ${payer}, ${payerAgentId}::numeric, ${q.mode}, 'quoted', ${s.price_atomic}::numeric, ${b.inputHash.toLowerCase()})
          ON CONFLICT (chain_id, request_id, payer, payer_agent_id) DO UPDATE SET mode = EXCLUDED.mode, amount_atomic = EXCLUDED.amount_atomic,
            input_hash = EXCLUDED.input_hash, updated_at = now() WHERE service_requests.payment_id IS NULL`);
        // a new quote for the same request supersedes the previous unsubmitted intent
        await t.execute(sql`
          UPDATE payment_intents SET status = 'cancelled', updated_at = now()
          WHERE chain_id = ${ctx.cfg.chainId} AND request_id = ${rid} AND status IN ('created','awaiting_approval','signed')`);
        await t.execute(sql`
          INSERT INTO payment_intents (chain_id, intent_hash, request_id, target, via_policy, session_key, spend_deadline, intent,
            amount_atomic, status, valid_before, created_by, idempotency_key)
          VALUES (${ctx.cfg.chainId}, ${built.paymentId}, ${rid}, ${built.target.toLowerCase()}, ${viaPolicy},
            ${viaPolicy ? b.sessionKey!.toLowerCase() : null}, ${viaPolicy ? built.intent.validBefore.toString() : null}::numeric,
            ${JSON.stringify(intentToJson(built.intent))}::jsonb, ${s.price_atomic}::numeric, 'created',
            ${new Date(parseInt(built.intent.validBefore.toString(), 10) * 1000).toISOString()}, ${principal(res)!.userId}, NULL)`);
      });
      // vault payments: the session key signs Spend(sessionKey, intentHash on the target, target, deadline = intent validBefore)
      const typedData = viaPolicy
        ? spendTypedJson(ctx.cfg, {
            sessionKey: b.sessionKey as Address,
            intentHash: built.paymentId,
            target: built.target,
            deadline: built.intent.validBefore,
          })
        : built.typedData;
      const intentRow = await one<{ id: string }>(
        ctx,
        sql`SELECT id FROM payment_intents WHERE intent_hash = ${built.paymentId}`,
        'intent',
      );
      res.status(201).json({
        requestId: rid,
        intentId: intentRow.id,
        paymentId: built.paymentId,
        target: cs(built.target),
        quote: { ...q, payTo: cs(q.payTo), validator: cs(q.validator) },
        intent: intentToJson(built.intent),
        viaPolicy,
        ...(viaPolicy ? { sessionKey: cs(b.sessionKey!), spendDeadline: built.intent.validBefore.toString() } : {}),
        typedData,
      });
    }),
  );
  return r;
}
