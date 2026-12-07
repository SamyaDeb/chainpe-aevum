/** Error envelope: { error: { code, message, details, requestId } }. */
import type { NextFunction, Request, Response } from 'express';
import { ChainPeError } from '@chainpe-aevum/shared';
import { z } from 'zod';

export const STATUS: Record<string, number> = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_AGENT_OWNER: 403,
  NOT_A_PARTY: 403,
  NOT_ARBITER: 403,
  SCOPE_MISSING: 403,
  NOT_FOUND: 404,
  IDEMPOTENCY_CONFLICT: 409,
  REQUEST_ALREADY_PAID: 409,
  REQUEST_AMBIGUOUS: 409,
  INTENT_EXISTS: 409,
  NOT_ELIGIBLE: 409,
  DISPUTE_CLOSED: 409,
  INTENT_EXPIRED: 410,
  SERVICE_INACTIVE: 422,
  PRICE_MISMATCH: 422,
  PAYTO_MISMATCH: 422,
  MODE_NOT_ACCEPTED: 422,
  POLICY_REJECTED: 422,
  INTENT_TOO_CLOSE_TO_EXPIRY: 422,
  INSUFFICIENT_BALANCE: 422,
  INSUFFICIENT_ALLOWANCE: 422,
  INVALID_SIGNATURE: 422,
  ACCOUNT_BLACKLISTED: 422,
  TOKEN_PAUSED: 422,
  RATE_LIMITED: 429,
  RPC_ERROR: 502,
  METADATA_FETCH_FAILED: 502,
  RELAYER_UNAVAILABLE: 503,
  RELAYER_OUT_OF_GAS: 503,
  INDEXER_LAGGING: 503,
  PAYMENTS_DISABLED: 503,
  X402_DISABLED: 503,
};

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
    readonly status = STATUS[code] ?? 500,
  ) {
    super(message);
  }
}

export function envelope(code: string, message: string, requestId: string, details?: Record<string, unknown>) {
  return { error: { code, message, ...(details ? { details } : {}), requestId } };
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  const requestId = String(res.locals.requestId ?? '');
  if (err instanceof ApiError) {
    res.status(err.status).json(envelope(err.code, err.message, requestId, err.details));
    return;
  }
  if (err instanceof z.ZodError) {
    res.status(400).json(
      envelope('VALIDATION_ERROR', 'request does not match the schema', requestId, {
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      }),
    );
    return;
  }
  const e = err as { type?: string; status?: number; message?: string };
  if (e?.type === 'entity.too.large') {
    res.status(413).json(envelope('VALIDATION_ERROR', 'body larger than the limit', requestId));
    return;
  }
  if (e?.type === 'entity.parse.failed') {
    res.status(400).json(envelope('VALIDATION_ERROR', 'body is not valid JSON', requestId));
    return;
  }
  if (err instanceof ChainPeError && STATUS[err.code]) {
    res.status(STATUS[err.code]!).json(envelope(err.code, err.message, requestId, err.details));
    return;
  }
  res.locals.log?.error({ err: err instanceof Error ? err.message : String(err) }, 'unhandled error');
  res.status(500).json(envelope('INTERNAL', 'internal error', requestId));
}
