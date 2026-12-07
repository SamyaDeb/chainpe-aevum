/**
 * PaymentPolicy (vault) helpers for the API routes: typed data the session key / owner signs, live session reads.
 * The API never signs: it hands out typed data and checks signatures before queueing work for the relayer.
 */
import type { PublicClient } from 'viem';
import {
  consumerActionTypedData,
  ownerApprovalTypedData,
  paymentPolicyAbi,
  sessionConfigFromJson,
  spendTypedData,
  type Address,
  type ConsumerActionValue,
  type Hex32,
  type NetworkConfig,
  type SessionConfig,
} from '@chainpe-aevum/shared';
import { ApiError } from '../errors.ts';
import { typedDataJson } from './intents.ts';

export function requirePolicy(cfg: NetworkConfig): Address {
  const a = cfg.contracts.paymentPolicy;
  if (!a)
    throw new ApiError('POLICY_REJECTED', 'PaymentPolicy is not deployed on this network', { reason: 'NOT_DEPLOYED' });
  return a;
}

export const isVault = (cfg: NetworkConfig, addr: string | null | undefined) =>
  !!addr && !!cfg.contracts.paymentPolicy && addr.toLowerCase() === cfg.contracts.paymentPolicy.toLowerCase();

const vault = (cfg: NetworkConfig) => ({ chainId: cfg.chainId, paymentPolicy: requirePolicy(cfg) });

export const spendTypedJson = (
  cfg: NetworkConfig,
  m: { sessionKey: Address; intentHash: Hex32; target: Address; deadline: bigint },
) => typedDataJson(spendTypedData(vault(cfg), m));

export const ownerApprovalTypedJson = (
  cfg: NetworkConfig,
  m: { owner: Address; sessionKey: Address; intentHash: Hex32; deadline: bigint },
) => typedDataJson(ownerApprovalTypedData(vault(cfg), m));

export const consumerActionTypedJson = (
  cfg: NetworkConfig,
  m: { sessionKey: Address; paymentId: Hex32; action: ConsumerActionValue; dataHash: Hex32; deadline: bigint },
) => typedDataJson(consumerActionTypedData(vault(cfg), m));

export interface LiveSession {
  owner: Address;
  cfg: SessionConfig;
  spentTotal: bigint;
  active: boolean;
}

/** PaymentPolicy.getSession; null when the key has no session. */
export async function readSession(
  client: Pick<PublicClient, 'readContract'>,
  cfg: NetworkConfig,
  sessionKey: Address,
): Promise<LiveSession | null> {
  const s = (await client.readContract({
    address: requirePolicy(cfg),
    abi: paymentPolicyAbi,
    functionName: 'getSession',
    args: [sessionKey],
  })) as { owner: Address; cfg: Record<string, unknown>; spentTotal: bigint; active: boolean };
  if (/^0x0{40}$/i.test(s.owner)) return null;
  return { owner: s.owner, cfg: sessionConfigFromJson(s.cfg), spentTotal: s.spentTotal, active: s.active };
}

/** The spend record of a vault payment (PaymentPolicy.spends); null when the vault did not pay it. */
export async function readSpend(
  client: Pick<PublicClient, 'readContract'>,
  cfg: NetworkConfig,
  paymentId: Hex32,
): Promise<{ owner: Address; sessionKey: Address; target: Address; amount: bigint; refundCredited: bigint } | null> {
  const r = (await client.readContract({
    address: requirePolicy(cfg),
    abi: paymentPolicyAbi,
    functionName: 'spends',
    args: [paymentId],
  })) as readonly [Address, Address, Address, bigint, bigint];
  if (/^0x0{40}$/i.test(r[0])) return null;
  return { owner: r[0], sessionKey: r[1], target: r[2], amount: r[3], refundCredited: r[4] };
}
