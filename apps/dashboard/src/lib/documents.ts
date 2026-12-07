/**
 * Documents behind on-chain pointers (screens 3, 5, 7): registration files (agentURI), service metadata (metadataURI + metadataHash),
 * feedback reasons. Pure helpers; the screens fetch only through the API (CSP: no third-party fetches from the browser).
 */
import { keccak256, toBytes } from 'viem';

export const ZERO32 = `0x${'0'.repeat(64)}`;
export const MAX_DOC_CHARS = 262_144;

/** `…/v1/evidence/0x<64>` (the ChainPe content-addressed store) → the hash; anything else → null. */
export function storeHashOf(uri: string | null | undefined): string | null {
  const m = uri ? /\/v1\/evidence\/(0x[0-9a-fA-F]{64})$/.exec(uri) : null;
  return m ? m[1]!.toLowerCase() : null;
}

export type DecodedUri =
  | { kind: 'data'; doc: unknown }
  | { kind: 'store'; hash: string }
  | { kind: 'external'; href: string }
  | { kind: 'invalid'; reason: string };

/** How the dashboard can read an agentURI: inline data: URI, the ChainPe store, or only as a link. */
export function decodeAgentUri(uri: string | null | undefined): DecodedUri {
  if (!uri) return { kind: 'invalid', reason: 'No agentURI is set.' };
  if (uri.length > MAX_DOC_CHARS * 2) return { kind: 'invalid', reason: 'The agentURI is larger than 256 KB.' };
  const data = /^data:application\/json(;charset=utf-8)?(;base64)?,(.*)$/is.exec(uri);
  if (data) {
    try {
      const body = data[2]
        ? new TextDecoder().decode(Uint8Array.from(atob(data[3]!), (c) => c.charCodeAt(0)))
        : decodeURIComponent(data[3]!);
      return { kind: 'data', doc: JSON.parse(body) as unknown };
    } catch {
      return { kind: 'invalid', reason: 'The data: URI does not contain valid JSON.' };
    }
  }
  const h = storeHashOf(uri);
  if (h) return { kind: 'store', hash: h };
  if (/^(https|ipfs):\/\//i.test(uri)) return { kind: 'external', href: uri };
  return { kind: 'invalid', reason: `Unsupported URI scheme: ${uri.slice(0, 40)}` };
}

/** keccak256 of the exact text the API stores (JSON.stringify of the body, apps/api storeDocument). */
export const docHash = (doc: unknown) => keccak256(toBytes(JSON.stringify(doc)));

export type HashCheck =
  | { state: 'none'; text: string }
  | { state: 'match'; text: string }
  | { state: 'mismatch'; text: string }
  | { state: 'indexer-ok'; text: string }
  | { state: 'indexer-bad'; text: string }
  | { state: 'pending'; text: string };

/**
 * metadataHash (on-chain) vs the document. For documents in the ChainPe store the dashboard recomputes keccak256 itself;
 * for other hosts it reports the indexer's verdict (metadata_valid = keccak256 of the fetched bytes equals metadataHash + schema).
 */
export function metadataHashCheck(
  s: Record<string, unknown>,
  stored: { doc: unknown } | 'loading' | 'missing' | null,
): HashCheck {
  const hash = typeof s.metadataHash === 'string' ? s.metadataHash.toLowerCase() : '';
  const uri = typeof s.metadataURI === 'string' ? s.metadataURI : '';
  if (!hash || hash === ZERO32 || !uri) return { state: 'none', text: 'No metadata document is registered on-chain.' };
  if (storeHashOf(uri)) {
    if (stored === 'loading') return { state: 'pending', text: 'Fetching the document from the ChainPe store…' };
    if (stored && stored !== 'missing') {
      const got = docHash(stored.doc);
      return got === hash
        ? {
            state: 'match',
            text: 'keccak256 of the stored document equals the on-chain metadataHash (checked in your browser).',
          }
        : {
            state: 'mismatch',
            text: `The stored document hashes to ${got.slice(0, 10)}…, not the on-chain ${hash.slice(0, 10)}…. Do not trust its fields.`,
          };
    }
    return { state: 'mismatch', text: 'The ChainPe store has no document for this hash.' };
  }
  return s.metadataValid === true
    ? {
        state: 'indexer-ok',
        text: 'The indexer fetched the document and its keccak256 equals the on-chain metadataHash.',
      }
    : {
        state: 'indexer-bad',
        text: 'The indexer could not match the document to the on-chain metadataHash (unreachable, changed, or invalid).',
      };
}

/** Feedback counting reasons (packages/trust-engine reputation.ts CountReason) in words. */
export const REJECTION_SENTENCES: Record<string, string> = {
  NO_ELIGIBILITY: 'the client never paid this agent for the request it names (no eligible payment)',
  CLIENT_MISMATCH: 'it was sent by an address that is not the paying client of that request',
  DUPLICATE_FOR_REQUEST: 'the same client already rated this request; only the first rating counts',
  REVOKED: 'the client revoked it',
  HASH_MISMATCH: 'the feedback file does not match the feedbackHash on-chain',
  TOO_LATE: 'it arrived more than 30 days after the job ended',
  FILE_UNAVAILABLE: 'its feedback file could not be fetched or is not valid',
};

export function rejectionSentence(code: string | null | undefined): string {
  if (!code) return 'not counted';
  return `not counted: ${REJECTION_SENTENCES[code] ?? code.toLowerCase().replace(/_/g, ' ')}`;
}

/** A short pretty-print for read-only viewers (never HTML). */
export function prettyJson(doc: unknown): string {
  const t = JSON.stringify(doc, null, 2);
  return t.length > MAX_DOC_CHARS ? `${t.slice(0, MAX_DOC_CHARS)}\n… (truncated)` : t;
}
