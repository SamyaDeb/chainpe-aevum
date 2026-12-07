/**
 * DB nonce manager: one sender key; `relayer_nonces.next_nonce` is read and incremented under a row lock
 * (SELECT … FOR UPDATE) inside the caller's transaction, so concurrent workers and restarts never reuse or skip a nonce.
 * `resync` sets it to the chain's pending nonce ("nonce too low" after a restart or a manual send).
 */
import { sql } from 'drizzle-orm';
import type { Db } from '@chainpe-aevum/db';

type Q = Pick<Db, 'execute'>;

export class NonceManager {
  constructor(
    readonly chainId: number,
    readonly address: string,
    private readonly pendingNonce: () => Promise<number>,
  ) {}

  /** Reserve the next nonce inside transaction `q` (the row stays locked until it commits). */
  async reserve(q: Q): Promise<number> {
    const addr = this.address.toLowerCase();
    let row = (
      await q.execute(
        sql`SELECT next_nonce FROM relayer_nonces WHERE chain_id = ${this.chainId} AND address = ${addr} FOR UPDATE`,
      )
    ).rows[0] as { next_nonce: string | number } | undefined;
    if (!row) {
      const n = await this.pendingNonce();
      await q.execute(sql`
        INSERT INTO relayer_nonces (chain_id, address, next_nonce) VALUES (${this.chainId}, ${addr}, ${n}) ON CONFLICT DO NOTHING`);
      row = (
        await q.execute(
          sql`SELECT next_nonce FROM relayer_nonces WHERE chain_id = ${this.chainId} AND address = ${addr} FOR UPDATE`,
        )
      ).rows[0] as { next_nonce: string | number };
    }
    const nonce = typeof row.next_nonce === 'number' ? row.next_nonce : parseInt(row.next_nonce, 10);
    await q.execute(sql`
      UPDATE relayer_nonces SET next_nonce = ${nonce + 1}, updated_at = now() WHERE chain_id = ${this.chainId} AND address = ${addr}`);
    return nonce;
  }

  /** next_nonce = max(DB, chain pending). */
  async resync(q: Q): Promise<number> {
    const n = await this.pendingNonce();
    await q.execute(sql`
      INSERT INTO relayer_nonces (chain_id, address, next_nonce) VALUES (${this.chainId}, ${this.address.toLowerCase()}, ${n})
      ON CONFLICT (chain_id, address) DO UPDATE SET next_nonce = GREATEST(relayer_nonces.next_nonce, EXCLUDED.next_nonce), updated_at = now()`);
    return n;
  }
}
