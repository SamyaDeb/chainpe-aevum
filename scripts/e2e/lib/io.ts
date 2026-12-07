/**
 * Small readers for the three places every E2E step asserts on: the chain (viem reads + event logs), the API (HTTP JSON) and the WS
 * hub (collected frames). The DB is read with `Stack.q`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Abi, type Address, type Hex } from 'viem';
import { WebSocket } from 'ws';
import { run } from '@chainpe-aevum/cli';
import { freePort } from '@chainpe-aevum/devkit';
import { fiatTokenAbi, type Hex32 } from '@chainpe-aevum/shared';
import type { Stack } from './stack.ts';

export async function api<T = Record<string, unknown>>(
  s: Stack,
  path: string,
  init: { method?: string; body?: unknown; key?: string; cookie?: string } = {},
): Promise<{ status: number; body: T }> {
  const r = await fetch(`${s.apiUrl}${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: {
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(init.key ? { authorization: `Bearer ${init.key}` } : {}),
      ...(init.cookie ? { cookie: init.cookie } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await r.text();
  return { status: r.status, body: (text ? JSON.parse(text) : {}) as T };
}

export const tusd8 = (s: Stack, who: Address) =>
  s.dc.publicClient.readContract({
    address: s.dc.cfg.paymentTokens[0]!.address,
    abi: fiatTokenAbi,
    functionName: 'balanceOf',
    args: [who],
  }) as Promise<bigint>;

export const read = <T>(
  s: Stack,
  address: Address,
  abi: Abi | readonly unknown[],
  functionName: string,
  args: unknown[] = [],
) => s.dc.publicClient.readContract({ address, abi: abi as Abi, functionName, args }) as Promise<T>;

/** Decoded logs of `eventName` on `address` since the deployment (optionally filtered by indexed args). */
export async function events<T = Record<string, unknown>>(
  s: Stack,
  address: Address,
  abi: Abi | readonly unknown[],
  eventName: string,
  args?: Record<string, unknown>,
): Promise<Array<{ args: T; transactionHash: Hex; blockNumber: bigint }>> {
  const logs = await s.dc.publicClient.getContractEvents({
    address,
    abi: abi as Abi,
    eventName,
    ...(args ? { args } : {}),
    fromBlock: BigInt(String(s.dc.deployment.deployedAtBlock ?? 0)),
  } as never);
  return (logs as unknown as Array<{ args: T; transactionHash: Hex; blockNumber: bigint }>).map((l) => ({
    args: l.args,
    transactionHash: l.transactionHash,
    blockNumber: l.blockNumber,
  }));
}

export interface WsClient {
  frames: Array<{ type: string; data: Record<string, unknown> }>;
  subscribe(topics: string[]): Promise<void>;
  waitFor(
    pred: (f: { type: string; data: Record<string, unknown> }) => boolean,
    ms?: number,
  ): Promise<{ type: string; data: Record<string, unknown> }>;
  close(): void;
}

export async function wsClient(s: Stack, cookie?: string): Promise<WsClient> {
  const ws = new WebSocket(s.wsUrl, cookie ? { headers: { cookie } } : {});
  const frames: WsClient['frames'] = [];
  ws.on('message', (d) => frames.push(JSON.parse(d.toString()) as WsClient['frames'][number]));
  await new Promise<void>((r, j) => {
    ws.once('open', () => r());
    ws.once('error', j);
  });
  const waitFor: WsClient['waitFor'] = async (pred, ms = 60_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const f = frames.find(pred);
      if (f) return f;
      if (Date.now() > end)
        throw new Error(`no matching WS frame in ${ms} ms (got: ${frames.map((x) => x.type).join(', ')})`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  return {
    frames,
    async subscribe(topics) {
      const n = frames.filter((f) => f.type === 'subscribed').length;
      ws.send(JSON.stringify({ op: 'subscribe', topics }));
      await waitFor(() => frames.filter((f) => f.type === 'subscribed').length > n, 10_000);
    },
    waitFor,
    close: () => ws.close(),
  };
}

export interface ProviderProxy {
  url: string;
  port: number;
  stats: Record<string, number>;
  /** everything the CLI printed (scanned for key material by the tests) */
  output: string[];
  close(): Promise<void>;
}

/**
 * `chainpe start --target <backend> --service <serviceId>` through the real CLI entry (`run`), with the provider's key on the CLI's
 * CI path (CHAINPE_PRIVATE_KEY in the env object handed to the CLI, never in process.env) and a scoped API key.
 */
export async function startProviderProxy(
  s: Stack,
  o: { key: Hex; apiKey: string; serviceId: Hex32; target: string; port?: number },
): Promise<ProviderProxy> {
  const port = o.port ?? (await freePort());
  const home = mkdtempSync(join(tmpdir(), 'chainpe-e2e-proxy-'));
  const output: string[] = [];
  let handle: { url: string; stats: Record<string, number>; close(): Promise<void> } | undefined;
  const env = {
    PATH: process.env.PATH,
    CHAINPE_HOME: home,
    CHAINPE_NETWORK: 'local',
    CHAINPE_DEPLOYMENT_FILE: s.dc.deploymentPath,
    CHAINPE_CONFIRMATIONS: String(s.dc.cfg.confirmations),
    LOCAL_RPC_URL: s.dc.rpcUrl,
    CHAINPE_API_URL: s.apiUrl,
    CHAINPE_API_KEY: o.apiKey,
    CHAINPE_PRIVATE_KEY: o.key,
  };
  const code = await run(['--json', 'start', '--target', o.target, '--service', o.serviceId, '--port', String(port)], {
    env,
    io: { out: (l) => output.push(l), err: (l) => output.push(l) },
    onProxy: (p) => (handle = p),
  });
  if (code !== 0 || !handle) throw new Error(`chainpe start failed (${code}): ${output.join('\n')}`);
  const h = handle;
  return {
    url: h.url,
    port,
    stats: h.stats,
    output,
    async close() {
      await h.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** One `chainpe …` command through the real CLI entry, `--json`, with `key` on the CLI's CI key path (env object only). */
export async function cli(
  s: Stack,
  o: { key: Hex; apiKey?: string },
  ...argv: string[]
): Promise<{
  code: number;
  json: { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } } | null;
  output: string;
}> {
  const home = mkdtempSync(join(tmpdir(), 'chainpe-e2e-cli-'));
  const out: string[] = [];
  const err: string[] = [];
  try {
    const code = await run(['--json', ...argv], {
      env: {
        PATH: process.env.PATH,
        CHAINPE_HOME: home,
        CHAINPE_NETWORK: 'local',
        CHAINPE_DEPLOYMENT_FILE: s.dc.deploymentPath,
        CHAINPE_CONFIRMATIONS: String(s.dc.cfg.confirmations),
        LOCAL_RPC_URL: s.dc.rpcUrl,
        CHAINPE_API_URL: s.apiUrl,
        ...(o.apiKey ? { CHAINPE_API_KEY: o.apiKey } : {}),
        CHAINPE_PRIVATE_KEY: o.key,
      },
      io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    });
    let json = null;
    try {
      json = JSON.parse(out.join('\n'));
    } catch {
      json = null;
    }
    return { code, json, output: [...out, ...err].join('\n') };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
