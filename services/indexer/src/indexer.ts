/**
 * The indexer loop: per stream, one eth_getLogs per chunk (CHUNK 2000, halved down to 100 on
 * range errors), events stored in indexed_events (PK chain_id, tx_hash, log_index) and projected in (block, logIndex) order inside
 * one transaction with the cursor; finality promotion to `confirmed` after CONFIRMATIONS blocks with a block-hash re-check;
 * reorg rollback to the fork point over the stored headers; NOTIFY 'chainpe_events'.
 */
import { sql } from 'drizzle-orm';
import type { Block, Log, PublicClient } from 'viem';
import { enqueue, type Db } from '@chainpe-aevum/db';
import { serviceRegistryAbi, type NetworkConfig } from '@chainpe-aevum/shared';
import { buildStreams, decodeLogs, type DecodedEvent, type Stream } from './decode.ts';
import { addressesOfInterest, insertFunding, refreshFirstFunder, TRANSFER_EVENT, type FundingRow } from './funding.ts';
import { fundingJobKey, pgTextArray, rebuildEntities, type ProjectionContext, type Q } from './projections.ts';

/** indexer_cursors.stream of the tUSD8 Transfer stream into addresses of interest. */
export const TOKEN_STREAM = 'token';

export const DEFAULT_CHUNK = 2000;
export const MIN_CHUNK = 100;
export const MAX_REORG_DEPTH = 256;
export const BACKFILL_THRESHOLD = 10_000;
export const BACKFILL_CONCURRENCY = 4;

export interface Logger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export const consoleLogger: Logger = {
  info: (o, m) => console.log(JSON.stringify({ level: 'info', msg: m, ...o })),
  warn: (o, m) => console.warn(JSON.stringify({ level: 'warn', msg: m, ...o })),
  error: (o, m) => console.error(JSON.stringify({ level: 'error', msg: m, ...o })),
};

export interface IndexerOptions {
  db: Db;
  client: PublicClient;
  cfg: NetworkConfig;
  /** CHAINPE_CONFIRMATIONS (default from config: 3 on Aevum). */
  confirmations?: number;
  chunk?: number;
  /** First block to index; default deployedAtBlock. */
  startBlock?: number;
  maxReorgDepth?: number;
  logger?: Logger;
}

export class ReorgTooDeep extends Error {
  constructor(
    readonly stream: string,
    readonly cursor: number,
    readonly forkPoint: number | null,
  ) {
    super(
      `reorg on stream ${stream} deeper than ${MAX_REORG_DEPTH} blocks (cursor ${cursor}, fork point ${forkPoint ?? 'not found'}): stopping`,
    );
  }
}

/** True for RPC errors that mean "the block range is too large" (cdk-erigon/geth/anvil wordings). */
export function isRangeError(e: unknown): boolean {
  const m = (
    e instanceof Error ? `${e.message} ${(e as { details?: string }).details ?? ''}` : String(e)
  ).toLowerCase();
  return /range|too many|limit exceeded|exceed|block range|query returned more than|response size/.test(m);
}

/**
 * eth_getLogs over [from, to] for `addresses`, splitting on range errors: the chunk size halves (min 100) and the halved size is
 * kept for later chunks. Returns logs plus the chunk size to use next.
 */
export async function getLogsChunked(
  getLogs: (from: bigint, to: bigint) => Promise<Log[]>,
  from: number,
  to: number,
  chunk: number,
  onHalve?: (size: number) => void,
): Promise<{ logs: Log[]; chunk: number; calls: Array<[number, number]> }> {
  const logs: Log[] = [];
  const calls: Array<[number, number]> = [];
  let size = chunk;
  let start = from;
  while (start <= to) {
    const end = Math.min(to, start + size - 1);
    try {
      calls.push([start, end]);
      logs.push(...(await getLogs(BigInt(start), BigInt(end))));
      start = end + 1;
    } catch (e) {
      if (!isRangeError(e) || size <= MIN_CHUNK) throw e;
      size = Math.max(MIN_CHUNK, Math.floor(size / 2));
      onHalve?.(size);
    }
  }
  return { logs, chunk: size, calls };
}

interface Cursor {
  lastBlock: number;
  lastBlockHash: string | null;
  haltedReason: string | null;
}

export class Indexer {
  readonly db: Db;
  readonly client: PublicClient;
  readonly cfg: NetworkConfig;
  readonly chainId: number;
  readonly confirmations: number;
  readonly streams: Stream[];
  readonly skipped: Array<{ name: string; reason: string }>;
  readonly maxReorgDepth: number;
  readonly startBlock: number;
  /** tUSD8 (first payment token); null when the network has none configured (token stream off). */
  readonly token: `0x${string}` | null;
  chunk: number;
  private readonly log: Logger;
  private readonly ctxBase: Omit<ProjectionContext, 'head'>;
  metrics = { reorgs: 0, lastReorgDepth: 0, chunks: 0, halvings: 0, events: 0, head: 0, rpcErrors: 0 };

  constructor(o: IndexerOptions) {
    this.db = o.db;
    this.client = o.client;
    this.cfg = o.cfg;
    this.chainId = o.cfg.chainId;
    this.confirmations = o.confirmations ?? o.cfg.confirmations;
    this.chunk = o.chunk ?? DEFAULT_CHUNK;
    this.maxReorgDepth = o.maxReorgDepth ?? MAX_REORG_DEPTH;
    this.log = o.logger ?? consoleLogger;
    const { streams, skipped } = buildStreams(o.cfg);
    this.streams = streams;
    this.skipped = skipped;
    this.startBlock = o.startBlock ?? o.cfg.contracts.deployedAtBlock ?? 0;
    this.token = (o.cfg.paymentTokens[0]?.address?.toLowerCase() as `0x${string}` | undefined) ?? null;
    const identity = o.cfg.contracts.identityRegistry;
    if (!identity)
      throw new Error('identityRegistry is not configured: deploy first (contracts/deployments/<network>.json)');
    this.ctxBase = { chainId: this.chainId, cfg: o.cfg, identityRegistry: identity };
  }

  private async cursor(q: Q, stream: string): Promise<Cursor> {
    const r = (
      await q.execute(sql`
        SELECT last_block, last_block_hash, halted_reason FROM indexer_cursors WHERE chain_id = ${this.chainId} AND stream = ${stream}`)
    ).rows[0] as { last_block: string; last_block_hash: string | null; halted_reason: string | null } | undefined;
    if (!r) return { lastBlock: this.startBlock - 1, lastBlockHash: null, haltedReason: null };
    return { lastBlock: parseInt(r.last_block, 10), lastBlockHash: r.last_block_hash, haltedReason: r.halted_reason };
  }

  private async setCursor(q: Q, stream: string, block: number, hash: string | null, halted: string | null = null) {
    await q.execute(sql`
      INSERT INTO indexer_cursors (chain_id, stream, last_block, last_block_hash, halted_reason, updated_at)
      VALUES (${this.chainId}, ${stream}, ${block}, ${hash}, ${halted}, now())
      ON CONFLICT (chain_id, stream) DO UPDATE SET last_block = EXCLUDED.last_block, last_block_hash = EXCLUDED.last_block_hash,
        halted_reason = EXCLUDED.halted_reason, updated_at = now()`);
  }

  private async block(n: number): Promise<Block> {
    return this.client.getBlock({ blockNumber: BigInt(n) });
  }

  /** One pass: every stream up to head, then finality promotion. Returns the number of new events. */
  async tick(): Promise<number> {
    const head = parseInt((await this.client.getBlockNumber({ cacheTime: 0 })).toString(), 10);
    this.metrics.head = head;
    let n = 0;
    for (const s of this.streams) n += await this.runStream(s, head);
    await this.promoteFinality(head);
    await this.runTokenStream(head);
    return n;
  }

  /**
   * token stream: tUSD8 `Transfer` logs whose `to` is an address of interest, up to the last final block
   * (head − CONFIRMATIONS + 1), into funding_transfers, then agent_wallets.first_funder. Cursor `token`. Older history of an
   * address is covered by its `funding.backfill` job; a reorg of the main streams rolls this cursor back (handleReorg).
   * Returns the number of transfer rows written.
   */
  async runTokenStream(head: number): Promise<number> {
    if (!this.token) return 0;
    const token = this.token;
    const final = head - this.confirmations + 1;
    const cur = await this.cursor(this.db, TOKEN_STREAM);
    if (cur.haltedReason || final <= cur.lastBlock) return 0;
    const addresses = await addressesOfInterest(this.db, this.chainId);
    let written = 0;
    let from = cur.lastBlock + 1;
    while (from <= final) {
      const to = Math.min(final, from + this.chunk - 1);
      const rows: FundingRow[] = [];
      if (addresses.length > 0) {
        const { logs, chunk } = await getLogsChunked(
          async (fromBlock, toBlock) => {
            const out: Log[] = [];
            for (let i = 0; i < addresses.length; i += 100) {
              out.push(
                ...(await this.client.getLogs({
                  address: token,
                  event: TRANSFER_EVENT,
                  args: { to: addresses.slice(i, i + 100) },
                  fromBlock,
                  toBlock,
                })),
              );
            }
            return out;
          },
          from,
          to,
          this.chunk,
          () => this.metrics.halvings++,
        );
        this.chunk = chunk;
        const times = new Map<bigint, string>();
        for (const l of logs as Array<Log<bigint, number, false, typeof TRANSFER_EVENT>>) {
          if (l.blockNumber === null || l.logIndex === null || !l.transactionHash) continue;
          if (!times.has(l.blockNumber)) {
            const b = await this.client.getBlock({ blockNumber: l.blockNumber });
            times.set(l.blockNumber, new Date(parseInt(b.timestamp.toString(), 10) * 1000).toISOString());
          }
          rows.push({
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
      const toHeader = await this.block(to);
      await this.db.transaction(async (q) => {
        written += await insertFunding(q, this.chainId, rows);
        if (rows.length > 0)
          await refreshFirstFunder(q, this.chainId, [...new Set(rows.map((r) => r.to.toLowerCase()))]);
        await this.setCursor(q, TOKEN_STREAM, to, toHeader.hash!.toLowerCase());
      });
      from = to + 1;
    }
    return written;
  }

  /**
   * Reorg / rebuild of funding data above `fork`: rows marked removed, first_funder recomputed, token cursor moved back, and the
   * affected addresses' `funding.backfill` jobs re-armed (Blockscout rows are re-read, log rows come back via the token stream).
   */
  private async rollbackFunding(q: Q, fork: number): Promise<void> {
    const removed = (
      await q.execute(sql`
        UPDATE funding_transfers SET removed = true
        WHERE chain_id = ${this.chainId} AND block_number > ${fork} AND NOT removed RETURNING to_address`)
    ).rows as Array<{ to_address: string }>;
    const addrs = [...new Set(removed.map((r) => r.to_address.toLowerCase()))];
    if (addrs.length > 0) {
      await refreshFirstFunder(q, this.chainId, addrs);
      for (const a of addrs)
        await enqueue(q, 'funding.backfill', fundingJobKey(this.chainId, a), { chainId: this.chainId, address: a });
    }
    await q.execute(sql`
      UPDATE indexer_cursors SET last_block = ${fork}, last_block_hash = NULL, updated_at = now()
      WHERE chain_id = ${this.chainId} AND stream = ${TOKEN_STREAM} AND last_block > ${fork}`);
  }

  /** Indexes one stream up to `head`. Throws ReorgTooDeep (after halting the stream) on a reorg deeper than the stored headers. */
  async runStream(stream: Stream, head: number): Promise<number> {
    let cur = await this.cursor(this.db, stream.name);
    if (cur.haltedReason) {
      this.log.error(
        { stream: stream.name, reason: cur.haltedReason },
        'stream halted: operator action needed (indexer:rebuild)',
      );
      return 0;
    }
    // §5: before each run, the cursor's block must still be canonical
    if (cur.lastBlockHash && cur.lastBlock >= this.startBlock) {
      const canonical = await this.block(cur.lastBlock).catch(() => null);
      if (!canonical || canonical.hash?.toLowerCase() !== cur.lastBlockHash) {
        await this.handleReorg(stream, cur, head);
        cur = await this.cursor(this.db, stream.name);
        if (cur.haltedReason) return 0;
      }
    }
    let total = 0;
    let from = cur.lastBlock + 1;
    const backfill = head - cur.lastBlock > BACKFILL_THRESHOLD;
    while (from <= head) {
      // backfill: fetch up to 4 chunks in parallel, commit them strictly in order
      const ranges: Array<[number, number]> = [];
      for (let i = 0; i < (backfill ? BACKFILL_CONCURRENCY : 1) && from <= head; i++) {
        const to = Math.min(head, from + this.chunk - 1);
        ranges.push([from, to]);
        from = to + 1;
      }
      const fetched = await Promise.all(ranges.map(([a, b]) => this.fetchChunk(stream, a, b)));
      for (const f of fetched) {
        if (!f) return total; // the chain moved under us (hash mismatch inside the chunk): retry next tick
        total += await this.commitChunk(stream, f.events, f.headers, f.to, head);
      }
    }
    return total;
  }

  private async fetchChunk(stream: Stream, from: number, to: number) {
    const addresses = stream.contracts.map((c) => c.address);
    const { logs, chunk } = await getLogsChunked(
      (fromBlock, toBlock) => this.client.getLogs({ address: addresses, fromBlock, toBlock }),
      from,
      to,
      this.chunk,
      (size) => {
        this.metrics.halvings++;
        this.log.warn({ stream: stream.name, size }, 'getLogs range error: chunk halved');
      },
    );
    this.chunk = chunk;
    this.metrics.chunks++;
    const events = decodeLogs(stream, logs);
    const blocks = new Set<number>(events.map((e) => e.blockNumber));
    blocks.add(to);
    const headers = new Map<number, Block>();
    for (const b of [...blocks].sort((x, y) => x - y)) headers.set(b, await this.block(b));
    for (const e of events) {
      if (headers.get(e.blockNumber)?.hash?.toLowerCase() !== e.blockHash) {
        this.log.warn(
          { stream: stream.name, block: e.blockNumber },
          'log block hash differs from the header: chain moved, retrying',
        );
        return null;
      }
    }
    for (const e of events) await this.enrich(e);
    return { events, headers, to };
  }

  /** Adds chain reads the projections need (stored in args, so replays from the DB are deterministic). */
  private async enrich(e: DecodedEvent): Promise<void> {
    if (e.contract === 'serviceRegistry' && (e.eventName === 'ServicePublished' || e.eventName === 'ServiceUpdated')) {
      const s = (await this.client.readContract({
        address: e.address as `0x${string}`,
        abi: serviceRegistryAbi,
        functionName: 'getService',
        args: [e.args.serviceId as `0x${string}`],
        blockNumber: BigInt(e.blockNumber),
      })) as {
        token: string;
        category: string;
        requiredValidator: string;
        minValidationScore: number;
        completionWindow: number;
        reviewWindow: number;
        name: string;
      };
      e.args.__service = {
        token: s.token.toLowerCase(),
        category: s.category.toLowerCase(),
        requiredValidator: s.requiredValidator.toLowerCase(),
        minValidationScore: String(s.minValidationScore),
        completionWindow: String(s.completionWindow),
        reviewWindow: String(s.reviewWindow),
        name: s.name.replaceAll('\0', '\uFFFD'),
      };
    } else if (e.eventName === 'PaymentSettled' || e.eventName === 'EscrowFunded') {
      const rc = await this.client.getTransactionReceipt({ hash: e.txHash as `0x${string}` });
      e.args.__receipt = {
        gasUsed: rc.gasUsed.toString(),
        effectiveGasPrice: rc.effectiveGasPrice?.toString() ?? null,
      };
    }
  }

  private async commitChunk(
    stream: Stream,
    events: DecodedEvent[],
    headers: Map<number, Block>,
    to: number,
    head: number,
  ): Promise<number> {
    const toHeader = headers.get(to)!;
    await this.db.transaction(async (q) => {
      const keys = new Set<string>();
      for (const e of events) {
        const h = headers.get(e.blockNumber)!;
        const time = new Date(parseInt(h.timestamp.toString(), 10) * 1000).toISOString();
        await q.execute(sql`
          INSERT INTO indexed_events (chain_id, block_number, block_hash, tx_hash, log_index, address, stream, event_name, args,
            entity_keys, block_time, finality, removed)
          VALUES (${this.chainId}, ${e.blockNumber}, ${e.blockHash}, ${e.txHash}, ${e.logIndex}, ${e.address}, ${stream.name},
            ${e.eventName}, ${JSON.stringify(e.args)}::jsonb, ${pgTextArray(e.entityKeys)}::text[], ${time}, 'included', false)
          ON CONFLICT (chain_id, tx_hash, log_index) DO UPDATE SET removed = false, block_hash = EXCLUDED.block_hash,
            block_number = EXCLUDED.block_number, block_time = EXCLUDED.block_time, args = EXCLUDED.args,
            entity_keys = EXCLUDED.entity_keys,
            finality = CASE WHEN indexed_events.block_hash = EXCLUDED.block_hash AND NOT indexed_events.removed
              THEN indexed_events.finality ELSE 'included' END`);
        e.entityKeys.forEach((k) => keys.add(k));
      }
      // projections in (block, logIndex) order: rebuilding an entity replays all its events in that order
      await rebuildEntities(q, { ...this.ctxBase, head }, keys);
      for (const [n, h] of headers) {
        await q.execute(sql`
          INSERT INTO block_headers (chain_id, number, hash, parent_hash, time)
          VALUES (${this.chainId}, ${n}, ${h.hash!.toLowerCase()}, ${h.parentHash.toLowerCase()},
            ${new Date(parseInt(h.timestamp.toString(), 10) * 1000).toISOString()})
          ON CONFLICT (chain_id, number) DO UPDATE SET hash = EXCLUDED.hash, parent_hash = EXCLUDED.parent_hash, time = EXCLUDED.time`);
      }
      await q.execute(
        sql`DELETE FROM block_headers WHERE chain_id = ${this.chainId} AND number < ${to - this.maxReorgDepth}`,
      );
      await this.setCursor(q, stream.name, to, toHeader.hash!.toLowerCase());
      if (events.length > 0)
        await this.notify(
          q,
          events.map((e) => ({ tx: e.txHash, log: e.logIndex, name: e.eventName, finality: 'included' })),
        );
    });
    this.metrics.events += events.length;
    return events.length;
  }

  /** NOTIFY 'chainpe_events' (payload ≤ 8000 bytes: event ids, truncated with `more`). */
  private async notify(q: Q, events: Array<{ tx: string; log: number; name: string; finality: string }>) {
    let list = events;
    let payload = JSON.stringify({ chainId: this.chainId, events: list });
    while (payload.length > 7900 && list.length > 1) {
      list = list.slice(0, Math.ceil(list.length / 2));
      payload = JSON.stringify({ chainId: this.chainId, events: list, more: events.length - list.length });
    }
    await q.execute(sql`SELECT pg_notify('chainpe_events', ${payload})`);
  }

  /**
   * §5: walk back over the stored headers to the fork point f (highest stored header whose hash is still canonical); mark events
   * above f removed, rebuild the affected entities from the remaining events, delete headers above f, cursor = f.
   * Deeper than maxReorgDepth (or no common header) → halt the stream and alert.
   */
  async handleReorg(stream: Stream, cur: Cursor, head: number): Promise<void> {
    const stored = (
      await this.db.execute(sql`
        SELECT number, hash FROM block_headers WHERE chain_id = ${this.chainId} AND number <= ${cur.lastBlock}
        ORDER BY number DESC LIMIT ${this.maxReorgDepth + 1}`)
    ).rows as Array<{ number: string; hash: string }>;
    let fork: { n: number; hash: string } | null = null;
    for (const h of stored) {
      const n = parseInt(h.number, 10);
      const canon = await this.block(n).catch(() => null);
      if (canon?.hash?.toLowerCase() === h.hash) {
        fork = { n, hash: h.hash };
        break;
      }
    }
    // block_headers is shared by the streams. Another stream that already re-indexed the new blocks has overwritten
    // their headers with the new canonical hashes, so the header table alone can put the fork at (or above) the first block that
    // changed for THIS stream. The fork must also be below this stream's first live event whose block hash is no longer canonical,
    // and below the cursor whose stored hash failed the canonical check.
    if (fork) {
      let n = fork.n;
      if (cur.lastBlockHash && n >= cur.lastBlock) n = cur.lastBlock - 1;
      const evs = (
        await this.db.execute(sql`
          SELECT DISTINCT block_number, block_hash FROM indexed_events
          WHERE chain_id = ${this.chainId} AND stream = ${stream.name} AND NOT removed
            AND block_number > ${cur.lastBlock - this.maxReorgDepth} AND block_number <= ${n}
          ORDER BY block_number`)
      ).rows as Array<{ block_number: string; block_hash: string }>;
      for (const e of evs) {
        const b = parseInt(e.block_number, 10);
        const canon = await this.block(b).catch(() => null);
        if (canon?.hash?.toLowerCase() !== e.block_hash) {
          n = Math.min(n, b - 1);
          break;
        }
      }
      if (n !== fork.n) {
        const canon = await this.block(n).catch(() => null);
        fork = { n, hash: canon?.hash?.toLowerCase() ?? '' };
      }
    }
    if (!fork && cur.lastBlock - this.startBlock < this.maxReorgDepth && stored.length < this.maxReorgDepth) {
      // nothing stored below the reorg but we are still inside the first 256 blocks: restart from the start block
      fork = { n: this.startBlock - 1, hash: '' };
    }
    const depth = fork ? cur.lastBlock - fork.n : Infinity;
    if (!fork || depth > this.maxReorgDepth) {
      const reason = `reorg_too_deep: cursor ${cur.lastBlock}, fork point ${fork?.n ?? 'none'} (max ${this.maxReorgDepth})`;
      await this.setCursor(this.db, stream.name, cur.lastBlock, cur.lastBlockHash, reason);
      this.metrics.reorgs++;
      this.log.error(
        { stream: stream.name, cursor: cur.lastBlock, forkPoint: fork?.n ?? null, alert: 'reorg_too_deep' },
        reason,
      );
      throw new ReorgTooDeep(stream.name, cur.lastBlock, fork?.n ?? null);
    }
    await this.db.transaction(async (q) => {
      const removed = (
        await q.execute(sql`
          UPDATE indexed_events SET removed = true, finality = 'included'
          WHERE chain_id = ${this.chainId} AND stream = ${stream.name} AND block_number > ${fork!.n} AND NOT removed
          RETURNING entity_keys, tx_hash, log_index, event_name`)
      ).rows as Array<{ entity_keys: string[]; tx_hash: string; log_index: number; event_name: string }>;
      const keys = new Set<string>();
      removed.forEach((r) => r.entity_keys.forEach((k) => keys.add(k)));
      await rebuildEntities(q, { ...this.ctxBase, head }, keys);
      await q.execute(sql`DELETE FROM block_headers WHERE chain_id = ${this.chainId} AND number > ${fork!.n}`);
      await this.setCursor(q, stream.name, fork!.n, fork!.hash || null);
      await this.rollbackFunding(q, fork!.n);
      if (removed.length > 0) {
        await this.notify(
          q,
          removed.map((r) => ({ tx: r.tx_hash, log: r.log_index, name: r.event_name, finality: 'removed' })),
        );
      }
    });
    this.metrics.reorgs++;
    this.metrics.lastReorgDepth = depth;
    (depth > 5 ? this.log.error : this.log.warn).call(
      this.log,
      { stream: stream.name, forkPoint: fork.n, depth, alert: depth > 5 ? 'reorg_depth_gt_5' : undefined },
      'reorg handled: rolled back to the fork point',
    );
  }

  /**
   * included → confirmed for events at least CONFIRMATIONS deep, after re-checking that the stored block hash is still canonical.
   * A mismatch is left alone (the next tick's reorg check handles it). Affected entities are rebuilt so their finality follows.
   */
  async promoteFinality(head: number): Promise<number> {
    const limit = head - this.confirmations + 1; // block b has head - b + 1 confirmations
    const blocks = (
      await this.db.execute(sql`
        SELECT DISTINCT block_number, block_hash FROM indexed_events
        WHERE chain_id = ${this.chainId} AND finality = 'included' AND NOT removed AND block_number <= ${limit - 0}
          AND ${head} - block_number + 1 >= ${this.confirmations}
        ORDER BY block_number`)
    ).rows as Array<{ block_number: string; block_hash: string }>;
    let promoted = 0;
    for (const b of blocks) {
      const n = parseInt(b.block_number, 10);
      const canon = await this.block(n).catch(() => null);
      if (canon?.hash?.toLowerCase() !== b.block_hash) {
        this.log.warn({ block: n }, 'finality: stored hash is not canonical, not promoting (reorg pending)');
        continue;
      }
      await this.db.transaction(async (q) => {
        const rows = (
          await q.execute(sql`
            UPDATE indexed_events SET finality = 'confirmed'
            WHERE chain_id = ${this.chainId} AND block_number = ${n} AND block_hash = ${b.block_hash} AND finality = 'included' AND NOT removed
            RETURNING entity_keys, tx_hash, log_index, event_name`)
        ).rows as Array<{ entity_keys: string[]; tx_hash: string; log_index: number; event_name: string }>;
        const keys = new Set<string>();
        rows.forEach((r) => r.entity_keys.forEach((k) => keys.add(k)));
        await rebuildEntities(q, { ...this.ctxBase, head }, keys);
        if (rows.length > 0) {
          await this.notify(
            q,
            rows.map((r) => ({ tx: r.tx_hash, log: r.log_index, name: r.event_name, finality: 'confirmed' })),
          );
        }
        promoted += rows.length;
      });
    }
    // confirmations column of not-yet-final receipts follows the head
    await this.db.execute(sql`
      UPDATE payment_receipts SET confirmations = GREATEST(0, ${head} - block_number + 1), updated_at = now()
      WHERE chain_id = ${this.chainId} AND finality = 'included'`);
    return promoted;
  }

  /**
   * Optional `verified` level (answered with read-only RPC calls on Aevum): `eth_getBlockByNumber("finalized")` is the
   * last block of the batch at `zkevm_verifiedBatchNumber`, so a block is verified iff number ≤ finalized.number. One call; no batch map.
   * Only on networks with CDK batch RPCs (cfg.supportsCdkBatchRpc). Audit column only: nothing waits for it.
   */
  async promoteVerified(): Promise<number> {
    if (!this.cfg.supportsCdkBatchRpc) return 0;
    const fin = await this.client.getBlock({ blockTag: 'finalized' });
    const n = parseInt(fin.number!.toString(), 10);
    const batch = (await this.client.request({
      method: 'zkevm_verifiedBatchNumber' as 'eth_chainId',
    } as never)) as string;
    const rows = (
      await this.db.execute(sql`
        UPDATE indexed_events SET finality = 'verified'
        WHERE chain_id = ${this.chainId} AND finality = 'confirmed' AND NOT removed AND block_number <= ${n}
        RETURNING entity_keys`)
    ).rows as Array<{ entity_keys: string[] }>;
    await this.db.execute(sql`
      UPDATE payment_receipts SET finality = 'verified', verified_batch = ${parseInt(batch, 16)}, updated_at = now()
      WHERE chain_id = ${this.chainId} AND finality = 'confirmed' AND block_number <= ${n}`);
    await this.db.execute(sql`
      UPDATE payments SET finality = 'verified' WHERE chain_id = ${this.chainId} AND finality = 'confirmed' AND block_number <= ${n}`);
    return rows.length;
  }

  /** Lag in blocks between the head and the slowest stream cursor (for /health and INDEXER_LAGGING). */
  async lag(): Promise<{ head: number; cursor: number; lagBlocks: number }> {
    const head = parseInt((await this.client.getBlockNumber({ cacheTime: 0 })).toString(), 10);
    let min = head;
    for (const s of this.streams) min = Math.min(min, (await this.cursor(this.db, s.name)).lastBlock);
    return { head, cursor: min, lagBlocks: head - min };
  }

  /** `indexer:rebuild --from <block>`: mark events ≥ from removed, rebuild, cursor = from - 1, clear halts. */
  async rebuildFrom(from: number): Promise<void> {
    await this.db.transaction(async (q) => {
      const removed = (
        await q.execute(sql`
          UPDATE indexed_events SET removed = true WHERE chain_id = ${this.chainId} AND block_number >= ${from} AND NOT removed
          RETURNING entity_keys`)
      ).rows as Array<{ entity_keys: string[] }>;
      const keys = new Set<string>();
      removed.forEach((r) => r.entity_keys.forEach((k) => keys.add(k)));
      const head = parseInt((await this.client.getBlockNumber({ cacheTime: 0 })).toString(), 10);
      await rebuildEntities(q, { ...this.ctxBase, head }, keys);
      await q.execute(sql`DELETE FROM block_headers WHERE chain_id = ${this.chainId} AND number >= ${from}`);
      for (const s of this.streams) await this.setCursor(q, s.name, Math.max(from, this.startBlock) - 1, null, null);
      await this.rollbackFunding(q, from - 1);
    });
  }
}
