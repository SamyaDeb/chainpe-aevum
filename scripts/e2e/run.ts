/**
 * `npm run e2e` — the E2E suite on the local stack, and `npm run stack:local` — one local stack
 * kept running for the examples and for manual testing.
 *
 *   tsx scripts/e2e/run.ts [--runs 3] [--only e2e-01,e2e-06] [--workers 4] [--evidence]
 *       Prepares the shared prerequisites ONCE (compose Postgres, forge artifacts, the cached dev-chain state, the live dashboard build),
 *       then runs the scenario files with Vitest (scripts/e2e/vitest.config.ts). Every scenario file starts its own anvil + database +
 *       services, so the files run in parallel and never share state. `--runs N` repeats the whole suite N times and fails unless every
 *       run is green; `--evidence` writes reports/e2e-<date>.md.
 *
 *   tsx scripts/e2e/run.ts --serve [--env-file .chainpe-local.env]
 *       Brings up the full local stack once (anvil + MockFiatToken + every contract, Postgres, API + WS, indexer + fetch workers,
 *       relayer + keeper, trust worker + commit publisher, validator) and keeps it running until Ctrl-C. Writes an env file the CLI,
 *       the SDK and the examples read (network `local`, RPC, deployment file, API URL, confirmations 3) and serves a dev faucet
 *       (`POST <faucet>/fund {"address"}` → 10 native + 5 MockFiatToken via anvil-only RPCs). Local only: nothing here reaches Aevum.
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { REPO_ROOT, ensurePostgres, freePort, fundAccount, startDevChain } from '@chainpe-aevum/devkit';
import { toAtomic } from '@chainpe-aevum/shared';

const pexec = promisify(execFile);
const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const opt = (name: string, fallback?: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1]!.startsWith('--') ? argv[i + 1]! : fallback;
};
const log = (m: string) => process.stderr.write(`[e2e] ${m}\n`);

async function prepare(o: { dashboard: boolean }) {
  for (const bin of ['anvil', 'forge']) {
    try {
      await pexec(bin, ['--version']);
    } catch {
      throw new Error(`${bin} not found: install Foundry v1.5.1`);
    }
  }
  if (!existsSync(join(REPO_ROOT, 'contracts/lib/forge-std'))) {
    log('installing pinned forge deps');
    await pexec('bash', ['scripts/install-forge-deps.sh'], { cwd: REPO_ROOT, maxBuffer: 64 << 20 });
  }
  log('forge build (no-op when up to date)');
  await pexec('forge', ['build'], { cwd: join(REPO_ROOT, 'contracts'), maxBuffer: 64 << 20 });
  log('postgres (docker compose)');
  await ensurePostgres();
  log('dev chain state (deploys once, then cached)');
  const dc = await startDevChain();
  await dc.stop();
  if (o.dashboard) {
    log('live dashboard build (apps/dashboard/dist-e2e)');
    const { buildDashboard } = await import('./lib/dashboard.ts');
    await buildDashboard(true);
  }
}

interface VitestJson {
  numFailedTests: number;
  numPassedTests: number;
  numTotalTests: number;
  testResults: Array<{
    name: string;
    status: string;
    startTime: number;
    endTime: number;
    assertionResults: Array<{ title: string; status: string; duration?: number }>;
  }>;
}

async function runSuite(
  only: string[] | undefined,
  workers: string,
  out: string,
): Promise<{ code: number; json?: VitestJson }> {
  const files = only?.map((o) => `scripts/e2e/scenarios/${o}`) ?? [];
  const code = await new Promise<number>((resolve) => {
    const p = spawn('npx', ['vitest', 'run', '-c', 'scripts/e2e/vitest.config.ts', ...files], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: { ...process.env, E2E_JSON: out, E2E_WORKERS: workers },
    });
    p.on('exit', (c) => resolve(c ?? 1));
  });
  return { code, ...(existsSync(out) ? { json: JSON.parse(readFileSync(out, 'utf8')) as VitestJson } : {}) };
}

async function e2e() {
  const runs = parseInt(opt('runs', '1')!, 10);
  const only = opt('only')?.split(',');
  const workers = opt('workers', process.env.E2E_WORKERS ?? '4')!;
  const t0 = Date.now();
  await prepare({ dashboard: !only || only.some((o) => o.startsWith('e2e-01')) });
  log(`prepared in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const dir = mkdtempSync(join(tmpdir(), 'chainpe-e2e-'));
  const results: Array<{ run: number; code: number; ms: number; json?: VitestJson }> = [];
  for (let i = 1; i <= runs; i++) {
    log(`run ${i}/${runs}`);
    const s = Date.now();
    const r = await runSuite(only, workers, join(dir, `run-${i}.json`));
    results.push({ run: i, code: r.code, ms: Date.now() - s, ...(r.json ? { json: r.json } : {}) });
    log(
      `run ${i}: ${r.code === 0 ? 'GREEN' : 'RED'} (${r.json?.numPassedTests ?? '?'}/${r.json?.numTotalTests ?? '?'} tests, ${((Date.now() - s) / 1000).toFixed(1)} s)`,
    );
  }
  const green = results.every((r) => r.code === 0);
  if (flag('evidence')) writeEvidence(results, workers);
  rmSync(dir, { recursive: true, force: true });
  log(green ? `all ${runs} run(s) green` : 'FAILED');
  process.exitCode = green ? 0 : 1;
}

function writeEvidence(results: Array<{ run: number; code: number; ms: number; json?: VitestJson }>, workers: string) {
  const date = new Date().toISOString().slice(0, 10);
  const file = join(REPO_ROOT, `reports/e2e-${date}.md`);
  const lines = [
    `# E2E suite — ${date}`,
    '',
    'Command: `npm run e2e -- --runs ' +
      results.length +
      ' --evidence` (scripts/e2e/run.ts). Local stack only: anvil (shanghai, chain 31337, ' +
      'the real contracts), compose Postgres 16, API + WS hub, indexer + fetch workers, relayer + keeper, trust worker + commit publisher, ' +
      `validator, \`chainpe start\` in front of a backend stub. One isolated chain + database per scenario file, ${workers} files in parallel. ` +
      'No Aevum transaction, no testnet funds.',
    '',
    `Node ${process.version} · ${process.platform}/${process.arch}`,
    '',
    '## Runs',
    '',
    '| Run | Result | Tests | Wall time |',
    '|---|---|---|---|',
    ...results.map(
      (r) =>
        `| ${r.run} | ${r.code === 0 ? 'green' : 'RED'} | ${r.json?.numPassedTests ?? '?'}/${r.json?.numTotalTests ?? '?'} | ${(r.ms / 1000).toFixed(1)} s |`,
    ),
    '',
    '## Scenarios (last run)',
    '',
    '| File | Result | Tests | Duration |',
    '|---|---|---|---|',
    ...(results.at(-1)?.json?.testResults ?? []).map((t) => {
      const n = t.assertionResults.length;
      const p = t.assertionResults.filter((a) => a.status === 'passed').length;
      return `| \`${relative(REPO_ROOT, t.name)}\` | ${t.status} | ${p}/${n} | ${((t.endTime - t.startTime) / 1000).toFixed(1)} s |`;
    }),
    '',
    '## Steps (last run)',
    '',
    ...(results.at(-1)?.json?.testResults ?? []).flatMap((t) => [
      `### ${relative(REPO_ROOT, t.name)}`,
      '',
      ...t.assertionResults.map((a) => `- ${a.status === 'passed' ? '✓' : '✗'} ${a.title}`),
      '',
    ]),
  ];
  mkdirSync(join(REPO_ROOT, 'reports'), { recursive: true });
  writeFileSync(file, lines.join('\n'));
  log(`evidence: ${relative(REPO_ROOT, file)}`);
}

async function serve() {
  await prepare({ dashboard: false });
  const { startStack } = await import('./lib/stack.ts');
  const s = await startStack();
  const faucetPort = parseInt(opt('faucet-port', '0')!, 10) || (await freePort());
  const faucet = createServer((req, res) => {
    const reply = (code: number, body: unknown) =>
      res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.method !== 'POST' || req.url !== '/fund') return void reply(404, { error: 'POST /fund {"address"}' });
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      void (async (): Promise<void> => {
        try {
          const { address } = JSON.parse(body) as { address?: string };
          if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address))
            return void reply(400, { error: 'address must be 0x + 40 hex' });
          await fundAccount(s.dc, address as `0x${string}`, { tusd8: toAtomic('5') });
          reply(200, { address, native: '10', tusd8: '5' });
        } catch (e) {
          reply(500, { error: e instanceof Error ? e.message.split('\n')[0] : String(e) });
        }
      })();
    });
  });
  await new Promise<void>((r) => faucet.listen(faucetPort, '127.0.0.1', r));
  const envFile = opt('env-file', join(REPO_ROOT, '.chainpe-local.env'))!;
  const deployment = join(REPO_ROOT, 'contracts/deployments/local.json');
  mkdirSync(join(REPO_ROOT, 'contracts/deployments'), { recursive: true });
  writeFileSync(deployment, readFileSync(s.dc.deploymentPath));
  const env = {
    CHAINPE_NETWORK: 'local',
    LOCAL_RPC_URL: s.dc.rpcUrl,
    CHAINPE_DEPLOYMENT_FILE: deployment,
    CHAINPE_API_URL: s.apiUrl,
    CHAINPE_CONFIRMATIONS: String(s.dc.cfg.confirmations),
    CHAINPE_LOCAL_FAUCET_URL: `http://127.0.0.1:${faucetPort}/fund`,
  };
  writeFileSync(
    envFile,
    Object.entries(env)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n') + '\n',
  );
  console.log(`local stack up (chain 31337, confirmations ${s.dc.cfg.confirmations}) — local only, never Aevum`);
  for (const [k, v] of Object.entries(env)) console.log(`  ${k}=${v}`);
  console.log(
    `env file: ${relative(process.cwd(), envFile) || envFile}   (load it: set -a; . ${relative(process.cwd(), envFile)}; set +a)`,
  );
  console.log('Ctrl-C to stop.');
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    faucet.close();
    rmSync(envFile, { force: true });
    void s.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (flag('serve')) await serve();
else await e2e();
