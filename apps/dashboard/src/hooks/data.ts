/**
 * Server state lives only in TanStack Query. Owner-scoped queries are keyed under ['owner', address]
 * so signing out (or switching user) drops them. Live data: each hook subscribes its WS topic
 * through useLiveTopic; events invalidate the keys (src/live/topics.ts) and polling stops while the topic is live. When the socket is
 * down or the hub refused the topic, the 10 s polling fallback is back (spec §4).
 */
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ApiError, api } from '../api/client.ts';
import type { DiscoverServicesArgs, ListFeedbackArgs, ListPaymentsArgs } from '../api/generated.ts';
import { POLL_MS as POLL, pollUnless, useLiveTopic } from '../live/LiveProvider.tsx';
import { normId } from '../live/topics.ts';
import { useSession } from './useSession.tsx';

export function useHealth() {
  return useQuery({
    queryKey: ['health'],
    queryFn: async () => {
      try {
        return await api.call('health');
      } catch (e) {
        // /health answers 503 with the same report when something is red
        if (e instanceof ApiError && e.status === 503 && e.body && typeof e.body === 'object')
          return e.body as Record<string, unknown>;
        throw e;
      }
    },
    refetchInterval: POLL,
  });
}

export function useAgent(agentId: string | undefined) {
  useLiveTopic(agentId ? `agent:${agentId}` : null);
  return useQuery({
    queryKey: ['agent', agentId],
    queryFn: () => api.call('getAgent', { params: { agentId: agentId! } }),
    enabled: Boolean(agentId),
  });
}

/** Screen 3: identity + services + reputation counts + trust + checks. */
export function useInspect(agentId: string | undefined) {
  useLiveTopic(agentId ? `agent:${agentId}` : null);
  return useQuery({
    queryKey: ['inspect', agentId],
    queryFn: () => api.call('inspectAgent', { params: { agentId: agentId! } }),
    enabled: Boolean(agentId),
    retry: (n, e) => !(e instanceof ApiError && e.status === 404) && n < 1,
  });
}

/** Agents owned by the signed-in user (screen 2), with trust from the agents query. */
export function useOwnedAgents() {
  const s = useSession();
  return useQuery({
    queryKey: ['owner', s.address, 'agents'],
    queryFn: () => api.call('listAgents', { query: { owner: s.address!, limit: '100' } }),
    enabled: s.status === 'signed-in' && Boolean(s.address),
  });
}

export function useService(serviceId: string | undefined) {
  return useQuery({
    queryKey: ['service', normId(serviceId)],
    queryFn: () => api.call('getService', { params: { serviceId: serviceId! } }),
    enabled: Boolean(serviceId),
    retry: (n, e) => !(e instanceof ApiError && e.status === 404) && n < 1,
  });
}

/** A stored document from the content-addressed store (GET /evidence/{hash}). */
export function useEvidence(hash: string | undefined | null) {
  return useQuery({
    queryKey: ['evidence', normId(hash ?? undefined)],
    queryFn: () => api.call('getEvidence', { params: { hash: hash! } }),
    enabled: Boolean(hash),
    staleTime: Infinity,
  });
}

export function useReputation(agentId: string | undefined) {
  useLiveTopic(agentId ? `agent:${agentId}` : null);
  return useQuery({
    queryKey: ['reputation', agentId],
    queryFn: () => api.call('reputationSummary', { params: { agentId: agentId! } }),
    enabled: Boolean(agentId),
  });
}

export function useFeedback(agentId: string | undefined, query: ListFeedbackArgs['query'] = {}) {
  useLiveTopic(agentId ? `agent:${agentId}` : null);
  return useQuery({
    queryKey: ['feedback', agentId, query],
    queryFn: () => api.call('listFeedback', { params: { agentId: agentId! }, query }),
    enabled: Boolean(agentId),
    placeholderData: keepPreviousData,
  });
}

export function useTrust(agentId: string | undefined) {
  useLiveTopic(agentId ? `trust:${agentId}` : null);
  return useQuery({
    queryKey: ['trust', agentId],
    queryFn: () => api.call('getTrust', { params: { agentId: agentId! } }),
    enabled: Boolean(agentId),
    retry: (n, e) => !(e instanceof ApiError && e.status === 404) && n < 1,
  });
}

/** Full TrustReport with contributions + sentences: POST /trust/{id}/evaluate needs a session. */
export function useTrustReport(agentId: string | undefined) {
  const s = useSession();
  return useQuery({
    queryKey: ['owner', s.address, 'trustReport', agentId],
    queryFn: () => api.call('evaluateTrust', { params: { agentId: agentId! }, body: {} }),
    enabled: Boolean(agentId) && s.status === 'signed-in',
  });
}

export function useTrustFlags(agentId: string | undefined) {
  useLiveTopic(agentId ? `trust:${agentId}` : null);
  return useQuery({
    queryKey: ['trustFlags', agentId],
    queryFn: () => api.call('getTrustFlags', { params: { agentId: agentId! } }),
    enabled: Boolean(agentId),
  });
}

export type HistoryRange = 7 | 30 | 90;
export function useTrustHistory(agentId: string | undefined, rangeDays: HistoryRange) {
  return useQuery({
    queryKey: ['trustHistory', agentId, rangeDays],
    queryFn: () => {
      const from = new Date(Date.now() - rangeDays * 86_400_000).toISOString();
      return api.call('getTrustHistory', { params: { agentId: agentId! }, query: { from, limit: '1000' } });
    },
    enabled: Boolean(agentId),
    placeholderData: keepPreviousData,
  });
}

export function useTrustModel(version: number | undefined) {
  return useQuery({
    queryKey: ['trustModel', version],
    queryFn: () => api.call('getTrustModel', { params: { version: String(version) } }),
    enabled: version !== undefined,
    staleTime: Infinity,
  });
}

export function useCounterparties(agentId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['counterparties', agentId],
    queryFn: () => api.call('listCounterparties', { params: { agentId: agentId! } }),
    enabled: Boolean(agentId) && enabled,
  });
}

export function usePayments(query: ListPaymentsArgs['query']) {
  return useQuery({
    queryKey: ['payments', query],
    queryFn: () => api.call('listPayments', { query }),
    placeholderData: keepPreviousData,
    refetchInterval: POLL,
  });
}

export function usePayment(paymentId: string | undefined) {
  const live = useLiveTopic(paymentId ? `payment:${paymentId}` : null);
  return useQuery({
    queryKey: ['payment', normId(paymentId)],
    queryFn: () => api.call('getPayment', { params: { paymentId: paymentId! } }),
    enabled: Boolean(paymentId),
    refetchInterval: pollUnless(live),
  });
}

export function usePaymentVerify(paymentId: string | undefined) {
  return useQuery({
    queryKey: ['paymentVerify', normId(paymentId)],
    queryFn: () => api.call('verifyPayment', { params: { paymentId: paymentId! } }),
    enabled: Boolean(paymentId),
  });
}

export function useRequest(requestId: string | undefined) {
  const live = useLiveTopic(requestId ? `request:${requestId}` : null);
  return useQuery({
    queryKey: ['request', normId(requestId)],
    queryFn: () => api.call('getRequest', { params: { requestId: requestId! } }),
    enabled: Boolean(requestId),
    refetchInterval: pollUnless(live),
  });
}

export function useRequestActions(requestId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['requestActions', normId(requestId)],
    queryFn: () => api.call('listRequestActions', { params: { requestId: requestId! } }),
    enabled: Boolean(requestId) && enabled,
  });
}

/** Marketplace: `ranking` topic (ranking.changed → refetch, the list re-orders with FLIP). */
export function useServices(query: DiscoverServicesArgs['query']) {
  useLiveTopic('ranking');
  return useQuery({
    queryKey: ['services', query],
    queryFn: () => api.call('discoverServices', { query }),
    placeholderData: keepPreviousData,
  });
}

export function useSessions() {
  const s = useSession();
  return useQuery({
    queryKey: ['owner', s.address, 'sessions'],
    queryFn: () => api.call('listSessions'),
    enabled: s.status === 'signed-in',
    refetchInterval: POLL,
  });
}

export function useApprovals() {
  const s = useSession();
  const live = useLiveTopic(s.status === 'signed-in' ? 'approvals' : null);
  return useQuery({
    queryKey: ['owner', s.address, 'approvals'],
    queryFn: () => api.call('listApprovals'),
    enabled: s.status === 'signed-in',
    refetchInterval: pollUnless(live),
  });
}
