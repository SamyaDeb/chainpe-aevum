/**
 * Funding graph inputs: inbound value transfers into the addresses of interest
 * (every owner / agentWallet in agent_wallets) → funding_transfers → agent_wallets.first_funder / first_funded_at.
 *
 *   - token stream: tUSD8 `Transfer(from, to, value)` logs with `to` ∈ addresses of interest, indexed up to head − confirmations
 *     (final blocks only), cursor `token` in indexer_cursors; a main-stream reorg also rolls this back (indexer.ts);
 *   - backfill job `funding.backfill` per new address: Blockscout (`/api/v2/addresses/{addr}/transactions`, `/internal-transactions`
 *     and `/token-transfers`) on networks with an explorer API, paged via `next_page_params`, rate-limited, through the SSRF-guarded
 *     fetch; on the local network (no explorer) a getLogs scan of the token from block 0.
 * faucet drips of native tQDAY are INTERNAL
 * transactions (the faucet contract calls the recipient), so both the transaction and internal-transaction lists are read.
 * Native rows use log_index −1 (top-level transaction) or −(1000 + i) (i-th internal call of the transaction).
 */
import { sql } from 'drizzle-orm';
import { parseAbiItem, type Address, type PublicClient } from 'viem';
import type { Db } from '@chainpe-aevum/db';
import { safeFetchJson, type SafeFetchOptions } from '@chainpe-aevum/shared/node';
import type { Q } from './projections.ts';

export const TRANSFER_EVENT = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

export interface FundingRow {
  txHash: string;
  logIndex: number;
  from: string;
  to: string;
  token: 'native' | 'tusd8';
  value: string;
  blockNumber: number;
  blockTime: string | null;
  source: 'log' | 'blockscout';
}

export async function insertFunding(q: Q, chainId: number, rows: FundingRow[]): Promise<number> {
  let n = 0;
  for (const r of rows) {
    if (!/^\d+$/.test(r.value) || r.value === '0') continue;
    const res = await q.execute(sql`
      INSERT INTO funding_transfers (chain_id, tx_hash, log_index, from_address, to_address, token, value_atomic, block_number, block_time, source, removed)
      VALUES (${chainId}, ${r.txHash.toLowerCase()}, ${r.logIndex}, ${r.from.toLowerCase()}, ${r.to.toLowerCase()}, ${r.token},
        ${r.value}::numeric, ${r.blockNumber}, ${r.blockTime}, ${r.source}, false)
      ON CONFLICT (chain_id, tx_hash, log_index) DO UPDATE SET removed = false, block_number = EXCLUDED.block_number,
        block_time = coalesce(EXCLUDED.block_time, funding_transfers.block_time)`);
    n += res.rowCount ?? 0;
  }
  return n;
}

/**
 * agent_wallets.first_funder / first_funded_at = the earliest non-removed inbound transfer per address (block, log index; native
 * rows sort before token logs of the same block). An address whose transfers were all removed (reorg) goes back to NULL.
 */
export async function refreshFirstFunder(q: Q, chainId: number, addresses?: string[]): Promise<void> {
  const list = addresses ? `{${addresses.map((a) => a.toLowerCase()).join(',')}}` : null;
  const filter = list ? sql`AND f.to_address::text = ANY(${list}::text[])` : sql``;
  await q.execute(sql`
    UPDATE agent_wallets w SET first_funder = NULL, first_funded_at = NULL
    WHERE w.chain_id = ${chainId} AND w.first_funder IS NOT NULL
      ${list ? sql`AND w.address::text = ANY(${list}::text[])` : sql``}
      AND NOT EXISTS (SELECT 1 FROM funding_transfers f WHERE f.chain_id = ${chainId} AND NOT f.removed AND f.to_address = w.address)`);
  await q.execute(sql`
    UPDATE agent_wallets w SET first_funder = x.from_address, first_funded_at = x.block_time
    FROM (SELECT DISTINCT ON (f.to_address) f.to_address, f.from_address, f.block_time FROM funding_transfers f
          WHERE f.chain_id = ${chainId} AND NOT f.removed ${filter}
          ORDER BY f.to_address, f.block_number, f.log_index) x
    WHERE w.chain_id = ${chainId} AND w.address = x.to_address
      AND (w.first_funder IS DISTINCT FROM x.from_address OR w.first_funded_at IS DISTINCT FROM x.block_time)`);
}

/**
 * the root-funder walk follows up to 3 FUNDED hops, so the funders of an address of interest are indexed too,
 * up to this depth (depth 0 = the address itself; its funder's inbound transfers are depth 1, …). The hop at depth 3 needs no index.
 */
export const FUNDING_ANCESTOR_DEPTH = 2;

/**
 * Every owner / agentWallet, every non-vault payer (agentless payers are graph nodes in model v2) and their first funders up to
 * FUNDING_ANCESTOR_DEPTH levels. Vault payments (payments.session_key set) are paid by the PaymentPolicy contract: not an address of
 * interest.
 */
export async function addressesOfInterest(q: Q, chainId: number): Promise<Address[]> {
  return (
    (
      await q.execute(sql`
        WITH RECURSIVE base AS (
          SELECT address::text AS addr FROM agent_wallets WHERE chain_id = ${chainId}
          UNION SELECT payer::text FROM payments WHERE chain_id = ${chainId} AND session_key IS NULL AND NOT removed
        ), first_funder AS (
          SELECT DISTINCT ON (to_address) to_address::text AS to_addr, from_address::text AS from_addr FROM funding_transfers
          WHERE chain_id = ${chainId} AND NOT removed ORDER BY to_address, block_number, log_index
        ), anc(addr, depth) AS (
          SELECT addr, 0 FROM base
          UNION SELECT f.from_addr, a.depth + 1 FROM anc a JOIN first_funder f ON f.to_addr = a.addr
            WHERE a.depth < ${FUNDING_ANCESTOR_DEPTH}
        )
        SELECT DISTINCT addr AS address FROM anc ORDER BY 1`)
    ).rows as Array<{ address: Address }>
  ).map((r) => r.address);
}

/** The first funder of `address` (earliest non-removed inbound transfer), or null. */
export async function firstFunderOf(q: Q, chainId: number, address: string): Promise<string | null> {
  const r = (
    await q.execute(sql`SELECT from_address::text AS f FROM funding_transfers
      WHERE chain_id = ${chainId} AND NOT removed AND to_address = ${address.toLowerCase()}
      ORDER BY block_number, log_index LIMIT 1`)
  ).rows[0] as { f: string } | undefined;
  return r?.f ?? null;
}

/** Token Transfer logs to `addresses` in [from, to] (addresses in groups of 100 per getLogs). */
export async function tokenTransfersTo(
  client: PublicClient,
  token: Address,
  addresses: Address[],
  from: number,
  to: number,
): Promise<FundingRow[]> {
  const out: FundingRow[] = [];
  if (addresses.length === 0 || to < from) return out;
  const times = new Map<bigint, string>();
  for (let i = 0; i < addresses.length; i += 100) {
    const logs = await client.getLogs({
      address: token,
      event: TRANSFER_EVENT,
      args: { to: addresses.slice(i, i + 100) },
      fromBlock: BigInt(from),
      toBlock: BigInt(to),
    });
    for (const l of logs) {
      if (l.blockNumber === null || l.logIndex === null || !l.transactionHash) continue;
      if (!times.has(l.blockNumber)) {
        const b = await client.getBlock({ blockNumber: l.blockNumber });
        times.set(l.blockNumber, new Date(parseInt(b.timestamp.toString(), 10) * 1000).toISOString());
      }
      out.push({
        txHash: l.transactionHash,
        logIndex: l.logIndex,
        from: l.args.from!,
        to: l.args.to!,
        token: 'tusd8',
        value: l.args.value!.toString(),
        blockNumber: parseInt(l.blockNumber.toString(), 10),
        blockTime: times.get(l.blockNumber)!,
        source: 'log',
      });
    }
  }
  return out;
}

// ------------------------------------------------------------------ Blockscout backfill client

interface BsAddr {
  hash?: string;
}
interface BsTx {
  hash?: string;
  block_number?: number;
  timestamp?: string;
  value?: string;
  from?: BsAddr;
  to?: BsAddr | null;
  status?: string;
  result?: string;
}
interface BsInternal {
  transaction_hash?: string;
  index?: number;
  block_number?: number;
  timestamp?: string;
  value?: string;
  from?: BsAddr;
  to?: BsAddr | null;
  success?: boolean;
}
interface BsTokenTransfer {
  transaction_hash?: string;
  log_index?: number;
  block_number?: number;
  timestamp?: string;
  from?: BsAddr;
  to?: BsAddr;
  token?: { address?: string; address_hash?: string };
  total?: { value?: string };
}

export interface BlockscoutOptions {
  /** e.g. https://explorer-test.qday.info/api (NetworkConfig.explorerApiUrl); `/v2/...` is appended */
  apiUrl: string;
  fetchOptions?: SafeFetchOptions;
  /** min time between requests (rate limit), default 250 ms (4 req/s) */
  minIntervalMs?: number;
  /** pages per list (50 items each), default 20 */
  maxPages?: number;
}

export class BlockscoutClient {
  private last = 0;
  readonly calls: string[] = [];
  capped = false;
  constructor(private readonly o: BlockscoutOptions) {}

  private async get(
    path: string,
    params: Record<string, string>,
  ): Promise<{ items: unknown[]; next: Record<string, unknown> | null }> {
    const wait = this.last + (this.o.minIntervalMs ?? 250) - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.last = Date.now();
    const url = new URL(`${this.o.apiUrl.replace(/\/$/, '')}/v2${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    this.calls.push(url.pathname + url.search);
    const { json } = await safeFetchJson(url.toString(), {
      timeoutMs: 10_000,
      ...this.o.fetchOptions,
      headers: { accept: 'application/json' },
    });
    const j = json as { items?: unknown[]; next_page_params?: Record<string, unknown> | null };
    return { items: Array.isArray(j.items) ? j.items : [], next: j.next_page_params ?? null };
  }

  private async all<T>(path: string, params: Record<string, string>): Promise<T[]> {
    const out: T[] = [];
    let p: Record<string, string> = { ...params };
    for (let page = 0; page < (this.o.maxPages ?? 20); page++) {
      const r = await this.get(path, p);
      out.push(...(r.items as T[]));
      if (!r.next) return out;
      p = { ...params, ...Object.fromEntries(Object.entries(r.next).map(([k, v]) => [k, String(v)])) };
    }
    this.capped = true;
    return out;
  }

  /** Every inbound native transfer (top-level and internal) and tUSD8 transfer into `address`. */
  async inbound(address: string, token: string): Promise<FundingRow[]> {
    const a = address.toLowerCase();
    const rows: FundingRow[] = [];
    const txs = await this.all<BsTx>(`/addresses/${address}/transactions`, { filter: 'to' });
    for (const t of txs) {
      if (
        !t.hash ||
        t.to?.hash?.toLowerCase() !== a ||
        !t.from?.hash ||
        (t.status && t.status !== 'ok') ||
        (t.result && t.result !== 'success')
      )
        continue;
      rows.push({
        txHash: t.hash,
        logIndex: -1,
        from: t.from.hash,
        to: a,
        token: 'native',
        value: t.value ?? '0',
        blockNumber: t.block_number ?? 0,
        blockTime: t.timestamp ?? null,
        source: 'blockscout',
      });
    }
    const itxs = await this.all<BsInternal>(`/addresses/${address}/internal-transactions`, { filter: 'to' });
    for (const t of itxs) {
      if (!t.transaction_hash || t.to?.hash?.toLowerCase() !== a || !t.from?.hash || t.success === false) continue;
      rows.push({
        txHash: t.transaction_hash,
        logIndex: -(1000 + (t.index ?? 0)),
        from: t.from.hash,
        to: a,
        token: 'native',
        value: t.value ?? '0',
        blockNumber: t.block_number ?? 0,
        blockTime: t.timestamp ?? null,
        source: 'blockscout',
      });
    }
    const tts = await this.all<BsTokenTransfer>(`/addresses/${address}/token-transfers`, {
      type: 'ERC-20',
      filter: 'to',
      token,
    });
    for (const t of tts) {
      const tokenAddr = (t.token?.address ?? t.token?.address_hash ?? '').toLowerCase();
      if (!t.transaction_hash || tokenAddr !== token.toLowerCase() || t.to?.hash?.toLowerCase() !== a || !t.from?.hash)
        continue;
      rows.push({
        txHash: t.transaction_hash,
        logIndex: t.log_index ?? 0,
        from: t.from.hash,
        to: a,
        token: 'tusd8',
        value: t.total?.value ?? '0',
        blockNumber: t.block_number ?? 0,
        blockTime: t.timestamp ?? null,
        source: 'blockscout',
      });
    }
    return rows;
  }
}

/** `funding.backfill` job: { chainId, address } */
export async function backfillAddress(
  ctx: { db: Db; client?: PublicClient; token: Address; blockscout?: BlockscoutClient; tokenCursor?: number },
  chainId: number,
  address: string,
): Promise<{ rows: number; source: 'blockscout' | 'log' }> {
  let rows: FundingRow[];
  let source: 'blockscout' | 'log';
  if (ctx.blockscout) {
    rows = await ctx.blockscout.inbound(address, ctx.token);
    source = 'blockscout';
  } else {
    if (!ctx.client) throw new Error('funding.backfill: no explorer API and no RPC client');
    const head = ctx.tokenCursor ?? parseInt((await ctx.client.getBlockNumber()).toString(), 10);
    rows = await tokenTransfersTo(ctx.client, ctx.token, [address as Address], 0, head);
    source = 'log';
  }
  await insertFunding(ctx.db, chainId, rows);
  await refreshFirstFunder(ctx.db, chainId, [address]);
  return { rows: rows.length, source };
}
