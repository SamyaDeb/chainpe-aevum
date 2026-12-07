/**
 * one isolated local stack per E2E scenario, with every ChainPe process of the demo running in
 * this Node process exactly as their `main.ts` loops run them:
 *   - its own anvil (shanghai, the real contracts, packages/devkit cached deploy) and its own Postgres database (compose Postgres);
 *   - indexer loop + its fetch workers (no endpoint probes), relayer loop + keeper (claimRefund included), API (HTTP + WS hub), trust worker (LISTEN chainpe_events → debounce →
 *     recompute, like services/trust-scoring/src/main.ts) + commit publisher (SCORER_ROLE), validator service (its own key);
 *   - an empty-block miner (500 ms) so confirmations advance like Aevum, with `confirmations = 3` (Aevum's finality).
 *
 * Clock: anvil drives time (`evm_setNextBlockTimestamp`); the API (`now`), the trust worker (`now`) and the publisher (`nowMs`) read the
 * same chain clock, so a warp moves every component together. Nothing here talks to Aevum testnet; every key is generated at runtime
 * and stays in memory (never printed, never written).
 */
import type { Server } from 'node:http';
import { Writable } from 'node:stream';
import pg from 'pg';
import pino from 'pino';
import { sql, type SQL } from 'drizzle-orm';
import { createWalletClient, http, type Account, type LocalAccount } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { attachWebSocket, createApp, type Ctx } from '@chainpe-aevum/api';
import {
  createTestDb,
  freePort,
  fundAccount,
  rawRpc,
  startDevChain,
  type DevChain,
  type TestDb,
} from '@chainpe-aevum/devkit';
import { Indexer, runQueueOnce, type WorkerContext } from '@chainpe-aevum/indexer';
import { Relayer, runKeeper } from '@chainpe-aevum/relayer';
import { ChainPe } from '@chainpe-aevum/sdk';
import { requireContract, toViemChain } from '@chainpe-aevum/shared';
import { MODEL_V1 } from '@chainpe-aevum/trust-engine';
import { CommitPublisher, confirmedEvents, TrustWorker, ValidatorService } from '@chainpe-aevum/trust-scoring';

export interface StackOptions {
  /** blocks for `confirmed` (Aevum: 3) */
  confirmations?: number;
  /** trust worker debounce (production default 2 s). E2E-01 coalesces one job's events into one recompute with a longer value. */
  trustDebounceMs?: number;
  /** extra trust config: `chainpeValidators` always contains this stack's validator */
  neutralFunders?: string[];
}

/** Background loops a scenario may hold (E2E-12 holds the relayer to change the price between quote and submission). */
export type LoopName = 'indexer' | 'workers' | 'relayer' | 'keeper' | 'trust' | 'publisher' | 'validator' | 'miner';

export interface ChainClock {
  /** chain time (unix seconds) as every component sees it */
  nowS(): number;
  /** set the next block's timestamp and mine it (the miner keeps the offset afterwards) */
  setTime(unixS: number): Promise<void>;
  /** move the chain `seconds` forward and mine one block */
  warp(seconds: number): Promise<void>;
  /** re-read the latest block's timestamp */
  sync(): Promise<void>;
}

export interface Stack {
  dc: DevChain;
  t: TestDb;
  apiUrl: string;
  wsUrl: string;
  clock: ChainClock;
  indexer: Indexer;
  relayer: Relayer;
  worker: TrustWorker;
  publisher: CommitPublisher;
  validator: ValidatorService;
  /** the validator's key (trust.validators: cv = 1.0); fixtures use it to answer seeded market jobs */
  validatorAccount: LocalAccount;
  /** the relayer's address */
  relayerAddress: `0x${string}`;
  /** a SIWE session + an API key with every scope, for `account` */
  apiKeyFor(account: LocalAccount): Promise<string>;
  /** a SIWE session cookie for `account` (dashboard routes, WS approvals topic) */
  sessionCookie(account: LocalAccount): Promise<string>;
  /** an SDK bound to this stack (API + relayer submission) */
  sdk(account?: Account & LocalAccount, o?: { agentId?: bigint; apiKeyFrom?: LocalAccount }): Promise<ChainPe>;
  /** rows of a SQL query against this scenario's database */
  q<T = Record<string, unknown>>(query: SQL): Promise<T[]>;
  /** the last background-loop errors (transient ones are expected; a scenario prints them when it fails) */
  errors: string[];
  pause(...loops: LoopName[]): void;
  /** pause, then wait until a pass of those loops that was already running has finished */
  drain(...loops: LoopName[]): Promise<void>;
  resume(...loops: LoopName[]): void;
  /** recompute + commit now (cold start, or when a scenario needs a score before the next event-driven pass) */
  scoreAll(): Promise<void>;
  stop(): Promise<void>;
}

const quiet = { info() {}, warn() {}, error() {} };

export async function startStack(o: StackOptions = {}): Promise<Stack> {
  const [dc, t] = await Promise.all([startDevChain(), createTestDb()]);
  dc.cfg = { ...dc.cfg, confirmations: o.confirmations ?? 3 };

  // ---- chain clock: offset between the latest block's timestamp and the wall clock
  let offsetMs = 0;
  const clock: ChainClock = {
    nowS: () => Math.floor((Date.now() + offsetMs) / 1000),
    async sync() {
      const b = await dc.publicClient.getBlock({ blockTag: 'latest' });
      const chainMs = parseInt(b.timestamp.toString(), 10) * 1000;
      // the chain never runs behind the wall clock between blocks: anvil stamps new blocks with wall time + its own offset
      offsetMs = Math.max(offsetMs, chainMs - Date.now());
    },
    async setTime(unixS) {
      await rawRpc(dc.rpcUrl, 'evm_setNextBlockTimestamp', [`0x${unixS.toString(16)}`]);
      await rawRpc(dc.rpcUrl, 'evm_mine');
      offsetMs = unixS * 1000 - Date.now();
    },
    async warp(seconds) {
      await clock.sync();
      await clock.setTime(clock.nowS() + seconds);
    },
  };
  await clock.sync();

  const indexer = new Indexer({ db: t.db, client: dc.publicClient, cfg: dc.cfg, logger: quiet });
  const relayerAccount = privateKeyToAccount(generatePrivateKey());
  const validatorAccount = privateKeyToAccount(generatePrivateKey());
  await fundAccount(dc, relayerAccount.address, { native: 10n ** 19n });
  await fundAccount(dc, validatorAccount.address, { native: 10n ** 19n });
  const relayer = new Relayer({
    db: t.db,
    cfg: dc.cfg,
    client: dc.publicClient,
    account: relayerAccount,
    x402: true,
    logger: quiet,
  });
  await indexer.tick();
  await relayer.heartbeat();

  const port = await freePort();
  const app = createApp({
    db: t.db,
    cfg: dc.cfg,
    client: dc.publicClient,
    now: () => new Date(clock.nowS() * 1000),
    env: {
      // ServiceRegistry accepts only https:// or ipfs:// metadataURIs (also on 31337): stored document URLs are https-shaped; every
      // reader in this stack resolves documents through the API path (/v1/evidence/<hash>)
      PUBLIC_BASE_URL: `https://127.0.0.1:${port}`,
      SIWE_DOMAIN: 'localhost',
      CORS_ORIGINS: '',
      SESSION_SECRET: 'e2e-session-secret-at-least-32-bytes!!',
      RATE_LIMIT_PUBLIC_PER_MIN: '100000',
      PAYMENTS_DISABLED: '0',
      X402_ENABLED: '1',
      INDEXER_MAX_LAG_BLOCKS: '3',
    },
    logger: pino({ level: 'silent' }, new Writable({ write: (_c, _e, cb) => cb() })),
  });
  const server = await new Promise<Server>((r) => {
    const s = app.listen(port, '127.0.0.1', () => r(s));
  });
  const apiUrl = `http://127.0.0.1:${port}/v1`;
  const ws = await attachWebSocket(server, app.locals.ctx as Ctx);

  // ---- trust worker + publisher (services/trust-scoring/src/main.ts loop, chain clock)
  const worker = new TrustWorker({
    db: t.db,
    chainId: dc.chainId,
    spec: MODEL_V1,
    trust: {
      neutralFunders: o.neutralFunders ?? [],
      sharedHostSuffixes: [],
      chainpeValidators: [validatorAccount.address.toLowerCase()],
    },
    now: () => clock.nowS(),
    debounceMs: o.trustDebounceMs ?? 2000,
    graphIntervalMs: 3_600_000,
    logger: quiet,
  });
  await worker.guardModel();
  const publisher = new CommitPublisher({
    db: t.db,
    chainId: dc.chainId,
    registry: requireContract(dc.cfg, 'trustScoreRegistry'),
    publicClient: dc.publicClient,
    // the SCORER: anvil dev account 8 (SCORER_ROLE from the deploy), unlocked, never the deployer
    wallet: createWalletClient({ account: dc.scorer, chain: toViemChain(dc.cfg), transport: http(dc.rpcUrl) }),
    cadenceMs: 1000,
    minTxIntervalMs: 0,
    nowMs: () => clock.nowS() * 1000,
    logger: quiet,
  });
  const validator = new ValidatorService({
    db: t.db,
    cfg: dc.cfg,
    publicClient: dc.publicClient,
    wallet: createWalletClient({ account: validatorAccount, chain: toViemChain(dc.cfg), transport: http(dc.rpcUrl) }),
    reportBaseUrl: `http://127.0.0.1:${port}`,
    logger: quiet,
  });
  await validator.assertSeparateKey();

  const listener = new pg.Client({ connectionString: t.url });
  await listener.connect();
  let wakeTrust: (() => void) | null = null;
  listener.on('notification', (n) => {
    const evs = confirmedEvents(n.payload ?? '');
    if (evs.length === 0) return;
    void worker
      .agentsForEvents(evs)
      .then((ids) => {
        worker.touch(ids);
        wakeTrust?.();
      })
      .catch(() => {});
  });
  await listener.query('LISTEN chainpe_events');

  // ---- loops
  const held = new Set<LoopName>();
  const running = new Set<LoopName>();
  let stopped = false;
  const errors: string[] = [];
  const loop = async (name: LoopName, fn: () => Promise<unknown>, ms: number, wake?: (w: () => void) => void) => {
    while (!stopped) {
      if (!held.has(name)) {
        running.add(name);
        try {
          await fn();
        } catch (e) {
          // transient (a block mined mid-pass, a reorg): the next pass retries, like the processes do
          errors.push(`${name}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
          if (errors.length > 200) errors.shift();
        } finally {
          running.delete(name);
        }
      }
      await new Promise<void>((r) => {
        wake?.(r);
        setTimeout(r, ms);
      });
    }
  };
  // indexer fetch workers (registration, metadata, evidence, funding): the ChainPe store is read from the DB (storeBaseUrl). The
  // endpoint probes are not run: the market agents' endpoints are not reachable locally, and a probe result would move the ranking.
  const wctx: WorkerContext = {
    db: t.db,
    cfg: dc.cfg,
    client: dc.publicClient,
    storeBaseUrl: `https://127.0.0.1:${port}`,
  };
  const loops = [
    loop('indexer', () => indexer.tick(), 200),
    loop(
      'workers',
      async () => {
        for (const q of ['fetch.registration', 'fetch.metadata', 'fetch.evidence', 'funding.backfill'] as const)
          await runQueueOnce(wctx, q);
      },
      300,
    ),
    loop('relayer', () => relayer.processOnce(), 200),
    loop('keeper', () => runKeeper(relayer), 1000),
    loop('miner', () => clock.sync(), 250),
    loop(
      'trust',
      async () => {
        const due = worker.due();
        if (due.length > 0) await worker.recompute(due, { reason: 'event' });
      },
      250,
      (w) => (wakeTrust = w),
    ),
    loop('publisher', async () => ((await publisher.tick())?.sent ? publisher.divergence() : null), 500),
    loop('validator', () => validator.tick(), 300),
  ];
  // anvil automines per tx; an empty block every 500 ms makes confirmations advance like a real chain
  const miner = setInterval(() => {
    if (held.has('miner')) return;
    void rawRpc(dc.rpcUrl, 'evm_mine').catch(() => {});
  }, 500);

  const post = async (path: string, body: unknown, cookie?: string) => {
    const r = await fetch(`${apiUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    return { json: (await r.json()) as Record<string, string>, cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const sessionCookie = async (account: LocalAccount) => {
    const n = await post('/auth/nonce', { address: account.address });
    if (!n.json.message) throw new Error(`SIWE nonce failed: ${JSON.stringify(n.json)}`);
    const v = await post('/auth/verify', {
      message: n.json.message,
      signature: await account.signMessage({ message: n.json.message }),
    });
    if (!v.cookie) throw new Error(`SIWE verify failed: ${JSON.stringify(v.json)}`);
    return v.cookie;
  };
  const apiKeyFor = async (account: LocalAccount) => {
    const k = await post(
      '/keys',
      { name: 'e2e', scopes: ['read', 'intents:write', 'evidence:write', 'services:write'] },
      await sessionCookie(account),
    );
    if (!k.json.key) throw new Error(`API key failed: ${JSON.stringify(k.json)}`);
    return k.json.key;
  };

  return {
    dc,
    t,
    apiUrl,
    wsUrl: `ws://127.0.0.1:${port}/v1/ws`,
    clock,
    indexer,
    relayer,
    worker,
    publisher,
    validator,
    validatorAccount,
    relayerAddress: relayerAccount.address,
    apiKeyFor,
    sessionCookie,
    async sdk(account, so = {}) {
      const keyOwner = so.apiKeyFrom ?? account;
      return new ChainPe({
        network: dc.cfg,
        rpcUrl: dc.rpcUrl,
        apiUrl,
        ...(account ? { account } : {}),
        ...(keyOwner ? { apiKey: await apiKeyFor(keyOwner) } : {}),
        ...(so.agentId !== undefined ? { agentId: so.agentId } : {}),
      }).init();
    },
    async q<T>(query: SQL) {
      return (await t.db.execute(query)).rows as T[];
    },
    errors,
    pause: (...names) => names.forEach((n) => held.add(n)),
    async drain(...names) {
      names.forEach((n) => held.add(n));
      while (names.some((n) => running.has(n))) await new Promise((r) => setTimeout(r, 50));
    },
    resume: (...names) => names.forEach((n) => held.delete(n)),
    async scoreAll() {
      await worker.recompute(undefined, { reason: 'startup', persistGraph: true });
      await publisher.publishOnce();
    },
    async stop() {
      stopped = true;
      clearInterval(miner);
      wakeTrust?.();
      await Promise.all(loops);
      await listener.end().catch(() => {});
      await ws.close();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      await t.drop();
      await dc.stop();
    },
  };
}

export { sql };
