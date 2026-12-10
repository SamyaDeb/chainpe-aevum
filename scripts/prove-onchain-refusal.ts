/**
 * Proof that the PaymentPolicy CONTRACT (not only the off-chain previewPay pre-check) refuses an over-cap payment: a session key that
 * holds a little tQDAY signs Spend for the labelled attacker's 5 tUSD8 service and sends `pay()` itself with a fixed gas limit
 * (no estimation, so the tx is mined and reverts on-chain). Gas only; no tUSD8 can move (the tx reverts).
 *
 *   npx tsx scripts/prove-onchain-refusal.ts --session attack-proof --service <evil-premium serviceId> [--send]
 *
 * Session key: $CHAINPE_HOME/keys/<name>.json (default ~/.chainpe-aevum), passphrase file ~/.chainpe-aevum/attack-proof.pass.
 * The quote comes from the API with an API key minted for the mandate owner (chainpe-owner) by SIWE, in memory only.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { decryptKey, KeyStore } from '../packages/cli/src/index.ts';
import { ChainPe } from '../packages/sdk/src/index.ts';
import {
  getNetwork,
  paymentPolicyAbi,
  readDeploymentFile,
  toViemChain,
  type Hex32,
} from '../packages/shared/src/index.ts';

const root = resolve(fileURLToPath(import.meta.url), '../..');
const API = process.env.CHAINPE_API_URL ?? 'https://aevum.189-72-154-215.sslip.io/v1';
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const send = process.argv.includes('--send');

async function ownerApiKey(): Promise<string> {
  const pk = execFileSync(
    'cast',
    [
      'wallet',
      'private-key',
      '--account',
      'chainpe-owner',
      '--password-file',
      join(homedir(), '.foundry/chainpe-aevum.password'),
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  ).trim() as Hex;
  const owner = privateKeyToAccount(pk);
  const post = async (path: string, body: unknown, cookie?: string) => {
    const r = await fetch(`${API}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
    return { json: (await r.json()) as Record<string, string>, cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const n = await post('/auth/nonce', { address: owner.address });
  const v = await post('/auth/verify', {
    message: n.json.message,
    signature: await owner.signMessage({ message: n.json.message! }),
  });
  return (await post('/keys', { name: 'refusal-proof', scopes: ['read', 'intents:write'] }, v.cookie)).json.key!;
}

async function main() {
  const name = arg('session') ?? 'attack-proof';
  const serviceId = arg('service') as Hex32 | undefined;
  if (!serviceId) throw new Error('pass --service <serviceId>');
  const home = process.env.CHAINPE_HOME ?? join(homedir(), '.chainpe-aevum');
  const pass = readFileSync(join(home, 'attack-proof.pass'), 'utf8').trim();
  const sessionKey = privateKeyToAccount(decryptKey(new KeyStore(join(home, 'keys')).load(name), pass));
  const cfg = getNetwork('aevum-testnet', {
    deployment: readDeploymentFile(join(root, 'contracts/deployments/aevum-testnet.json')),
  });
  // the RPC check comes first: a rehearsal with a misnamed override variable once sent real transactions
  const chainId = await createPublicClient({ transport: http(cfg.rpcUrl) }).getChainId();
  console.log(`RPC ${cfg.rpcUrl} (AEVUM_RPC_URL ${process.env.AEVUM_RPC_URL ? 'set' : 'unset'}), chain id ${chainId}`);
  if (cfg.rpcUrl !== 'https://rpc-test.qday.info' || chainId !== 44005)
    throw new Error('refusing: expected https://rpc-test.qday.info, chain 44005');
  console.log(`session key ${sessionKey.address}, PaymentPolicy ${cfg.contracts.paymentPolicy}`);
  const cp = await new ChainPe({ network: cfg, apiUrl: API, apiKey: await ownerApiKey() }).init();

  const q = await cp.payments.quote(serviceId, { viaPolicy: { sessionKey } });
  const pre = await cp.policy.preview(q.intent, sessionKey.address);
  console.log(
    `quote ${q.intent.amount} atomic to agent #${q.intent.payeeAgentId}; previewPay: ${pre.ok ? 'ok' : pre.reason}`,
  );
  const deadline = q.spendDeadline ?? q.intent.validBefore;
  const sig = await cp.payments.signSpend(q.intent, sessionKey, deadline, q.target);
  if (!send) {
    console.log('DRY RUN: nothing sent. Re-run with --send to submit pay() and let the contract revert on-chain.');
    return;
  }
  const wallet = createWalletClient({ account: sessionKey, chain: toViemChain(cfg), transport: http(cfg.rpcUrl) });
  const hash = await wallet.writeContract({
    address: cp.policy.address(),
    abi: paymentPolicyAbi,
    functionName: 'pay',
    args: [q.intent, sessionKey.address, deadline, sig, '0x'],
    gas: 400_000n, // fixed: no eth_estimateGas, so the refused call is mined and reverts on-chain
  });
  const rc = await cp.publicClient.waitForTransactionReceipt({ hash, confirmations: 3 });
  let reason = 'unknown';
  try {
    await cp.publicClient.simulateContract({
      account: sessionKey.address,
      address: cp.policy.address(),
      abi: paymentPolicyAbi,
      functionName: 'pay',
      args: [q.intent, sessionKey.address, deadline, sig, '0x'],
      blockNumber: rc.blockNumber - 1n,
    });
  } catch (e) {
    const data = (e as { cause?: { data?: { errorName?: string } } }).cause?.data;
    reason = data?.errorName ?? String((e as Error).message).split('\n')[0]!;
  }
  console.log(
    JSON.stringify({
      tx: hash,
      status: rc.status,
      block: rc.blockNumber.toString(),
      gasUsed: rc.gasUsed.toString(),
      reason,
      explorer: cp.explorer(hash),
    }),
  );
}

await main();
