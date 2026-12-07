/** Mutable mock-mode state shared by the router (API) and the wallet (chain). Exposed as window.__chainpeMock for Playwright. */
import { decodeFunctionData, type Address, type Hex } from 'viem';
import { paymentPolicyAbi, sessionConfigToJson, type SessionConfig } from '@chainpe-aevum/shared/browser';
import type { Approval, Session } from '../generated.ts';
import { CONTRACTS, START_BLOCK, T0, seedApprovals, seedSessions } from './fixtures.ts';
import { applyRegistryTx } from './identity.ts';
import { OWNER } from './ids.ts';

export const MS_PER_BLOCK = 400;
export const currentBlock = () => START_BLOCK + Math.floor((Date.now() - T0) / MS_PER_BLOCK);

export interface MockRecord {
  signedMessages: string[];
  signedTypedData: Array<{ address: string; typedData: unknown }>;
  sentTxs: Array<{ hash: Hex; to: string; data: string; block: number }>;
}

const SIGNED_IN = 'chainpe.mock.signedIn';
const readSignedIn = () => {
  try {
    return sessionStorage.getItem(SIGNED_IN) === '1';
  } catch {
    return false;
  }
};
/** Mock sign-in survives a reload of the tab (like the real cookie); everything else resets. */
export function setSignedIn(v: boolean): void {
  state.signedIn = v;
  try {
    sessionStorage.setItem(SIGNED_IN, v ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
}

export const state = {
  signedIn: readSignedIn(),
  sessions: seedSessions(),
  approvals: seedApprovals() as Approval[],
  balance: 7_250_000n,
  frozen: false,
  record: { signedMessages: [], signedTypedData: [], sentTxs: [] } as MockRecord,
  /** set by the mock wallet: simulates the user switching the wallet to another chain (chain-gate tests) */
  setWalletChain: (_chainId: number): void => undefined,
};

if (typeof window !== 'undefined') (window as unknown as { __chainpeMock: typeof state }).__chainpeMock = state;

const syncBalance = () => state.sessions.forEach((s) => (s.ownerBalanceAtomic = state.balance.toString()));

/** Apply a mined PaymentPolicy tx to the mock state (what the indexer would project). */
export function applyTx(to: string, data: Hex): void {
  if (to.toLowerCase() !== CONTRACTS.paymentPolicy.toLowerCase()) return applyRegistryTx(to, data);
  const { functionName, args } = decodeFunctionData({ abi: paymentPolicyAbi, data });
  const a = (args ?? []) as readonly unknown[];
  switch (functionName) {
    case 'deposit':
      state.balance += a[0] as bigint;
      break;
    case 'withdraw':
      state.balance -= a[0] as bigint;
      break;
    case 'freeze':
      state.frozen = true;
      state.sessions.forEach((s) => (s.frozen = true));
      break;
    case 'unfreeze':
      state.frozen = false;
      state.sessions.forEach((s) => (s.frozen = false));
      break;
    case 'revokeSession': {
      const s = state.sessions.find((x) => x.sessionKey.toLowerCase() === String(a[0]).toLowerCase());
      if (s) s.active = false;
      break;
    }
    case 'createSession': {
      const cfg = a[1] as SessionConfig;
      state.sessions.unshift({
        sessionKey: a[0] as Address,
        owner: OWNER,
        agentId: cfg.agentId.toString(),
        config: sessionConfigToJson(cfg),
        spentTotalAtomic: '0',
        remaining: { dailyAtomic: cfg.dailyCap.toString(), totalAtomic: cfg.totalCap.toString() },
        ownerBalanceAtomic: state.balance.toString(),
        active: true,
        frozen: state.frozen,
        expired: false,
        label: null,
        recipients: [],
        categories: [],
        createdBlock: currentBlock(),
        updatedBlock: currentBlock(),
        finality: 'confirmed',
      } satisfies Session);
      break;
    }
    case 'setRecipients': {
      const s = state.sessions.find((x) => x.sessionKey.toLowerCase() === String(a[0]).toLowerCase());
      if (s) s.recipients = [...(s.recipients ?? []), ...(a[1] as bigint[]).map(String)];
      break;
    }
    default:
      break;
  }
  syncBalance();
}
