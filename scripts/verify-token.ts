/**
 * tUSD8 behaviour check (steps 6–8).
 *
 * Part A (read-only, the real Aevum RPC): metadata, typehashes, domain, authorizationState, and the revert strings
 *         that `eth_call` can force without any privileged state (bad signature, expired, balance, allowance, …).
 * Part B (local anvil fork of Aevum, `--fork`): the real tUSD8 implementation bytecode, driven with impersonated
 *         token admins on the fork only: mint to a fresh in-memory key, EIP-3009 receive into a test receiver,
 *         replay, cancel, blacklist, pause, permit. Nothing is ever sent to Aevum.
 *
 * Never sends a transaction to Aevum. Never prints a private key (only addresses).
 * Usage: tsx scripts/verify-token.ts [--fork] [--fork-port 8599] [--out <file>]
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createTestClient,
  createWalletClient,
  http,
  keccak256,
  parseAbi,
  toBytes,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { expectedTokenDomainSeparator, toViemChain } from '../packages/shared/src/chain.ts';
import { getNetwork, paymentToken } from '../packages/shared/src/networks/index.ts';

const TOKEN_ABI = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function version() view returns (string)',
  'function paused() view returns (bool)',
  'function pauser() view returns (address)',
  'function blacklister() view returns (address)',
  'function masterMinter() view returns (address)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function nonces(address) view returns (uint256)',
  'function isBlacklisted(address) view returns (bool)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function TRANSFER_WITH_AUTHORIZATION_TYPEHASH() view returns (bytes32)',
  'function RECEIVE_WITH_AUTHORIZATION_TYPEHASH() view returns (bytes32)',
  'function CANCEL_AUTHORIZATION_TYPEHASH() view returns (bytes32)',
  'function PERMIT_TYPEHASH() view returns (bytes32)',
  'function authorizationState(address,bytes32) view returns (bool)',
  'function transfer(address,uint256) returns (bool)',
  'function approve(address,uint256) returns (bool)',
  'function transferFrom(address,address,uint256) returns (bool)',
  'function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)',
  'function receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)',
  'function cancelAuthorization(address,bytes32,bytes)',
  'function permit(address,address,uint256,uint256,bytes)',
  'function configureMinter(address,uint256) returns (bool)',
  'function mint(address,uint256) returns (bool)',
  'function blacklist(address)',
  'function unBlacklist(address)',
  'function pause()',
  'function unpause()',
]);
const RECEIVER_ABI = parseAbi(['function pull(address,address,uint256,uint256,uint256,bytes32,bytes)']);
const EIP3009_TYPES = (primary: 'ReceiveWithAuthorization' | 'TransferWithAuthorization') => ({
  [primary]: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
});

interface Row {
  check: string;
  expected: string;
  actual: string;
  ok: boolean;
}
const rows: { A: Row[]; B: Row[] } = { A: [], B: [] };
const record = (part: 'A' | 'B', check: string, expected: string, actual: string) => {
  const ok = actual === expected;
  rows[part].push({ check, expected, actual, ok });
  console.log(`${ok ? 'ok  ' : 'DIFF'} [${part}] ${check}: ${actual}${ok ? '' : `  (expected ${expected})`}`);
};

/** The revert reason of a failing call, or "no revert". */
async function revertOf(f: () => Promise<unknown>): Promise<string> {
  try {
    await f();
    return 'no revert';
  } catch (e) {
    if (e instanceof BaseError) {
      const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
      if (r instanceof ContractFunctionRevertedError) return r.reason ?? r.data?.errorName ?? r.shortMessage;
      return e.shortMessage;
    }
    return String(e);
  }
}

const rnd = (label: string): Hex => keccak256(toBytes(`${label}:${Date.now()}:${Math.random()}`));

async function partA(client: PublicClient, token: Address, now: bigint): Promise<void> {
  const cfg = getNetwork('aevum-testnet', { env: {}, deployment: null });
  const read = <T>(functionName: string, args: unknown[] = []) =>
    client.readContract({ address: token, abi: TOKEN_ABI, functionName, args } as never) as Promise<T>;
  record('A', 'name() / symbol()', 'tUSD8 / tUSD8', `${await read<string>('name')} / ${await read<string>('symbol')}`);
  record('A', 'decimals()', '6', String(await read<number>('decimals')));
  record('A', 'version()', '2', await read<string>('version'));
  record('A', 'paused()', 'false', String(await read<boolean>('paused')));
  record(
    'A',
    'DOMAIN_SEPARATOR() == config domain',
    expectedTokenDomainSeparator(cfg, paymentToken(cfg)),
    await read<Hex>('DOMAIN_SEPARATOR'),
  );
  const th = (s: string) => keccak256(toBytes(s));
  const auth = '(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)';
  record(
    'A',
    'RECEIVE_WITH_AUTHORIZATION_TYPEHASH',
    th(`ReceiveWithAuthorization${auth}`),
    await read<Hex>('RECEIVE_WITH_AUTHORIZATION_TYPEHASH'),
  );
  record(
    'A',
    'TRANSFER_WITH_AUTHORIZATION_TYPEHASH',
    th(`TransferWithAuthorization${auth}`),
    await read<Hex>('TRANSFER_WITH_AUTHORIZATION_TYPEHASH'),
  );
  record(
    'A',
    'CANCEL_AUTHORIZATION_TYPEHASH',
    th('CancelAuthorization(address authorizer,bytes32 nonce)'),
    await read<Hex>('CANCEL_AUTHORIZATION_TYPEHASH'),
  );
  record(
    'A',
    'PERMIT_TYPEHASH',
    th('Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)'),
    await read<Hex>('PERMIT_TYPEHASH'),
  );

  const empty = privateKeyToAccount(generatePrivateKey()); // fresh, holds nothing
  const other = privateKeyToAccount(generatePrivateKey()).address;
  record(
    'A',
    'authorizationState(fresh address, random nonce)',
    'false',
    String(await read<boolean>('authorizationState', [empty.address, rnd('n')])),
  );

  const sim = (functionName: string, args: unknown[], account: Address) =>
    revertOf(() => client.simulateContract({ address: token, abi: TOKEN_ABI, functionName, args, account } as never));
  record(
    'A',
    'transfer more than balance (eth_call)',
    'ERC20: transfer amount exceeds balance',
    await sim('transfer', [other, 1n], empty.address),
  );
  record(
    'A',
    'transferFrom without allowance',
    'ERC20: transfer amount exceeds allowance',
    await sim('transferFrom', [empty.address, other, 1n], other),
  );

  // EIP-3009 with a real signature by the fresh key, so the signature itself is valid
  const sign = (
    primary: 'ReceiveWithAuthorization' | 'TransferWithAuthorization',
    to: Address,
    va: bigint,
    vb: bigint,
    nonce: Hex,
  ) =>
    empty.signTypedData({
      domain: { name: 'tUSD8', version: '2', chainId: cfg.chainId, verifyingContract: token },
      types: EIP3009_TYPES(primary),
      primaryType: primary,
      message: { from: empty.address, to, value: 1n, validAfter: va, validBefore: vb, nonce },
    });
  const n1 = rnd('r');
  const good = await sign('ReceiveWithAuthorization', other, now - 60n, now + 600n, n1);
  record(
    'A',
    'receiveWithAuthorization, caller != to',
    'FiatTokenV2: caller must be the payee',
    await sim('receiveWithAuthorization', [empty.address, other, 1n, now - 60n, now + 600n, n1, good], empty.address),
  );
  record(
    'A',
    'receiveWithAuthorization, valid signature, payer has no balance',
    'ERC20: transfer amount exceeds balance',
    await sim('receiveWithAuthorization', [empty.address, other, 1n, now - 60n, now + 600n, n1, good], other),
  );
  record(
    'A',
    'receiveWithAuthorization, value changed (invalid signature)',
    'FiatTokenV2: invalid signature',
    await sim('receiveWithAuthorization', [empty.address, other, 2n, now - 60n, now + 600n, n1, good], other),
  );
  const n2 = rnd('e');
  const expired = await sign('ReceiveWithAuthorization', other, now - 600n, now - 60n, n2);
  record(
    'A',
    'receiveWithAuthorization, expired',
    'FiatTokenV2: authorization is expired',
    await sim('receiveWithAuthorization', [empty.address, other, 1n, now - 600n, now - 60n, n2, expired], other),
  );
  const n3 = rnd('f');
  const future = await sign('ReceiveWithAuthorization', other, now + 3600n, now + 7200n, n3);
  record(
    'A',
    'receiveWithAuthorization, not yet valid',
    'FiatTokenV2: authorization is not yet valid',
    await sim('receiveWithAuthorization', [empty.address, other, 1n, now + 3600n, now + 7200n, n3, future], other),
  );
  const n4 = rnd('t');
  const tsig = await sign('TransferWithAuthorization', other, now - 60n, now + 600n, n4);
  record(
    'A',
    'transferWithAuthorization signed as Receive (typehash bound)',
    'FiatTokenV2: invalid signature',
    await sim('transferWithAuthorization', [empty.address, other, 1n, now - 60n, now + 600n, n1, good], other),
  );
  record(
    'A',
    'transferWithAuthorization, valid signature, no balance',
    'ERC20: transfer amount exceeds balance',
    await sim('transferWithAuthorization', [empty.address, other, 1n, now - 60n, now + 600n, n4, tsig], other),
  );
  const psig = await empty.signTypedData({
    domain: { name: 'tUSD8', version: '2', chainId: cfg.chainId, verifyingContract: token },
    types: {
      Permit: [
        { name: 'owner', type: 'address' },
        { name: 'spender', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'Permit',
    message: { owner: empty.address, spender: other, value: 5n, nonce: 0n, deadline: now + 600n },
  });
  record(
    'A',
    'permit, valid signature (eth_call)',
    'no revert',
    await sim('permit', [empty.address, other, 5n, now + 600n, psig], other),
  );
  record(
    'A',
    'permit, value changed',
    'EIP2612: invalid signature',
    await sim('permit', [empty.address, other, 6n, now + 600n, psig], other),
  );
  record(
    'A',
    'permit, deadline passed',
    'FiatTokenV2: permit is expired',
    await sim('permit', [empty.address, other, 5n, now - 1n, psig], other),
  );
}

async function partB(port: number, artifacts: string): Promise<void> {
  const base = getNetwork('aevum-testnet', { env: {}, deployment: null });
  const token = paymentToken(base).address;
  const chain = { ...toViemChain(base), rpcUrls: { default: { http: [`http://127.0.0.1:${port}`] } } };
  const transport = http(`http://127.0.0.1:${port}`);
  const pub = createPublicClient({ chain, transport });
  const test = createTestClient({ chain, transport, mode: 'anvil' });
  const read = <T>(functionName: string, args: unknown[] = []) =>
    pub.readContract({ address: token, abi: TOKEN_ABI, functionName, args } as never) as Promise<T>;

  const payer = privateKeyToAccount(generatePrivateKey()); // in memory only, fork only
  const deployer = privateKeyToAccount(generatePrivateKey());
  for (const a of [payer.address, deployer.address]) await test.setBalance({ address: a, value: 10n ** 18n });

  const asAdmin = async (who: Address, functionName: string, args: unknown[]) => {
    await test.impersonateAccount({ address: who });
    await test.setBalance({ address: who, value: 10n ** 18n });
    const w = createWalletClient({ chain, transport, account: who });
    const hash = await w.writeContract({ address: token, abi: TOKEN_ABI, functionName, args } as never);
    await pub.waitForTransactionReceipt({ hash });
    await test.stopImpersonatingAccount({ address: who });
  };
  // mint 1 tUSD8 to the fresh payer on the fork: masterMinter configures itself as a minter
  const mm = await read<Address>('masterMinter');
  await asAdmin(mm, 'configureMinter', [mm, 10_000_000n]);
  await asAdmin(mm, 'mint', [payer.address, 1_000_000n]);
  record(
    'B',
    'fork: mint 1 tUSD8 to a fresh key (impersonated masterMinter)',
    '1000000',
    String(await read<bigint>('balanceOf', [payer.address])),
  );

  const art = JSON.parse(readFileSync(join(artifacts, 'Eip3009TestReceiver.sol/Eip3009TestReceiver.json'), 'utf8')) as {
    bytecode: { object: Hex };
  };
  const dw = createWalletClient({ chain, transport, account: deployer });
  const dHash = await dw.deployContract({ abi: RECEIVER_ABI, bytecode: art.bytecode.object });
  const receiver = (await pub.waitForTransactionReceipt({ hash: dHash })).contractAddress!;

  const now = (await pub.getBlock()).timestamp;
  const signReceive = (value: bigint, nonce: Hex, va = now - 60n, vb = now + 600n) =>
    payer.signTypedData({
      domain: { name: 'tUSD8', version: '2', chainId: base.chainId, verifyingContract: token },
      types: EIP3009_TYPES('ReceiveWithAuthorization'),
      primaryType: 'ReceiveWithAuthorization',
      message: { from: payer.address, to: receiver, value, validAfter: va, validBefore: vb, nonce },
    });
  const pull = async (value: bigint, nonce: Hex, sig: Hex) => {
    const hash = await dw.writeContract({
      address: receiver,
      abi: RECEIVER_ABI,
      functionName: 'pull',
      args: [token, payer.address, value, now - 60n, now + 600n, nonce, sig],
    });
    return pub.waitForTransactionReceipt({ hash });
  };
  const simPull = (value: bigint, nonce: Hex, sig: Hex) =>
    revertOf(() =>
      pub.simulateContract({
        address: receiver,
        abi: RECEIVER_ABI,
        functionName: 'pull',
        args: [token, payer.address, value, now - 60n, now + 600n, nonce, sig],
        account: deployer.address,
      }),
    );

  const n1 = rnd('b1');
  const s1 = await signReceive(50_000n, n1);
  const rc = await pull(50_000n, n1, s1);
  record('B', 'receiveWithAuthorization into a contract receiver (0.05)', 'success', rc.status);
  record('B', 'receiver balance after', '50000', String(await read<bigint>('balanceOf', [receiver])));
  record(
    'B',
    'authorizationState(payer, nonce) after use',
    'true',
    String(await read<boolean>('authorizationState', [payer.address, n1])),
  );
  record(
    'B',
    'replay of the same authorization',
    'FiatTokenV2: authorization is used or canceled',
    await simPull(50_000n, n1, s1),
  );

  // cancelAuthorization
  const n2 = rnd('b2');
  const cSig = await payer.signTypedData({
    domain: { name: 'tUSD8', version: '2', chainId: base.chainId, verifyingContract: token },
    types: {
      CancelAuthorization: [
        { name: 'authorizer', type: 'address' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'CancelAuthorization',
    message: { authorizer: payer.address, nonce: n2 },
  });
  const cHash = await dw.writeContract({
    address: token,
    abi: TOKEN_ABI,
    functionName: 'cancelAuthorization',
    args: [payer.address, n2, cSig],
  } as never);
  record(
    'B',
    'cancelAuthorization (submitted by a third party)',
    'success',
    (await pub.waitForTransactionReceipt({ hash: cHash })).status,
  );
  record(
    'B',
    'receive after cancel',
    'FiatTokenV2: authorization is used or canceled',
    await simPull(1n, n2, await signReceive(1n, n2)),
  );

  // blacklist (payer, then receiver)
  const bl = await read<Address>('blacklister');
  const n3 = rnd('b3');
  const s3 = await signReceive(1n, n3);
  await asAdmin(bl, 'blacklist', [payer.address]);
  record('B', 'receive from a blacklisted payer', 'Blacklistable: account is blacklisted', await simPull(1n, n3, s3));
  await asAdmin(bl, 'unBlacklist', [payer.address]);
  await asAdmin(bl, 'blacklist', [receiver]);
  record(
    'B',
    'receive into a blacklisted receiver',
    'Blacklistable: account is blacklisted',
    await simPull(1n, n3, s3),
  );
  await asAdmin(bl, 'unBlacklist', [receiver]);

  // pause
  const pz = await read<Address>('pauser');
  await asAdmin(pz, 'pause', []);
  record('B', 'receive while the token is paused', 'Pausable: paused', await simPull(1n, n3, s3));
  record(
    'B',
    'transfer while paused',
    'Pausable: paused',
    await revertOf(() =>
      pub.simulateContract({
        address: token,
        abi: TOKEN_ABI,
        functionName: 'transfer',
        args: [deployer.address, 1n],
        account: payer.address,
      } as never),
    ),
  );
  await asAdmin(pz, 'unpause', []);

  // balance, zero transfer, approve/transferFrom, permit (real state changes, fork only)
  record(
    'B',
    'receive more than the balance',
    'ERC20: transfer amount exceeds balance',
    await simPull(2_000_000n, n3, await signReceive(2_000_000n, n3)),
  );
  const pw = createWalletClient({ chain, transport, account: payer });
  const zHash = await pw.writeContract({
    address: token,
    abi: TOKEN_ABI,
    functionName: 'transfer',
    args: [deployer.address, 0n],
  } as never);
  record('B', 'transfer of 0 value', 'success', (await pub.waitForTransactionReceipt({ hash: zHash })).status);
  const aHash = await pw.writeContract({
    address: token,
    abi: TOKEN_ABI,
    functionName: 'approve',
    args: [deployer.address, 7n],
  } as never);
  await pub.waitForTransactionReceipt({ hash: aHash });
  const tHash = await dw.writeContract({
    address: token,
    abi: TOKEN_ABI,
    functionName: 'transferFrom',
    args: [payer.address, deployer.address, 7n],
  } as never);
  record('B', 'approve + transferFrom', 'success', (await pub.waitForTransactionReceipt({ hash: tHash })).status);
  const nonce = await read<bigint>('nonces', [payer.address]);
  const pSig = await payer.signTypedData({
    domain: { name: 'tUSD8', version: '2', chainId: base.chainId, verifyingContract: token },
    types: {
      Permit: [
        { name: 'owner', type: 'address' },
        { name: 'spender', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'Permit',
    message: { owner: payer.address, spender: deployer.address, value: 123n, nonce, deadline: now + 600n },
  });
  const pHash = await dw.writeContract({
    address: token,
    abi: TOKEN_ABI,
    functionName: 'permit',
    args: [payer.address, deployer.address, 123n, now + 600n, pSig],
  } as never);
  record(
    'B',
    'permit (bytes signature) submitted by the spender',
    'success',
    (await pub.waitForTransactionReceipt({ hash: pHash })).status,
  );
  record(
    'B',
    'allowance after permit',
    '123',
    String(await read<bigint>('allowance', [payer.address, deployer.address])),
  );
  record('B', 'nonces(payer) incremented', String(nonce + 1n), String(await read<bigint>('nonces', [payer.address])));
}

function startFork(rpc: string, port: number): Promise<ChildProcess> {
  return new Promise((ok, fail) => {
    const p = spawn('anvil', ['--fork-url', rpc, '--port', String(port), '--hardfork', 'shanghai', '--silent'], {
      stdio: 'ignore',
    });
    p.on('error', fail);
    const started = Date.now();
    const probe = async () => {
      try {
        await createPublicClient({ transport: http(`http://127.0.0.1:${port}`) }).getChainId();
        ok(p);
      } catch {
        if (Date.now() - started > 30_000) fail(new Error('anvil fork did not start'));
        else setTimeout(probe, 500);
      }
    };
    void probe();
  });
}

function report(forked: boolean, block: bigint, date: string): string {
  const table = (rs: Row[]) =>
    [
      '| Check | Expected | Actual | Match |',
      '|---|---|---|---|',
      ...rs.map((r) => `| ${r.check} | \`${r.expected}\` | \`${r.actual}\` | ${r.ok ? 'yes' : '**NO**'} |`),
    ].join('\n');
  return [
    `### Run ${date} (Aevum block ${block})`,
    '',
    '**Part A: read-only against https://rpc-test.qday.info (eth_call only, no transaction)**',
    '',
    table(rows.A),
    '',
    forked
      ? '**Part B: local anvil fork of Aevum (real tUSD8 bytecode; admins impersonated on the fork only)**'
      : '_Part B not run (no `--fork`)._',
    '',
    forked ? table(rows.B) : '',
    '',
  ].join('\n');
}

async function main(): Promise<number> {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const args = process.argv;
  const fork = args.includes('--fork');
  const port = args.includes('--fork-port') ? parseInt(args[args.indexOf('--fork-port') + 1]!, 10) : 8599;
  const out = args.includes('--out') ? resolve(args[args.indexOf('--out') + 1]!) : null;
  const cfg = getNetwork('aevum-testnet', { env: {}, deployment: null });
  const client = createPublicClient({ chain: toViemChain(cfg), transport: http(cfg.rpcUrl) });
  const block = await client.getBlock();
  await partA(client, paymentToken(cfg).address, block.timestamp);
  if (fork) {
    const anvil = await startFork(cfg.rpcUrl, port);
    try {
      await partB(port, join(root, 'contracts/out'));
    } finally {
      anvil.kill();
    }
  }
  const md = report(fork, block.number, new Date().toISOString());
  if (out) writeFileSync(out, md);
  const bad = [...rows.A, ...rows.B].filter((r) => !r.ok).length;
  console.log(`verify-token: ${rows.A.length + rows.B.length} checks, ${bad} differ from expectation`);
  return bad === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (c) => (process.exitCode = c),
    (e: unknown) => {
      console.error(e);
      process.exitCode = 1;
    },
  );
}
