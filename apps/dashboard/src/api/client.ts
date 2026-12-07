/**
 * Transport for the generated client (src/api/generated.ts, never edited by hand). Live mode: fetch with the SIWE session cookie.
 * Mock mode (VITE_MOCK=1): the in-memory router in ./mock, loaded lazily so it is not part of the live bundle.
 */
import { env } from '../env.ts';
import { createApiClient, type Requester } from './generated.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;
  readonly requestId: string | undefined;
  /** the parsed JSON body (e.g. /health returns its report with 503) */
  readonly body: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    details: Record<string, unknown> = {},
    requestId?: string,
    body?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.requestId = requestId;
    this.body = body;
  }

  static fromBody(status: number, body: unknown): ApiError {
    const e = (
      body as { error?: { code?: unknown; message?: unknown; details?: unknown; requestId?: unknown } } | undefined
    )?.error;
    const code = typeof e?.code === 'string' ? e.code : status === 0 ? 'NETWORK_ERROR' : `HTTP_${status}`;
    const message = typeof e?.message === 'string' ? e.message : `The API answered ${status}.`;
    const details = e?.details && typeof e.details === 'object' ? (e.details as Record<string, unknown>) : {};
    return new ApiError(
      status,
      code,
      message,
      details,
      typeof e?.requestId === 'string' ? e.requestId : undefined,
      body,
    );
  }
}

export function httpRequester(base: string, fetchImpl: typeof fetch = (...a) => fetch(...a)): Requester {
  return async (method, path, body) => {
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        credentials: 'include',
        headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (cause) {
      throw new ApiError(0, 'NETWORK_ERROR', `Cannot reach the API at ${base}. Is it running?`, {
        cause: String(cause),
      });
    }
    if (res.status === 204) return undefined;
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (!res.ok) throw ApiError.fromBody(res.status, json);
    return json;
  };
}

// a literal comparison, so a live build drops the mock router entirely
export const api = createApiClient(
  import.meta.env.VITE_MOCK === '1'
    ? async (method, path, body) => (await import('./mock/router.ts')).mockRequest(method, path, body)
    : httpRequester(env.apiUrl),
);
export type Api = typeof api;
export type { OperationResponses } from './generated.ts';
