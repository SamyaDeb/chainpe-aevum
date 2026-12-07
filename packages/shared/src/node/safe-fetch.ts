/**
 * SSRF-guarded HTTP client (T26, tests BE-SSRF-1..4).
 * Node only (exported from `@chainpe-aevum/shared/node`, never bundled for browsers).
 *
 * - https only, except in local mode (`allowHttp`);
 * - the host is resolved ONCE per hop; every address must be public (private, loopback, link-local, CGNAT, multicast, reserved,
 *   documentation, IPv4-mapped/NAT64 forms of those): any non-public A/AAAA record refuses the whole name;
 * - the socket connects to the validated address (custom `lookup`), so a DNS answer that changes later (rebinding) is never used;
 * - redirects are followed manually (max 3) and every target is validated again;
 * - 5 s total timeout, 1 MB body cap (Content-Length checked first, then counted while streaming);
 * - `data:` URIs are decoded locally (no network); `ipfs://` goes through the configured gateway (which is validated like any URL).
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { ChainPeError } from '../errors.ts';

export const SAFE_FETCH_DEFAULTS = {
  timeoutMs: 5_000,
  maxBytes: 1_048_576,
  maxRedirects: 3,
  ipfsGateway: 'https://ipfs.io/ipfs/',
} as const;

export type SafeFetchErrorCode =
  | 'SSRF_BLOCKED'
  | 'SCHEME_NOT_ALLOWED'
  | 'TOO_MANY_REDIRECTS'
  | 'RESPONSE_TOO_LARGE'
  | 'TIMEOUT'
  | 'DNS_FAILED'
  | 'FETCH_FAILED';

export class SafeFetchError extends ChainPeError {
  constructor(code: SafeFetchErrorCode, message: string, details?: Record<string, unknown>) {
    super(code, message, details);
    this.name = 'SafeFetchError';
  }
}

export interface SafeFetchOptions {
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /** local network only: allow http:// URLs. */
  allowHttp?: boolean;
  /** local network only: allow private/loopback addresses (providers on 127.0.0.1). Never in production. */
  allowPrivate?: boolean;
  /** Test hook: exact addresses treated as public (e.g. a test server on 127.0.0.1 standing in for a public host). */
  publicOverride?: readonly string[];
  /** DNS resolver (default: dns.lookup all). Injectable for tests. */
  resolve?: (host: string) => Promise<string[]>;
  ipfsGateway?: string;
}

export interface SafeFetchResult {
  url: string;
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Uint8Array;
  /** the address the final hop connected to */
  address: string | null;
}

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['100::', 64],
  ['2001:db8::', 32],
  ['2001::', 23],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

/** The IPv4 address embedded in an IPv4-mapped (::ffff:a.b.c.d / ::ffff:xxxx:xxxx) or NAT64 (64:ff9b::/96) IPv6 address. */
export function embeddedIpv4(ip: string): string | null {
  const lower = ip.toLowerCase();
  const m = /^(?:::ffff:|64:ff9b::)(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(lower);
  if (!m) return null;
  if (m[1]) return m[1];
  const hi = parseInt(m[2]!, 16);
  const lo = parseInt(m[3]!, 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** True when `ip` is not a public unicast address. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return blocked.check(ip, 'ipv4');
  if (v === 6) {
    const v4 = embeddedIpv4(ip);
    if (v4) return blocked.check(v4, 'ipv4');
    if (/^::ffff:/i.test(ip) || /^64:ff9b::/i.test(ip)) return true; // malformed mapped forms: refuse
    return blocked.check(ip, 'ipv6');
  }
  return true; // not an IP at all: refuse
}

async function defaultResolve(host: string): Promise<string[]> {
  const r = await dnsLookup(host, { all: true, verbatim: true });
  return r.map((x) => x.address);
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/** Validates one hop and returns the single address to connect to. */
async function validateHop(url: URL, o: SafeFetchOptions): Promise<string> {
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && o.allowHttp)) {
    throw new SafeFetchError('SCHEME_NOT_ALLOWED', `only https:// URLs are allowed (got ${url.protocol})`, {
      url: url.href,
    });
  }
  if (url.username || url.password) throw new SafeFetchError('SSRF_BLOCKED', 'URLs with credentials are not allowed');
  const host = stripBrackets(url.hostname);
  let addresses: string[];
  if (isIP(host)) addresses = [host];
  else {
    try {
      addresses = await (o.resolve ?? defaultResolve)(host);
    } catch (e) {
      throw new SafeFetchError('DNS_FAILED', `cannot resolve ${host}`, {
        cause: e instanceof Error ? e.message : String(e),
      });
    }
  }
  if (addresses.length === 0) throw new SafeFetchError('DNS_FAILED', `no address for ${host}`);
  if (!o.allowPrivate) {
    const bad = addresses.filter((a) => isPrivateAddress(a) && !o.publicOverride?.includes(a));
    if (bad.length > 0) {
      throw new SafeFetchError('SSRF_BLOCKED', `${host} resolves to a non-public address`, { host, addresses: bad });
    }
  }
  return addresses[0]!;
}

function decodeDataUri(uri: string, maxBytes: number): SafeFetchResult {
  const m = /^data:([^,]*?)(;base64)?,(.*)$/s.exec(uri);
  if (!m) throw new SafeFetchError('FETCH_FAILED', 'malformed data: URI');
  const body = m[2] ? Buffer.from(m[3]!, 'base64') : Buffer.from(decodeURIComponent(m[3]!), 'utf8');
  if (body.length > maxBytes) throw new SafeFetchError('RESPONSE_TOO_LARGE', `data: URI larger than ${maxBytes} bytes`);
  return {
    url: uri,
    status: 200,
    headers: { 'content-type': m[1] || 'text/plain' },
    body: new Uint8Array(body),
    address: null,
  };
}

function requestOnce(
  url: URL,
  address: string,
  o: Required<Pick<SafeFetchOptions, 'maxBytes'>> & SafeFetchOptions,
  deadline: number,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Uint8Array }> {
  return new Promise((resolve, reject) => {
    const family = isIP(address) === 6 ? 6 : 4;
    // pin the socket to the validated address: the name is never resolved again (DNS rebinding)
    const pinned: LookupFunction = (_host, opts, cb) => {
      if ((opts as { all?: boolean }).all)
        (cb as (e: null, a: Array<{ address: string; family: number }>) => void)(null, [{ address, family }]);
      else cb(null, address, family);
    };
    const mod = url.protocol === 'https:' ? https : http;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new SafeFetchError('TIMEOUT', 'request timed out'));
    const req = mod.request(
      url,
      {
        method: o.method ?? 'GET',
        headers: { 'user-agent': 'chainpe-aevum-fetcher/1', accept: 'application/json, */*;q=0.5', ...o.headers },
        lookup: pinned,
        servername: isIP(stripBrackets(url.hostname)) ? undefined : url.hostname,
        timeout: remaining,
        agent: false,
      },
      (res) => {
        const len = res.headers['content-length'];
        // a HEAD response announces the GET body's length but carries no body: the size limit applies to bodies only
        // (every cited page > 64 KB failed the validator's HEAD probe)
        if ((o.method ?? 'GET') !== 'HEAD' && len && /^\d+$/.test(len) && BigInt(len) > BigInt(o.maxBytes)) {
          res.destroy();
          return reject(new SafeFetchError('RESPONSE_TOO_LARGE', `response larger than ${o.maxBytes} bytes`));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > o.maxBytes) {
            res.destroy();
            req.destroy();
            reject(new SafeFetchError('RESPONSE_TOO_LARGE', `response larger than ${o.maxBytes} bytes`));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: new Uint8Array(Buffer.concat(chunks)) }),
        );
        res.on('error', (e) => reject(new SafeFetchError('FETCH_FAILED', e.message)));
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      reject(
        new SafeFetchError('TIMEOUT', `request timed out after ${o.timeoutMs ?? SAFE_FETCH_DEFAULTS.timeoutMs} ms`),
      );
    }, remaining);
    req.on('timeout', () => {
      req.destroy();
      reject(new SafeFetchError('TIMEOUT', 'request timed out'));
    });
    req.on('error', (e) => reject(e instanceof SafeFetchError ? e : new SafeFetchError('FETCH_FAILED', e.message)));
    req.on('close', () => clearTimeout(timer));
    req.end();
  });
}

/** GET (or HEAD) `input` with the SSRF guard. Throws SafeFetchError; never follows more than `maxRedirects` redirects. */
export async function safeFetch(input: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const o = {
    ...opts,
    timeoutMs: opts.timeoutMs ?? SAFE_FETCH_DEFAULTS.timeoutMs,
    maxBytes: opts.maxBytes ?? SAFE_FETCH_DEFAULTS.maxBytes,
    maxRedirects: opts.maxRedirects ?? SAFE_FETCH_DEFAULTS.maxRedirects,
  };
  if (input.startsWith('data:')) return decodeDataUri(input, o.maxBytes);
  let href = input.startsWith('ipfs://')
    ? `${o.ipfsGateway ?? SAFE_FETCH_DEFAULTS.ipfsGateway}${input.slice('ipfs://'.length).replace(/^ipfs\//, '')}`
    : input;
  const deadline = Date.now() + o.timeoutMs;
  for (let hop = 0; hop <= o.maxRedirects; hop++) {
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      throw new SafeFetchError('FETCH_FAILED', 'invalid URL');
    }
    const address = await validateHop(url, o);
    const res = await requestOnce(url, address, o, deadline);
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      href = new URL(res.headers.location, url).href;
      continue;
    }
    return { url: url.href, status: res.status, headers: res.headers, body: res.body, address };
  }
  throw new SafeFetchError('TOO_MANY_REDIRECTS', `more than ${o.maxRedirects} redirects`);
}

/** Fetch + JSON parse with a depth limit ("parsed with a depth limit"). */
export async function safeFetchJson(
  input: string,
  opts: SafeFetchOptions = {},
): Promise<{ json: unknown; bytes: Uint8Array; status: number }> {
  const r = await safeFetch(input, opts);
  if (r.status < 200 || r.status >= 300) {
    throw new SafeFetchError('FETCH_FAILED', `HTTP ${r.status}`, { status: r.status });
  }
  return { json: parseJsonLimited(Buffer.from(r.body).toString('utf8')), bytes: r.body, status: r.status };
}

/** JSON.parse that refuses nesting deeper than `maxDepth` (default 32). */
export function parseJsonLimited(text: string, maxDepth = 32): unknown {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{' || c === '[') {
      if (++depth > maxDepth) throw new SafeFetchError('FETCH_FAILED', `JSON nested deeper than ${maxDepth}`);
    } else if (c === '}' || c === ']') depth--;
  }
  return JSON.parse(text);
}
