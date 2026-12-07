/**
 * Local dev chain (M3 task A5): anvil (shanghai) + MockFiatToken + ERC-8004 registries + ChainPe contracts (incl. TrustScoreRegistry
 * and, since M5, PaymentPolicy), deployed with the
 * same forge scripts and write-deployment.mjs as the M2 rehearsal (contracts/script/rehearse-m2.sh).
 *
 * No private key is used or stored: anvil's dev accounts are unlocked, so the deploy runs with `--unlocked --sender <eth_accounts[0]>`
 * (eth_sendTransaction). Tests that must sign (EIP-3009, EIP-712) create random throwaway keys at runtime with viem
 * `generatePrivateKey()` and fund them with anvil-only RPCs (`fundAccount`).
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  http,
  type Address,
  type Hex,
  type PublicClient,
  type TestClient,
} from 'viem';
import { fiatTokenAbi, getNetwork, toViemChain, type DeploymentFile, type NetworkConfig } from '@chainpe-aevum/shared';
import { MODEL_V1, MODEL_V2, specHash } from '@chainpe-aevum/trust-engine';

const pexec = promisify(execFile);

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const CONTRACTS = join(REPO_ROOT, 'contracts');
/** anvil dev account index of the SCORER (TrustScoreRegistry SCORER_ROLE): separate from the deployer (0) */
export const DEV_SCORER_INDEX = 8;

export interface DevChainOptions {
  /** Port for anvil; default: a free port. */
  port?: number;
  /** Seconds per block. 0/undefined = automine (fast, deterministic tests). `npm run dev:chain` uses 1. */
  blockTime?: number;
  /** Write the deployment JSON here too (e.g. contracts/deployments/local.json). Default: only in the temp dir. */
  out?: string;
  /** Print progress. */
  verbose?: boolean;
  /**
   * Reuse a cached anvil state (anvil_dumpState → anvil_loadState; blocks and logs are kept) keyed by the hash of the deployed
   * artifacts and deploy scripts. A fresh deploy takes ~50 s; a cached start < 2 s. Default true.
   */
  cache?: boolean;
}

export interface DevChain {
  rpcUrl: string;
  port: number;
  chainId: number;
  /** Deployment JSON format, written by write-deployment.mjs. */
  deployment: DeploymentFile & Record<string, unknown>;
  deploymentPath: string;
  /** getNetwork('local') bound to this chain and deployment. */
  cfg: NetworkConfig;
  /** Unlocked anvil account that deployed everything (admin, pauser, arbiter; MockFiatToken admin). */
  deployer: Address;
  /** Unlocked anvil account holding SCORER_ROLE on the TrustScoreRegistry (a separate key, index DEV_SCORER_INDEX). */
  scorer: Address;
  publicClient: PublicClient;
  testClient: TestClient;
  stop(): Promise<void>;
}

export async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => (typeof addr === 'object' && addr ? res(addr.port) : rej(new Error('no port'))));
    });
  });
}

async function rpc<T>(url: string, method: string, params: unknown[] = []): Promise<T> {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: T; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result as T;
}

/**
 * Waits for this anvil process's own `Listening on 127.0.0.1:<port>` line. Readiness is never taken from "something answers
 * on the port": with parallel test files, another file's anvil (same chain id 31337) could answer while ours fails to bind,
 * and the two suites would then share, and corrupt (evm_revert), one chain.
 */
function waitForListening(proc: ChildProcess, timeoutMs: number): Promise<number> {
  return new Promise((res, rej) => {
    let out = '';
    let err = '';
    const done = (f: () => void) => {
      clearTimeout(timer);
      proc.stdout?.off('data', onOut);
      proc.stderr?.off('data', onErr);
      proc.off('exit', onExit);
      // anvil logs every RPC call without --silent: keep draining stdout so the pipe never fills
      proc.stdout?.resume();
      f();
    };
    const onOut = (d: Buffer) => {
      out += d.toString();
      const m = /Listening on 127\.0\.0\.1:(\d+)/.exec(out);
      if (m) done(() => res(parseInt(m[1]!, 10)));
    };
    const onErr = (d: Buffer) => (err += d.toString());
    const onExit = (code: number | null) => done(() => rej(new Error(`anvil exited (${code}): ${err.trim()}`)));
    const timer = setTimeout(() => {
      proc.kill();
      done(() => rej(new Error(`anvil did not report a listening port within ${timeoutMs} ms: ${err.trim()}`)));
    }, timeoutMs);
    proc.stdout?.on('data', onOut);
    proc.stderr?.on('data', onErr);
    proc.once('exit', onExit);
  });
}

/**
 * Starts anvil --hardfork shanghai and waits until it answers. Without `opts.port` anvil binds port 0 (the OS picks a free
 * port atomically) and the port is read from anvil's own output, so parallel test files can never race for a port.
 */
export async function startAnvil(opts: { port?: number; blockTime?: number; verbose?: boolean } = {}): Promise<{
  rpcUrl: string;
  port: number;
  proc: ChildProcess;
}> {
  const args = ['--hardfork', 'shanghai', '--chain-id', '31337', '--port', String(opts.port ?? 0)];
  if (opts.blockTime) args.push('--block-time', String(opts.blockTime));
  const proc = spawn('anvil', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const port = await waitForListening(proc, 10_000);
  const rpcUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) throw new Error(`anvil exited (${proc.exitCode}) after binding ${rpcUrl}`);
    try {
      await rpc(rpcUrl, 'eth_chainId');
      return { rpcUrl, port, proc };
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  proc.kill();
  throw new Error(`anvil did not answer on ${rpcUrl}`);
}

async function run(cmd: string, args: string[], env: Record<string, string>, verbose?: boolean): Promise<string> {
  try {
    const { stdout } = await pexec(cmd, args, {
      cwd: CONTRACTS,
      env: { ...process.env, ...env },
      maxBuffer: 64 * 1024 * 1024,
    });
    if (verbose) process.stderr.write(stdout.split('\n').slice(-3).join('\n') + '\n');
    return stdout;
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message: string };
    throw new Error(
      `${cmd} ${args[0]} ${args[1] ?? ''} failed: ${err.message}\n${err.stdout ?? ''}\n${err.stderr ?? ''}`,
      {
        cause: e,
      },
    );
  }
}

/**
 * Deploys MockFiatToken, DeployErc8004 and DeployChainPe on `rpcUrl` from the unlocked `deployer` and writes the deployment
 * JSON with write-deployment.mjs (--stage erc8004 then --stage full). Returns the path of the JSON.
 */
export async function deployDevContracts(
  rpcUrl: string,
  deployer: Address,
  workDir: string,
  verbose?: boolean,
): Promise<string> {
  const broadcast = join(workDir, 'broadcast');
  const out = join(workDir, 'deployment.json');
  const env = { FOUNDRY_BROADCAST: broadcast };
  const cfg0 = getNetwork('local', {
    env: {},
    deployment: { network: 'local', chainId: 31337, token: { address: '0x0000000000000000000000000000000000000001' } },
  });
  const unlocked = ['--rpc-url', rpcUrl, '--unlocked'];
  // M4: the SCORER is a separate anvil dev account (index 8), never the deployer; only its address is used here
  const scorer = (await rpc<Address[]>(rpcUrl, 'eth_accounts'))[DEV_SCORER_INDEX]!;
  const tokenJson = await run(
    'forge',
    ['create', 'test/mocks/MockFiatToken.sol:MockFiatToken', ...unlocked, '--from', deployer, '--broadcast', '--json'],
    env,
    verbose,
  );
  const m = /"deployedTo"\s*:\s*"(0x[0-9a-fA-F]{40})"/.exec(tokenJson);
  if (!m) throw new Error(`forge create MockFiatToken: no deployedTo in output:\n${tokenJson}`);
  const token = m[1] as Address;
  await run(
    'forge',
    ['script', 'script/DeployErc8004.s.sol', ...unlocked, '--sender', deployer, '--broadcast', '--slow'],
    { ...env, CHAINPE_CREATE2_DEPLOYER: cfg0.infra.create2Deployer },
    verbose,
  );
  const wd = ['script/write-deployment.mjs', '--network', 'local', '--chain-id', '31337', '--broadcast-dir', broadcast];
  await run('node', [...wd, '--stage', 'erc8004', '--out', out], env, verbose);
  const stage1 = JSON.parse(readFileSync(out, 'utf8')) as {
    contracts: { identityRegistry: { proxy: Address }; validationRegistry: { proxy: Address } };
  };
  await run(
    'forge',
    ['script', 'script/DeployChainPe.s.sol', ...unlocked, '--sender', deployer, '--broadcast', '--slow'],
    {
      ...env,
      CHAINPE_TOKEN_ADDRESS: token,
      CHAINPE_IDENTITY_REGISTRY_ADDRESS: stage1.contracts.identityRegistry.proxy,
      CHAINPE_VALIDATION_REGISTRY_ADDRESS: stage1.contracts.validationRegistry.proxy,
      SCORER_ADDRESS: scorer,
      TRUST_MODEL_SPEC_HASH: specHash(MODEL_V1),
      TRUST_MODEL_V2_SPEC_HASH: specHash(MODEL_V2), // the dev chain registers both
      // local test chains keep the deployer as pauser + arbiter (the tests drive both); real deploys need four keys
      ALLOW_SHARED_ROLES: '1',
    },
    verbose,
  );
  await run('node', [...wd, '--stage', 'full', '--out', out], env, verbose);
  return out;
}

const CACHE_INPUTS = [
  'out/MockFiatToken.sol/MockFiatToken.json',
  'out/IdentityRegistryUpgradeable.sol/IdentityRegistryUpgradeable.json',
  'out/ReputationRegistryUpgradeable.sol/ReputationRegistryUpgradeable.json',
  'out/ValidationRegistryUpgradeable.sol/ValidationRegistryUpgradeable.json',
  'out/HardhatMinimalUUPS.sol/HardhatMinimalUUPS.json',
  'out/ServiceRegistry.sol/ServiceRegistry.json',
  'out/ChainPePayment.sol/ChainPePayment.json',
  'out/AgentPaymentEscrow.sol/AgentPaymentEscrow.json',
  'out/TrustScoreRegistry.sol/TrustScoreRegistry.json',
  'out/PaymentPolicy.sol/PaymentPolicy.json', // M5
  '../packages/trust-engine/models/v1.json',
  '../packages/trust-engine/models/v2.json',
  'script/DeployErc8004.s.sol',
  'script/DeployChainPe.s.sol',
  'script/write-deployment.mjs',
];

/** Hash of everything the deployed state depends on; undefined when an artifact is missing (forge build not run yet). */
function cacheKey(): string | undefined {
  const h = createHash('sha256');
  for (const f of CACHE_INPUTS) {
    const p = join(CONTRACTS, f);
    if (!existsSync(p)) return undefined;
    const raw = readFileSync(p);
    // artifacts: hash only the deployed bytecode + abi (forge rewrites other metadata on rebuilds)
    if (f.endsWith('.json') && f.startsWith('out/')) {
      const j = JSON.parse(raw.toString('utf8')) as { abi: unknown; bytecode: { object: string } };
      h.update(JSON.stringify(j.abi)).update(j.bytecode.object);
    } else h.update(raw);
  }
  return h.digest('hex').slice(0, 16);
}

const CACHE_DIR = join(tmpdir(), 'chainpe-aevum-devchain-cache');

/** Starts anvil and deploys everything (or loads the cached deployed state). Call `stop()` when done (also killed on exit). */
export async function startDevChain(opts: DevChainOptions = {}): Promise<DevChain> {
  const { rpcUrl, port, proc } = await startAnvil({ port: opts.port, verbose: opts.verbose });
  const kill = () => proc.kill();
  process.once('exit', kill);
  const workDir = mkdtempSync(join(tmpdir(), 'chainpe-devchain-'));
  try {
    const accounts = await rpc<Address[]>(rpcUrl, 'eth_accounts');
    const deployer = accounts[0]!;
    const key = opts.cache === false ? undefined : cacheKey();
    const cacheState = key ? join(CACHE_DIR, `${key}.state.json`) : undefined;
    const cacheDeployment = key ? join(CACHE_DIR, `${key}.deployment.json`) : undefined;
    let path: string;
    if (cacheState && cacheDeployment && existsSync(cacheState) && existsSync(cacheDeployment)) {
      await rpc(rpcUrl, 'anvil_loadState', [readFileSync(cacheState, 'utf8')]);
      path = join(workDir, 'deployment.json');
      copyFileSync(cacheDeployment, path);
      if (opts.verbose) process.stderr.write(`dev chain: loaded cached state ${key}\n`);
    } else {
      path = await deployDevContracts(rpcUrl, deployer, workDir, opts.verbose);
      if (cacheState && cacheDeployment) {
        mkdirSync(CACHE_DIR, { recursive: true });
        // write-then-rename: parallel test workers may race on a cold cache
        const tag = `${process.pid}.${Date.now()}`;
        writeFileSync(`${cacheState}.${tag}`, await rpc<string>(rpcUrl, 'anvil_dumpState'));
        copyFileSync(path, `${cacheDeployment}.${tag}`);
        renameSync(`${cacheDeployment}.${tag}`, cacheDeployment);
        renameSync(`${cacheState}.${tag}`, cacheState);
      }
    }
    if (opts.out) {
      mkdirSync(dirname(opts.out), { recursive: true });
      copyFileSync(path, opts.out);
    }
    if (opts.blockTime) await rpc(rpcUrl, 'evm_setIntervalMining', [opts.blockTime]);
    const deployment = JSON.parse(readFileSync(path, 'utf8')) as DevChain['deployment'];
    const cfg = getNetwork('local', { env: { LOCAL_RPC_URL: rpcUrl }, deployment });
    const chain = toViemChain(cfg);
    const publicClient = createPublicClient({ chain, transport: http(rpcUrl), cacheTime: 0 }) as PublicClient;
    const testClient = createTestClient({ chain, mode: 'anvil', transport: http(rpcUrl) }) as unknown as TestClient;
    return {
      rpcUrl,
      port,
      chainId: 31337,
      deployment,
      deploymentPath: path,
      cfg,
      deployer,
      scorer: accounts[DEV_SCORER_INDEX]!,
      publicClient,
      testClient,
      async stop() {
        process.removeListener('exit', kill);
        proc.kill();
        await new Promise((r) => (proc.exitCode !== null ? r(null) : proc.once('exit', r)));
        rmSync(workDir, { recursive: true, force: true });
      },
    };
  } catch (e) {
    proc.kill();
    rmSync(workDir, { recursive: true, force: true });
    throw e;
  }
}

/** Gives `address` native gas (anvil_setBalance) and, optionally, MockFiatToken minted by the deployer (atomic units). */
export async function fundAccount(
  dc: Pick<DevChain, 'rpcUrl' | 'cfg' | 'deployer'>,
  address: Address,
  opts: { native?: bigint; tusd8?: bigint } = {},
): Promise<void> {
  await rpc(dc.rpcUrl, 'anvil_setBalance', [address, `0x${(opts.native ?? 10n ** 19n).toString(16)}`]);
  if (opts.tusd8 && opts.tusd8 > 0n) {
    const wallet = createWalletClient({ chain: toViemChain(dc.cfg), transport: http(dc.rpcUrl) });
    const hash = await wallet.writeContract({
      account: dc.deployer,
      address: dc.cfg.paymentTokens[0]!.address,
      abi: fiatTokenAbi,
      functionName: 'mint',
      args: [address, opts.tusd8],
    });
    const pc = createPublicClient({ chain: toViemChain(dc.cfg), transport: http(dc.rpcUrl) });
    await pc.waitForTransactionReceipt({ hash });
  }
}

/** Mines `n` blocks (anvil_mine). */
export async function mine(rpcUrl: string, n = 1): Promise<void> {
  await rpc(rpcUrl, 'anvil_mine', [`0x${n.toString(16)}`]);
}

export async function snapshot(rpcUrl: string): Promise<Hex> {
  return rpc<Hex>(rpcUrl, 'evm_snapshot');
}

export async function revert(rpcUrl: string, id: Hex): Promise<boolean> {
  return rpc<boolean>(rpcUrl, 'evm_revert', [id]);
}

export { rpc as rawRpc };
