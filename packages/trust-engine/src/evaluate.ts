/**
 * World + graph result → per-agent ScoreInputs → computeScore. This is the pipeline services/trust-scoring runs and
 * scripts/verify-score.ts re-runs from public data; the TE fixtures use it too.
 */
import { encodeAbiParameters, keccak256, type Hex } from 'viem';
import { computeScore } from './engine.ts';
import { analyzeGraph, consumerResolver, type GraphResult } from './graph/index.ts';
import type { ModelSpec } from './spec.ts';
import type { RequestEvent, ScoreInputs, ScoreOutput, ValidatorClass } from './types.ts';
import { agentKey, cmpId, walletKey, type TrustConfig, type World } from './world.ts';

/** keccak256(abi.encode(uint256 agentId, address client, uint64 feedbackIndex)): evidence id of a feedback entry */
export const feedbackId = (agentId: string, client: string, feedbackIndex: number): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'address' }, { type: 'uint64' }],
      [BigInt(agentId), client.toLowerCase() as Hex, BigInt(feedbackIndex)],
    ),
  );

export function buildInputs(
  world: World,
  graph: GraphResult,
  agentId: string,
  cfg: TrustConfig,
  evalTime: number,
): ScoreInputs {
  const agent = world.agents.find((a) => a.agentId === agentId);
  if (!agent) throw new Error(`buildInputs: unknown agent ${agentId}`);
  const { consumerOf, clientOf, agentsAt } = consumerResolver(world);
  const clusterOfAgent = (id: string) => graph.clusters.clusterOf.get(id) ?? agentKey(id);
  const clusterOf: Record<string, string> = {};
  const keyOfAgent = (id: string) => {
    const k = agentKey(id);
    clusterOf[k] = clusterOfAgent(id);
    return k;
  };
  const selfCluster = clusterOfAgent(agentId);

  const requests: RequestEvent[] = [];
  for (const r of world.requests) {
    if (r.outcome === null || r.terminalAt === null || r.terminalAt > evalTime) continue;
    const c = consumerOf(r);
    const role = r.provider === agentId ? 'provider' : c === agentId ? 'consumer' : null;
    if (!role) continue;
    const counterparty = role === 'provider' ? (c ? keyOfAgent(c) : walletKey(r.payer)) : keyOfAgent(r.provider);
    requests.push({
      requestId: r.requestId,
      paymentId: r.paymentId,
      block: r.block,
      logIndex: r.logIndex,
      time: r.terminalAt,
      role,
      counterparty,
      mode: r.mode,
      outcome: r.outcome,
      payerShareBps: r.payerShareBps,
      amountAtomic: BigInt(r.amountAtomic),
      refundedAtomic: BigInt(r.refundedAtomic),
      evidenceLevel: r.evidenceLevel,
      disputeOpened: r.disputeOpened,
      disputeOpen: r.disputeOpen,
    });
  }

  const raters: ScoreInputs['raters'] = {};
  const feedback = world.feedback
    .filter((f) => f.agentId === agentId && f.counted && !f.revoked && f.time <= evalTime)
    .map((f) => {
      const ca = clientOf(f);
      const client = ca ? keyOfAgent(ca) : walletKey(f.client);
      if (ca && world.raters[ca]) raters[client] = world.raters[ca]!;
      return {
        id: feedbackId(f.agentId, f.client, f.feedbackIndex),
        block: f.block,
        logIndex: f.logIndex,
        time: f.time,
        client,
        value: f.value,
        fileOk: f.fileOk,
        evidenceLevel: f.evidenceLevel,
        requestId: (f.requestId ?? `0x${'0'.repeat(64)}`) as Hex,
      };
    });

  const allow = new Set(cfg.chainpeValidators.map((a) => a.toLowerCase()));
  const validations = world.validations
    .filter((v) => v.agentId === agentId && v.response !== null && v.time <= evalTime)
    .map((v) => {
      const vAgents = agentsAt(v.validator);
      let cls: ValidatorClass = 'unknown';
      if (
        v.validator.toLowerCase() === agent.owner.toLowerCase() ||
        vAgents.some((a) => a === agentId || clusterOfAgent(a) === selfCluster)
      )
        cls = 'same_cluster';
      else if (allow.has(v.validator.toLowerCase())) cls = 'chainpe';
      else if (vAgents.some((a) => (world.raters[a]?.confidence ?? 0) >= 70)) cls = 'credible';
      return {
        requestHash: v.requestHash,
        block: v.block,
        logIndex: v.logIndex,
        time: v.time,
        validator: v.validator.toLowerCase(),
        validatorClass: cls,
        response: v.response!,
      };
    });

  const paymentFailures = world.paymentFailures
    .filter(
      (f) =>
        f.time <= evalTime &&
        ((f.role === 'payer' && f.payerAgentId === agentId) || (f.role === 'payee' && f.payeeAgentId === agentId)),
    )
    .map((f) => ({
      paymentId: f.paymentId,
      block: f.block,
      logIndex: f.logIndex,
      time: f.time,
      role: f.role,
      code: f.code,
      amountAtomic: BigInt(f.amountAtomic),
      counterparty:
        f.role === 'payer'
          ? keyOfAgent(f.payeeAgentId)
          : f.payerAgentId
            ? keyOfAgent(f.payerAgentId)
            : walletKey(f.payer),
    }));

  const pairsOf = (m: Map<string, Set<string>>) => [...(m.get(agentId) ?? [])].sort(cmpId).map(keyOfAgent);
  return {
    agentId,
    registeredAt: agent.registeredAt,
    domainVerified: agent.domainVerified,
    hasWallet: agent.wallet !== null,
    availability24h: agent.availability24h,
    selfCluster,
    clusterOf,
    requests,
    feedback,
    validations,
    paymentFailures,
    raters,
    pairs: { reciprocal: pairsOf(graph.reciprocalPairs), circular: pairsOf(graph.circularPairs) },
    cycleRequests: [...graph.cycleRequests].sort(),
    graphFlags: graph.flags.get(agentId) ?? [],
    overrides: world.overrides[agentId] ?? [],
  };
}

/** Score every agent of the world (one graph run). */
export function evaluateWorld(
  world: World,
  spec: ModelSpec,
  cfg: TrustConfig,
  evalTime: number,
): { graph: GraphResult; scores: Map<string, ScoreOutput> } {
  const graph = analyzeGraph(world, spec, cfg, evalTime);
  const scores = new Map<string, ScoreOutput>();
  for (const a of [...world.agents].sort((x, y) => cmpId(x.agentId, y.agentId)))
    scores.set(a.agentId, computeScore(buildInputs(world, graph, a.agentId, cfg, evalTime), spec, evalTime));
  return { graph, scores };
}
