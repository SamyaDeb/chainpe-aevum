/**
 * HTTP client for apps/api. Errors become ChainPeError { code, message, details }. `typed` is the client generated
 * from the OpenAPI source (./generated/api.ts): `api.typed.call('getPayment', { params: { paymentId } })`.
 */
import { ChainPeError } from '@chainpe-aevum/shared';
import { createApiClient } from './generated/api.ts';

export class ApiClient {
  readonly typed: ReturnType<typeof createApiClient>;
  constructor(
    readonly baseUrl: string,
    private readonly apiKey?: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.typed = createApiClient((method, path, body) => this.request(method, path, body));
  }

  /** INDEXER_LAGGING (503) is transient: the index catches up within a few blocks. Retried with backoff for up to ~10 s. */
  async request<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once<T>(method, path, body, headers);
      } catch (e) {
        if (!(e instanceof ChainPeError) || e.code !== 'INDEXER_LAGGING' || attempt >= 8) throw e;
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
  }

  private async once<T>(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, '')}${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (cause) {
      throw new ChainPeError('API_UNREACHABLE', `cannot reach the ChainPe API at ${this.baseUrl}`, undefined, cause);
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const e = (json as { error?: { code?: string; message?: string; details?: Record<string, unknown> } } | null)
        ?.error;
      throw new ChainPeError(e?.code ?? `HTTP_${res.status}`, e?.message ?? `HTTP ${res.status}`, {
        status: res.status,
        ...e?.details,
      });
    }
    return json as T;
  }

  get<T>(path: string) {
    return this.request<T>('GET', path);
  }
  post<T>(path: string, body?: unknown, headers?: Record<string, string>) {
    return this.request<T>('POST', path, body ?? {}, headers);
  }
  delete<T>(path: string) {
    return this.request<T>('DELETE', path);
  }
}
