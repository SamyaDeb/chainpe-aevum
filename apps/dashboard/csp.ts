/**
 * Content-Security-Policy for the dashboard ("Security", T27).
 * Built once at build time from the shared network definitions and the VITE_* env: never a hand-typed RPC or address.
 *
 * - default-src 'self'; scripts only from the bundle (no inline script, no eval).
 * - connect-src: the API (same origin by default), the RPCs of the networks the build may talk to, WalletConnect only when a
 *   project id is configured.
 * - style-src needs 'unsafe-inline': RainbowKit injects its theme variables as a <style> element (no nonce support). Our own code
 *   never uses dangerouslySetInnerHTML.
 * - img-src https: + data: (agent images are https only, rendered with referrerpolicy=no-referrer; wallet icons are data: URIs).
 */
import { NETWORKS } from '@chainpe-aevum/shared/browser';

export interface CspEnv {
  VITE_API_URL?: string;
  VITE_MOCK?: string;
  VITE_WALLETCONNECT_PROJECT_ID?: string;
  VITE_ALLOW_LOCAL_CHAIN?: string;
  /** extra connect-src origins, space separated (e.g. an API-side AEVUM_RPC_URL override) */
  VITE_CSP_CONNECT_EXTRA?: string;
}

const WALLETCONNECT = [
  'https://*.walletconnect.com',
  'wss://*.walletconnect.com',
  'https://*.walletconnect.org',
  'wss://*.walletconnect.org',
  'https://*.reown.com',
  'wss://*.reown.com',
];

function origin(url: string): string | null {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

export function connectSources(env: CspEnv, dev: boolean): string[] {
  const out = new Set<string>(["'self'"]);
  if (env.VITE_MOCK === '1') return [...out]; // mock mode talks to nothing
  const api = env.VITE_API_URL ? origin(env.VITE_API_URL) : null; // relative /v1 = same origin
  if (api) {
    out.add(api);
    out.add(api.replace(/^http/, 'ws')); // /v1/ws
  }
  const nets = [NETWORKS['aevum-testnet'], ...(dev || env.VITE_ALLOW_LOCAL_CHAIN === '1' ? [NETWORKS.local] : [])];
  for (const n of nets) {
    for (const u of [n.rpcUrl, n.wsUrl]) {
      const o = u ? origin(u) : null;
      if (o) out.add(o);
    }
  }
  for (const extra of (env.VITE_CSP_CONNECT_EXTRA ?? '').split(/\s+/).filter(Boolean)) {
    const o = origin(extra);
    if (o) out.add(o);
  }
  if (env.VITE_WALLETCONNECT_PROJECT_ID) WALLETCONNECT.forEach((w) => out.add(w));
  return [...out];
}

export function buildCsp(env: CspEnv, dev = false): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https: data:",
    "font-src 'self'",
    `connect-src ${connectSources(env, dev).join(' ')}`,
    env.VITE_WALLETCONNECT_PROJECT_ID
      ? 'frame-src https://verify.walletconnect.com https://verify.walletconnect.org'
      : "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}

/** Headers for `vite preview` / a static host: the meta tag cannot carry frame-ancestors. */
export function securityHeaders(env: CspEnv): Record<string, string> {
  return {
    'Content-Security-Policy': `${buildCsp(env)}; frame-ancestors 'none'`,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  };
}
