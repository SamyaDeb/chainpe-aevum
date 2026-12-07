/**
 * SDK modules for PaymentPolicy, trust and reputation reads ("Policy", "Trust", "Reputation").
 * Every call says what it does: read (chain or API), sign (local, the key never leaves the process) or tx (sent from `cp.account`).
 * The vault is the authority for every limit: `preview` mirrors `previewPay`, and the SDK never signs a Spend that `previewPay` refuses.
 */
import { keccak256, toBytes, type Account, type Address, type Hex } from 'viem';
import {
  ChainPeError,
  MAX_ALLOWLIST_BATCH,
  OWNER_APPROVAL_REQUIRED_SELECTOR,
  RECEIVE_WITH_AUTHORIZATION_TYPES,
  categoryHash,
  fiatTokenAbi,
  paymentPolicyAbi,
  paymentToken,
  policyErrorName,
  policyReasonText,
  presetConfig,
  randomBytes32,
  reputationRegistryAbi,
  requireContract,
  sessionConfigFromJson,
  sessionConfigToJson,
  trustScoreRegistryAbi,
  validateSessionConfig,
  type Hex32,
  type PaymentIntent,
  type PolicyDecision,
  type PolicyPreset,
  type SessionConfig,
} from '@chainpe-aevum/shared';
import type { ChainPe } from './chainpe.ts';
import type { PolicyEvaluation, ReputationSummary, Session, TrustReport, TrustScore } from './generated/api.ts';

const json = (i: PaymentIntent) =>
  Object.fromEntries(Object.entries(i).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]));

export interface SessionInput {
  /** the session key's address (its LocalAccount stays with the agent) */
  sessionKey: Address;
  /** payer agent the session is bound to (default: cp.agentId) */
  agentId?: bigint;
  preset?: PolicyPreset;
  maxPerTx: bigint;
  dailyCap: bigint;
  totalCap: bigint;
  /** seconds from now (chain clock), default 7 days */
  expiresInS?: bigint;
  /** amount above which the owner co-signs (default: never) */
  approvalThreshold?: bigint;
  escrowOnly?: boolean;
  /** payee agent ids; non-empty → recipientAllowlistOnly */
  recipients?: bigint[];
  /** category slugs (or 0x hashes); non-empty → categoryAllowlistOnly */
  categories?: string[];
  /** field overrides applied last */
  config?: Partial<SessionConfig>;
}

export class Policy {
  constructor(private readonly cp: ChainPe) {}

  address(): Address {
    return requireContract(this.cp.cfg, 'paymentPolicy');
  }

  private read<T>(functionName: string, args: unknown[] = []): Promise<T> {
    return this.cp.publicClient.readContract({
      address: this.address(),
      abi: paymentPolicyAbi,
      functionName,
      args,
    }) as Promise<T>;
  }

  private async tx(functionName: string, args: unknown[]): Promise<Hex32> {
    return (await this.cp.send(this.address(), paymentPolicyAbi, functionName, args)).transactionHash as Hex32;
  }

  /** pure: presets (agentId default cp.agentId, expiry now + 7 days by the local clock). */
  readonly presets = {
    standard: (maxPerTx: bigint, dailyCap: bigint, totalCap: bigint, o: { agentId?: bigint; expiry?: bigint } = {}) =>
      this.preset('standard', maxPerTx, dailyCap, totalCap, o),
    strict: (maxPerTx: bigint, dailyCap: bigint, totalCap: bigint, o: { agentId?: bigint; expiry?: bigint } = {}) =>
      this.preset('strict', maxPerTx, dailyCap, totalCap, o),
    custom: (maxPerTx: bigint, dailyCap: bigint, totalCap: bigint, o: { agentId?: bigint; expiry?: bigint } = {}) =>
      this.preset('custom', maxPerTx, dailyCap, totalCap, o),
  };

  private preset(
    p: PolicyPreset,
    maxPerTx: bigint,
    dailyCap: bigint,
    totalCap: bigint,
    o: { agentId?: bigint; expiry?: bigint },
  ) {
    const agentId = o.agentId ?? this.cp.agentId;
    if (agentId === undefined)
      throw new ChainPeError('VALIDATION_ERROR', 'agentId is required (or construct ChainPe with agentId)');
    return presetConfig(p, {
      agentId,
      maxPerTx,
      dailyCap,
      totalCap,
      expiry: o.expiry ?? BigInt(Math.floor(Date.now() / 1000)) + 7n * 86_400n,
    });
  }

  /** read (chain): the session, or null. */
  async getSession(sessionKey: Address) {
    const s = await this.read<{ owner: Address; cfg: Record<string, unknown>; spentTotal: bigint; active: boolean }>(
      'getSession',
      [sessionKey],
    );
    if (/^0x0{40}$/i.test(s.owner)) return null;
    return { owner: s.owner, config: sessionConfigFromJson(s.cfg), spentTotal: s.spentTotal, active: s.active };
  }

  /** read (API): the indexed session with live remaining caps. */
  async session(sessionKey: Address): Promise<Session> {
    return this.cp.requireApi().typed.call('getSession', { params: { sessionKey } });
  }

  /** read (chain): what the session may still spend today and in total. */
  async remaining(sessionKey: Address): Promise<{ daily: bigint; total: bigint }> {
    const [daily, total] = await Promise.all([
      this.read<bigint>('dailyRemaining', [sessionKey]),
      this.read<bigint>('totalRemaining', [sessionKey]),
    ]);
    return { daily, total };
  }

  /** read (chain): the owner's vault balance (default: cp.account). */
  async balance(owner?: Address): Promise<bigint> {
    return this.read<bigint>('balanceOf', [owner ?? this.cp.requireAccount().address]);
  }

  /**
   * sign + tx (owner): deposit tUSD8 into the vault. Default `authorization`: the owner signs EIP-3009 ReceiveWithAuthorization to the
   * vault and sends depositWithAuthorization itself (one tx, no standing allowance). `approve`: approve + deposit.
   */
  async deposit(amount: bigint, o: { method?: 'authorization' | 'approve' } = {}): Promise<Hex32> {
    if (typeof amount !== 'bigint' || amount <= 0n)
      throw new ChainPeError('VALIDATION_ERROR', 'amount must be a positive bigint');
    const account = this.cp.requireAccount();
    const token = paymentToken(this.cp.cfg);
    if ((o.method ?? 'authorization') === 'approve') {
      await this.cp.send(token.address, fiatTokenAbi, 'approve', [this.address(), amount]);
      return this.tx('deposit', [amount]);
    }
    if (!account.signTypedData) throw new ChainPeError('VALIDATION_ERROR', 'account cannot sign typed data');
    const now = (await this.cp.publicClient.getBlock()).timestamp;
    const m = {
      from: account.address,
      to: this.address(),
      value: amount,
      validAfter: now - 60n,
      validBefore: now + 600n,
      nonce: randomBytes32(),
    };
    const sig = await account.signTypedData({
      domain: {
        name: token.eip712.name,
        version: token.eip712.version,
        chainId: this.cp.cfg.chainId,
        verifyingContract: token.address,
      },
      types: RECEIVE_WITH_AUTHORIZATION_TYPES,
      primaryType: 'ReceiveWithAuthorization',
      message: m,
    });
    return this.tx('depositWithAuthorization', [m.from, m.value, m.validAfter, m.validBefore, m.nonce, sig]);
  }

  /** tx (owner): withdraw from the vault (works while paused or frozen). */
  withdraw(amount: bigint): Promise<Hex32> {
    return this.tx('withdraw', [amount]);
  }

  /** pure + read: the session config a SessionInput describes, validated like the contract (chain clock). */
  async buildConfig(i: SessionInput): Promise<SessionConfig> {
    const agentId = i.agentId ?? this.cp.agentId;
    if (agentId === undefined) throw new ChainPeError('VALIDATION_ERROR', 'agentId is required');
    const now = (await this.cp.publicClient.getBlock()).timestamp;
    const cfg: SessionConfig = {
      ...presetConfig(i.preset ?? 'standard', {
        agentId,
        maxPerTx: i.maxPerTx,
        dailyCap: i.dailyCap,
        totalCap: i.totalCap,
        expiry: now + (i.expiresInS ?? 7n * 86_400n),
        ...(i.approvalThreshold !== undefined ? { approvalThreshold: i.approvalThreshold } : {}),
        escrowOnly: i.escrowOnly ?? false,
        recipientAllowlistOnly: (i.recipients?.length ?? 0) > 0,
        categoryAllowlistOnly: (i.categories?.length ?? 0) > 0,
      }),
      ...i.config,
    };
    const bad = validateSessionConfig(cfg, now);
    if (bad) throw new ChainPeError('InvalidSessionConfig', `invalid session config: ${bad}`, { field: bad });
    return cfg;
  }

  /** tx (owner): createSession, then the allowlists (batches of 50). */
  async createSession(i: SessionInput) {
    const config = await this.buildConfig(i);
    const txHash = await this.tx('createSession', [i.sessionKey, config]);
    const extra: Hex32[] = [];
    if (i.recipients?.length) extra.push(...(await this.setRecipients(i.sessionKey, i.recipients, true)));
    if (i.categories?.length) extra.push(...(await this.setCategories(i.sessionKey, i.categories, true)));
    return { txHash, txs: [txHash, ...extra], config, configJson: sessionConfigToJson(config) };
  }

  /** tx (owner): updateSession with the current config + `changes` (agentId cannot change). */
  async updateSession(sessionKey: Address, changes: Partial<SessionConfig>) {
    const s = await this.getSession(sessionKey);
    if (!s) throw new ChainPeError('SessionNotFound', `no session ${sessionKey}`);
    const config = { ...s.config, ...changes, agentId: s.config.agentId };
    const bad = validateSessionConfig(config, (await this.cp.publicClient.getBlock()).timestamp);
    if (bad) throw new ChainPeError('InvalidSessionConfig', `invalid session config: ${bad}`, { field: bad });
    return { txHash: await this.tx('updateSession', [sessionKey, config]), config };
  }

  async setRecipients(sessionKey: Address, agentIds: bigint[], allowed: boolean): Promise<Hex32[]> {
    const out: Hex32[] = [];
    for (let i = 0; i < agentIds.length; i += MAX_ALLOWLIST_BATCH)
      out.push(await this.tx('setRecipients', [sessionKey, agentIds.slice(i, i + MAX_ALLOWLIST_BATCH), allowed]));
    return out;
  }

  async setCategories(sessionKey: Address, categories: string[], allowed: boolean): Promise<Hex32[]> {
    const values = categories.map((c) => (/^0x[0-9a-fA-F]{64}$/.test(c) ? c : categoryHash(c)));
    const out: Hex32[] = [];
    for (let i = 0; i < values.length; i += MAX_ALLOWLIST_BATCH)
      out.push(await this.tx('setCategories', [sessionKey, values.slice(i, i + MAX_ALLOWLIST_BATCH), allowed]));
    return out;
  }

  /** tx (owner): instant, permanent revocation. */
  revoke(sessionKey: Address): Promise<Hex32> {
    return this.tx('revokeSession', [sessionKey]);
  }

  /** tx (owner): emergency stop of all the owner's sessions. */
  freeze(): Promise<Hex32> {
    return this.tx('freeze', []);
  }

  unfreeze(): Promise<Hex32> {
    return this.tx('unfreeze', []);
  }

  /** tx (anyone; the keeper normally does it): credit a vault payment's refund back to its owner. */
  claimRefund(paymentId: Hex32): Promise<Hex32> {
    return this.tx('claimRefund', [paymentId]);
  }

  /**
   * read: what the vault would do with `intent` paid by `sessionKey`. With the API: POST /policies/evaluate (previewPay + the checks in
   * the contract's order). Without: previewPay on chain only (no checks list).
   */
  async preview(intent: PaymentIntent, sessionKey: Address): Promise<PolicyDecision & { parity?: boolean }> {
    if (this.cp.writeApi) {
      const r: PolicyEvaluation = await this.cp.writeApi.typed.call('evaluatePolicy', {
        body: { sessionKey, intent: json(intent) as never },
      });
      return {
        ok: r.ok,
        tier: r.tier,
        needsOwnerApproval: r.needsOwnerApproval,
        ...(r.reason ? { reason: r.reason } : {}),
        ...(r.reasonText ? { reasonText: r.reasonText } : {}),
        checks: r.checks.map(({ name, ok, detail }) => ({ name, ok, detail })),
        parity: r.parity,
      };
    }
    const [ok, sel] = await this.read<[boolean, Hex]>('previewPay', [intent, sessionKey]);
    const needsOwnerApproval = ok && sel.toLowerCase() === OWNER_APPROVAL_REQUIRED_SELECTOR.toLowerCase();
    const reason = ok ? (needsOwnerApproval ? 'OwnerApprovalRequired' : null) : policyErrorName(sel);
    return {
      ok,
      tier: ok ? 'normal' : 'blocked',
      needsOwnerApproval,
      ...(reason
        ? { reason, reasonText: policyReasonText(reason, { amount: intent.amount, payeeAgentId: intent.payeeAgentId }) }
        : {}),
      checks: [],
    };
  }

  /** read (API, owner session): payments waiting for the owner's approval. */
  approvals() {
    return this.cp.requireApi().typed.call('listApprovals');
  }

  /** sign (owner = cp.account): fetch the intent's OwnerApproval typed data, sign it, hand it to the API (status → signed). */
  async approve(intentId: string, owner: Account = this.cp.requireAccount()) {
    const api = this.cp.requireApi();
    const i = await api.typed.call('getIntent', { params: { intentId } });
    const td = (i.typedData ?? {}) as {
      owner?: string;
      ownerApproval?: Parameters<NonNullable<Account['signTypedData']>>[0];
    };
    if (!i.viaPolicy || !td.ownerApproval)
      throw new ChainPeError('VALIDATION_ERROR', `intent ${intentId} is not a vault payment`);
    if (i.status !== 'awaiting_approval')
      throw new ChainPeError('VALIDATION_ERROR', `intent ${intentId} is ${i.status}, not awaiting approval`);
    if (td.owner && td.owner.toLowerCase() !== owner.address.toLowerCase())
      throw new ChainPeError('NotSessionOwner', `the session owner is ${td.owner}, not ${owner.address}`);
    if (!owner.signTypedData) throw new ChainPeError('VALIDATION_ERROR', 'owner account cannot sign typed data');
    const ownerSignature = await owner.signTypedData(td.ownerApproval);
    return api.typed.call('authorizeIntent', { params: { intentId }, body: { ownerSignature } });
  }
}

export interface ScoreCommitment {
  score: number;
  confidence: number;
  riskFlags: number;
  modelVersion: number;
  computedAt: bigint;
  committedAt: bigint;
  evidenceRoot: Hex32;
  fresh: boolean;
}

export class Trust {
  constructor(private readonly cp: ChainPe) {}

  /** read (API): score, confidence, flags, on-chain commitment. */
  get(agentId: bigint, maxAge?: number): Promise<TrustScore> {
    return this.cp.requireApi().typed.call('getTrust', {
      params: { agentId: agentId.toString() },
      ...(maxAge !== undefined ? { query: { maxAge: String(maxAge) } } : {}),
    });
  }

  /** read (API): the full report and, with a session key, what the session would do (previewPay). */
  async evaluate(agentId: bigint, o: { amount?: bigint; sessionKey?: Address; serviceId?: Hex32 } = {}) {
    const r: TrustReport = await this.cp.requireApi().typed.call('evaluateTrust', {
      params: { agentId: agentId.toString() },
      body:
        o.amount !== undefined
          ? {
              forPayment: {
                amountAtomic: o.amount.toString(),
                ...(o.sessionKey ? { sessionKey: o.sessionKey } : {}),
                ...(o.serviceId ? { serviceId: o.serviceId } : {}),
              },
            }
          : {},
    });
    const d = r.policyDecision;
    const decision: PolicyDecision | undefined =
      d && d.available && d.ok !== undefined
        ? {
            ok: d.ok,
            tier: d.tier ?? 'blocked',
            needsOwnerApproval: d.needsOwnerApproval ?? false,
            ...(d.reason ? { reason: d.reason } : {}),
            ...(d.reasonText ? { reasonText: d.reasonText } : {}),
            checks: (d.checks ?? []).map(({ name, ok, detail }) => ({ name, ok, detail })),
          }
        : undefined;
    return { report: r, ...(decision ? { decision } : {}) };
  }

  history(agentId: bigint, range: { from?: Date; to?: Date; limit?: number } = {}) {
    return this.cp.requireApi().typed.call('getTrustHistory', {
      params: { agentId: agentId.toString() },
      query: {
        ...(range.from ? { from: range.from.toISOString() } : {}),
        ...(range.to ? { to: range.to.toISOString() } : {}),
        ...(range.limit ? { limit: String(range.limit) } : {}),
      },
    });
  }

  flags(agentId: bigint) {
    return this.cp.requireApi().typed.call('getTrustFlags', { params: { agentId: agentId.toString() } });
  }

  /** read (chain): the TrustScoreRegistry commitment and isFresh(maxAge); null when never committed. */
  async onchain(agentId: bigint, maxAge = 86_400): Promise<ScoreCommitment | null> {
    const address = requireContract(this.cp.cfg, 'trustScoreRegistry');
    const [c, fresh] = await Promise.all([
      this.cp.publicClient.readContract({
        address,
        abi: trustScoreRegistryAbi,
        functionName: 'getScore',
        args: [agentId],
      }) as Promise<Omit<ScoreCommitment, 'fresh'>>,
      this.cp.publicClient.readContract({
        address,
        abi: trustScoreRegistryAbi,
        functionName: 'isFresh',
        args: [agentId, maxAge],
      }) as Promise<boolean>,
    ]);
    if (BigInt(c.committedAt) === 0n) return null;
    return { ...c, fresh };
  }
}

export class ReputationReads {
  constructor(private readonly cp: ChainPe) {}

  list(agentId: bigint, o: { counted?: boolean; tag1?: string; limit?: number } = {}) {
    return this.cp.requireApi().typed.call('listFeedback', {
      params: { agentId: agentId.toString() },
      query: {
        ...(o.counted !== undefined ? { counted: o.counted ? ('true' as const) : ('false' as const) } : {}),
        ...(o.tag1 ? { tag1: o.tag1 } : {}),
        ...(o.limit ? { limit: String(o.limit) } : {}),
      },
    });
  }

  summary(agentId: bigint): Promise<ReputationSummary> {
    return this.cp.requireApi().typed.call('reputationSummary', { params: { agentId: agentId.toString() } });
  }

  /** tx (provider): appendResponse with the response text stored through the API (or hashed locally). */
  async respond(agentId: bigint, client: Address, index: bigint, text: string) {
    const doc = {
      schema: 'chainpe.response.v1',
      agentId: agentId.toString(),
      client,
      feedbackIndex: index.toString(),
      text,
    };
    let uri = '';
    let hash = keccak256(toBytes(JSON.stringify(doc))) as Hex32;
    if (this.cp.writeApi) {
      const r = await this.cp.writeApi.typed.call('uploadEvidence', { body: doc });
      uri = r.uri;
      hash = r.hash as Hex32;
    }
    return (
      await this.cp.send(requireContract(this.cp.cfg, 'reputationRegistry'), reputationRegistryAbi, 'appendResponse', [
        agentId,
        client,
        index,
        uri,
        hash,
      ])
    ).transactionHash as Hex32;
  }

  /** tx (the client that gave it): revokeFeedback. */
  async revoke(agentId: bigint, index: bigint) {
    return (
      await this.cp.send(requireContract(this.cp.cfg, 'reputationRegistry'), reputationRegistryAbi, 'revokeFeedback', [
        agentId,
        index,
      ])
    ).transactionHash as Hex32;
  }
}
