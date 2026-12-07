/**
 * pino JSON logs: requestId per request; redaction of authorization, cookie, private keys and secrets;
 * any field whose name contains "signature" is truncated to its first 10 characters.
 */
import pino, { type Logger } from 'pino';

export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.authorization',
  '*.cookie',
  '*.privateKey',
  '*.private_key',
  '*.secret',
  '*.apiKey',
  '*.key',
  '*.password',
  '*.passphrase',
];

/** Truncate every *signature* field (any depth ≤ 6) to 10 chars + "…". */
export function truncateSignatures(v: unknown, depth = 0): unknown {
  if (depth > 6 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => truncateSignatures(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (/signature/i.test(k) && typeof x === 'string') out[k] = x.length > 10 ? `${x.slice(0, 10)}…` : x;
    else if (/secret|privatekey|private_key|passphrase/i.test(k)) out[k] = '[Redacted]';
    else out[k] = truncateSignatures(x, depth + 1);
  }
  return out;
}

export function createLogger(level = 'info', destination?: pino.DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: 'api' },
      redact: { paths: REDACT_PATHS, censor: '[Redacted]' },
      formatters: { log: (obj) => truncateSignatures(obj) as Record<string, unknown> },
    },
    destination,
  );
}
