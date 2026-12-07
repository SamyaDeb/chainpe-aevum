/**
 * eth_getLogs in block windows for the run scripts (first-payment, m2-escrow-e2e, m5-policy-e2e).
 * Aevum's RPC rejects a range wider than 1000 blocks ("block range too large, max range: 1000"), and it makes one
 * block per second, so a single call from deployedAtBlock fails about 17 minutes after a deploy (found in the final batch).
 */
export const LOG_RANGE = 1000n;

/** Calls `fetch(from, to)` over [fromBlock, toBlock] in windows of at most `range` blocks (inclusive) and concatenates the results. */
export async function getLogsChunked<T>(
  fetch: (fromBlock: bigint, toBlock: bigint) => Promise<T[]>,
  fromBlock: bigint,
  toBlock: bigint,
  range: bigint = LOG_RANGE,
): Promise<T[]> {
  if (range < 1n) throw new Error('getLogsChunked: range must be >= 1');
  const out: T[] = [];
  for (let from = fromBlock; from <= toBlock; from += range) {
    const to = from + range - 1n < toBlock ? from + range - 1n : toBlock;
    out.push(...(await fetch(from, to)));
  }
  return out;
}
