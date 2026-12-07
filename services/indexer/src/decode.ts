/**
 * Streams and log decoding. ABIs come only from packages/shared/abi.
 * Streams are built from the deployment: contracts that are not deployed are skipped.
 */
import { decodeEventLog, type Abi, type Log } from 'viem';
import {
  agentPaymentEscrowAbi,
  chainPePaymentAbi,
  identityRegistryAbi,
  paymentPolicyAbi,
  reputationRegistryAbi,
  serviceRegistryAbi,
  trustScoreRegistryAbi,
  validationRegistryAbi,
  type ContractName,
  type NetworkConfig,
} from '@chainpe-aevum/shared';

export type StreamName = 'erc8004' | 'chainpe';

export interface StreamContract {
  name: ContractName;
  address: `0x${string}`; // lower-case
  abi: Abi;
}

export interface Stream {
  name: StreamName;
  contracts: StreamContract[];
}

/** Contracts per stream. */
const STREAM_CONTRACTS: Record<StreamName, Array<[ContractName, Abi | undefined]>> = {
  erc8004: [
    ['identityRegistry', identityRegistryAbi],
    ['reputationRegistry', reputationRegistryAbi],
    ['validationRegistry', validationRegistryAbi],
  ],
  chainpe: [
    ['serviceRegistry', serviceRegistryAbi],
    ['chainPePayment', chainPePaymentAbi],
    ['agentPaymentEscrow', agentPaymentEscrowAbi],
    ['paymentPolicy', paymentPolicyAbi], // M5: sessions, owner balances, allowlists, PolicySpend, RefundCredited
    ['trustScoreRegistry', trustScoreRegistryAbi], // M4: ScoreCommitted / ModelRegistered projections
  ],
};

export interface BuildStreamsResult {
  streams: Stream[];
  skipped: Array<{ name: ContractName; reason: string }>;
}

export function buildStreams(cfg: NetworkConfig): BuildStreamsResult {
  const streams: Stream[] = [];
  const skipped: BuildStreamsResult['skipped'] = [];
  for (const name of Object.keys(STREAM_CONTRACTS) as StreamName[]) {
    const contracts: StreamContract[] = [];
    for (const [cname, abi] of STREAM_CONTRACTS[name]) {
      const address = cfg.contracts[cname];
      if (!address) {
        skipped.push({ name: cname, reason: 'not deployed' });
        continue;
      }
      if (!abi) {
        skipped.push({ name: cname, reason: 'projections not implemented yet (later milestone)' });
        continue;
      }
      contracts.push({ name: cname, address: address.toLowerCase() as `0x${string}`, abi });
    }
    if (contracts.length > 0) streams.push({ name, contracts });
  }
  return { streams, skipped };
}

/**
 * JSON-safe value: bigint → decimal string, addresses/hex lower-case, nested structs/arrays recursively. NUL becomes U+FFFD: Postgres
 * refuses it in text and jsonb, so one stranger's agentURI on the shared registry would otherwise stop the stream.
 */
export function jsonSafe(v: unknown): unknown {
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'string') return /^0x[0-9a-fA-F]*$/.test(v) ? v.toLowerCase() : v.replaceAll('\0', '\uFFFD');
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonSafe(x)]));
  return v;
}

export interface DecodedEvent {
  blockNumber: number;
  blockHash: string;
  txHash: string;
  logIndex: number;
  address: string;
  contract: ContractName;
  eventName: string;
  args: Record<string, unknown>;
  entityKeys: string[];
}

/** Entity keys an event touches (projection rebuild unit). */
export function entityKeys(contract: ContractName, eventName: string, a: Record<string, unknown>): string[] {
  const s = (k: string) => String(a[k]);
  switch (contract) {
    case 'identityRegistry':
      if ((eventName === 'Transfer' || eventName === 'Approval') && 'tokenId' in a) return [`agent:${s('tokenId')}`];
      if ('agentId' in a) return [`agent:${s('agentId')}`];
      return [];
    case 'reputationRegistry':
      return 'agentId' in a && 'clientAddress' in a && 'feedbackIndex' in a
        ? [`feedback:${s('agentId')}:${s('clientAddress')}:${s('feedbackIndex')}`]
        : [];
    case 'validationRegistry':
      return 'requestHash' in a ? [`validation:${s('requestHash')}`] : [];
    case 'serviceRegistry':
      return 'serviceId' in a ? [`service:${s('serviceId')}`] : [];
    case 'chainPePayment':
    case 'agentPaymentEscrow': {
      const keys: string[] = [];
      if ('paymentId' in a) keys.push(`payment:${s('paymentId')}`);
      if ('requestId' in a) keys.push(`request:${s('requestId')}`);
      return keys;
    }
    case 'paymentPolicy':
      return policyEntityKeys(eventName, a);
    case 'trustScoreRegistry':
      if (eventName === 'ScoreCommitted') return [`trust:${s('agentId')}`];
      if (eventName === 'ModelRegistered') return [`model:${s('modelVersion')}`];
      return []; // AccessControl role events: stored, no projection
    default:
      return [];
  }
}

/**
 * PaymentPolicy entities: `session:<sessionKey>` (spending_policies + policy_allowlists), `policy-owner:<owner>` (policy_balances +
 * frozen), and `payment:<paymentId>` for the events that add vault facts to a payment (session key, credited refunds, relayed actions).
 */
function policyEntityKeys(eventName: string, a: Record<string, unknown>): string[] {
  const s = (k: string) => String(a[k]).toLowerCase();
  switch (eventName) {
    case 'Deposited':
    case 'Withdrawn':
    case 'Frozen':
      return [`policy-owner:${s('owner')}`];
    case 'SessionCreated':
    case 'SessionUpdated':
    case 'SessionRevoked':
    case 'RecipientsSet':
    case 'CategoriesSet':
      return [`session:${s('sessionKey')}`];
    case 'PolicySpend':
      return [`payment:${s('paymentId')}`, `session:${s('sessionKey')}`, `policy-owner:${s('owner')}`];
    case 'RefundCredited':
      return [`payment:${s('paymentId')}`, `policy-owner:${s('owner')}`];
    case 'ConsumerActionRelayed':
      return [`payment:${s('paymentId')}`];
    default:
      return []; // Paused/Unpaused, AccessControl role events: stored, no projection
  }
}

/** Decodes the logs of one stream; logs of unknown events (proxy admin events etc.) are dropped. */
export function decodeLogs(stream: Stream, logs: Log[]): DecodedEvent[] {
  const byAddress = new Map(stream.contracts.map((c) => [c.address, c]));
  const out: DecodedEvent[] = [];
  for (const log of logs) {
    const c = byAddress.get(log.address.toLowerCase() as `0x${string}`);
    if (!c || log.blockNumber === null || log.logIndex === null || !log.transactionHash || !log.blockHash) continue;
    let decoded: { eventName: string; args: unknown };
    try {
      decoded = decodeEventLog({ abi: c.abi, data: log.data, topics: log.topics, strict: true }) as typeof decoded;
    } catch {
      continue;
    }
    const args = jsonSafe(decoded.args ?? {}) as Record<string, unknown>;
    out.push({
      blockNumber: parseInt(log.blockNumber.toString(), 10),
      blockHash: log.blockHash.toLowerCase(),
      txHash: log.transactionHash.toLowerCase(),
      logIndex: log.logIndex,
      address: c.address,
      contract: c.name,
      eventName: decoded.eventName,
      args,
      entityKeys: entityKeys(c.name, decoded.eventName, args),
    });
  }
  out.sort((x, y) => x.blockNumber - y.blockNumber || x.logIndex - y.logIndex);
  return out;
}
