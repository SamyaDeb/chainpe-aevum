/**
 * In-memory EIP-1193 wallet + chain for VITE_MOCK=1: one account, fake signatures (65 zero-padded bytes, never valid on any chain),
 * blocks every 400 ms so useTx shows real "confirming (k/3)" progress. Mined PaymentPolicy txs update the mock state.
 * withdraw() above the vault balance reverts with PaymentPolicy's InsufficientBalance() so the error path can be exercised.
 */
import type { Wallet } from '@rainbow-me/rainbowkit';
import { decodeFunctionData, encodeErrorResult, keccak256, toBytes, toHex, type EIP1193Provider, type Hex } from 'viem';
import { createConnector } from 'wagmi';
import { injected } from 'wagmi/connectors';
import { paymentPolicyAbi } from '@chainpe-aevum/shared/browser';
import { CONTRACTS } from './fixtures.ts';
import { OWNER } from './ids.ts';
import { applyTx, currentBlock, state } from './state.ts';

const FAKE_SIG = `0x${'11'.repeat(32)}${'22'.repeat(32)}1b` as Hex;
const blockHash = (n: number) => keccak256(toBytes(`chainpe.mock.block.${n}`));

class RpcError extends Error {
  code: number;
  data?: Hex;
  constructor(code: number, message: string, data?: Hex) {
    super(message);
    this.code = code;
    if (data) this.data = data;
  }
}

function revertFor(to: string | undefined, data: Hex | undefined): Hex | null {
  if (!to || !data || to.toLowerCase() !== CONTRACTS.paymentPolicy.toLowerCase()) return null;
  try {
    const { functionName, args } = decodeFunctionData({ abi: paymentPolicyAbi, data });
    if (functionName === 'withdraw' && (args?.[0] as bigint) > state.balance)
      return encodeErrorResult({ abi: paymentPolicyAbi, errorName: 'InsufficientBalance' });
    if (functionName === 'createSession' && state.frozen)
      return encodeErrorResult({ abi: paymentPolicyAbi, errorName: 'OwnerFrozen' });
  } catch {
    return null;
  }
  return null;
}

export function mockProvider(initialChainId: number): EIP1193Provider {
  let chainId = initialChainId;
  let nonce = 0;
  const listeners = new Map<string, Set<(...a: unknown[]) => void>>();
  const emit = (ev: string, ...a: unknown[]) => listeners.get(ev)?.forEach((f) => f(...a));
  state.setWalletChain = (id: number) => {
    chainId = id;
    emit('chainChanged', toHex(id));
  };
  const block = (n: number) => ({
    number: toHex(n),
    hash: blockHash(n),
    parentHash: blockHash(n - 1),
    timestamp: toHex(Math.floor(Date.now() / 1000)),
    baseFeePerGas: '0x7',
    gasLimit: toHex(30_000_000),
    gasUsed: '0x0',
    miner: CONTRACTS.paymentPolicy,
    difficulty: '0x0',
    totalDifficulty: '0x0',
    extraData: '0x',
    logsBloom: `0x${'00'.repeat(256)}`,
    nonce: '0x0000000000000000',
    sha3Uncles: blockHash(0),
    size: '0x0',
    stateRoot: blockHash(1),
    receiptsRoot: blockHash(2),
    transactionsRoot: blockHash(3),
    transactions: [],
    uncles: [],
  });
  const request = async ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
    const p = (params ?? []) as unknown[];
    switch (method) {
      case 'eth_chainId':
        return toHex(chainId);
      case 'net_version':
        return String(chainId);
      case 'eth_accounts':
      case 'eth_requestAccounts':
        return [OWNER];
      case 'wallet_requestPermissions':
      case 'wallet_getPermissions':
        return [{ parentCapability: 'eth_accounts' }];
      case 'wallet_revokePermissions':
        return null;
      case 'wallet_switchEthereumChain': {
        const id = parseInt(String((p[0] as { chainId: string }).chainId), 16);
        chainId = id;
        emit('chainChanged', toHex(id));
        return null;
      }
      case 'wallet_addEthereumChain':
        return null;
      case 'personal_sign':
        state.record.signedMessages.push(String(p[0]));
        return FAKE_SIG;
      case 'eth_signTypedData_v4':
        state.record.signedTypedData.push({ address: String(p[0]), typedData: JSON.parse(String(p[1])) });
        return FAKE_SIG;
      case 'eth_blockNumber':
        return toHex(currentBlock());
      case 'eth_getBlockByNumber': {
        const tag = String(p[0]);
        return block(tag.startsWith('0x') ? parseInt(tag, 16) : currentBlock());
      }
      case 'eth_gasPrice':
        return toHex(1_000_000_000);
      case 'eth_maxPriorityFeePerGas':
        return toHex(1_000_000_000);
      case 'eth_getTransactionCount':
        return toHex(nonce);
      case 'eth_getBalance':
        return toHex(5n * 10n ** 18n);
      case 'eth_call':
        return '0x';
      case 'eth_estimateGas': {
        const tx = p[0] as { to?: string; data?: Hex };
        const rev = revertFor(tx.to, tx.data);
        if (rev) throw new RpcError(3, 'execution reverted', rev);
        return toHex(120_000);
      }
      case 'eth_sendTransaction': {
        const tx = p[0] as { to: string; data: Hex };
        const rev = revertFor(tx.to, tx.data);
        if (rev) throw new RpcError(3, 'execution reverted', rev);
        const hash = keccak256(toBytes(`chainpe.mock.tx.${nonce++}.${tx.data}`));
        state.record.sentTxs.push({ hash, to: tx.to, data: tx.data, block: currentBlock() + 1 });
        applyTx(tx.to, tx.data);
        return hash;
      }
      case 'eth_getTransactionByHash': {
        const t = state.record.sentTxs.find((x) => x.hash === p[0]);
        if (!t) return null;
        return {
          hash: t.hash,
          from: OWNER,
          to: t.to,
          input: t.data,
          blockNumber: currentBlock() >= t.block ? toHex(t.block) : null,
          blockHash: currentBlock() >= t.block ? blockHash(t.block) : null,
          nonce: '0x0',
          value: '0x0',
          gas: toHex(120_000),
          gasPrice: toHex(1e9),
          type: '0x0',
          transactionIndex: '0x0',
          chainId: toHex(chainId),
          v: '0x1b',
          r: '0x1',
          s: '0x1',
        };
      }
      case 'eth_getTransactionReceipt': {
        const t = state.record.sentTxs.find((x) => x.hash === p[0]);
        if (!t || currentBlock() < t.block) return null;
        return {
          transactionHash: t.hash,
          transactionIndex: '0x0',
          blockHash: blockHash(t.block),
          blockNumber: toHex(t.block),
          from: OWNER,
          to: t.to,
          cumulativeGasUsed: toHex(90_000),
          gasUsed: toHex(90_000),
          effectiveGasPrice: toHex(1_000_000_000),
          contractAddress: null,
          logs: [],
          logsBloom: `0x${'00'.repeat(256)}`,
          status: '0x1',
          type: '0x2',
        };
      }
      default:
        throw new RpcError(4200, `mock wallet does not support ${method}`);
    }
  };
  return {
    request,
    on: (ev: string, f: (...a: unknown[]) => void) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(f);
    },
    removeListener: (ev: string, f: (...a: unknown[]) => void) => listeners.get(ev)?.delete(f),
  } as unknown as EIP1193Provider;
}

const MOCK_ICON =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28"><rect width="28" height="28" rx="6" fill="#181C22"/><path d="M8 18V10l6 5 6-5v8" fill="none" stroke="#7C9CFF" stroke-width="2"/></svg>',
  );

/** RainbowKit wallet entry for the in-memory provider (mock mode only). */
export const mockRainbowWallet = (provider: EIP1193Provider) => (): Wallet => ({
  id: 'mock',
  name: 'Mock wallet (fixtures)',
  iconUrl: MOCK_ICON,
  iconBackground: '#181C22',
  installed: true,
  createConnector: (details) =>
    createConnector((config) => ({
      ...injected({ target: () => ({ id: 'mock', name: 'Mock wallet (fixtures)', provider }) })(config),
      ...details,
    })),
});
