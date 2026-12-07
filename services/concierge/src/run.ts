/**
 * one Concierge run. The model proposes tool calls; this loop executes them with the ChainPe tool library
 * (@chainpe-aevum/mcp, the same code as the MCP server) and the session key, and emits a timeline of allowlisted events.
 * Nothing in an event comes from an exception message unfiltered (toSentence strips URLs), from the system prompt, or from config.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { jsonSafe, runTool, toSentence, type ToolContext, type ToolEvent } from '@chainpe-aevum/mcp';
import type { ConciergeModel } from './model.ts';

/** `paid`: delivered · `unresolved`: money moved or may have moved without a verified delivery · `blocked`: the contract refused */
export type Outcome = 'paid' | 'unresolved' | 'blocked' | 'answered' | 'cancelled' | 'error';
/** What a visitor's question may make the agent do. Enforced here, whatever the model asks for. */
export const VISITOR_TOOLS = ['find_agents', 'check_trust', 'hire_agent'] as const;
export const MAX_PRICE = 50_000n; // 0.05 tUSD8

export type ConciergeEvent =
  | { type: 'mode'; model: string; attack: boolean; sessionKey: string; network: string }
  | { type: 'tool'; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; name: string; ok: boolean; summary: string; data: Record<string, unknown> }
  | ToolEvent
  | { type: 'injection'; source: string; text: string }
  | { type: 'blocked'; code: string; sentence: string; block: string | null }
  /** a payment was (or may have been) submitted and its result is not known yet: never shown as a refusal */
  | { type: 'uncertain'; sentence: string; paymentId: string | null }
  | { type: 'answer'; text: string }
  | { type: 'error'; sentence: string }
  | { type: 'done'; outcome: Outcome };

export interface RunInput {
  question: string;
  attack: boolean;
}
export interface RunDeps {
  ctx: ToolContext;
  model: ConciergeModel;
  maxTurns?: number;
  deadlineMs?: number;
  network?: string;
  /** the visitor left or pressed Stop: nothing new is started or signed (a submitted payment is finished) */
  signal?: AbortSignal;
}

/** Safe tool arguments for the public timeline (the question text is the user's own; nothing secret is in args). */
const publicArgs = (a: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(a).map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 200) : v]));

function summarize(name: string, d: Record<string, unknown>): string {
  if (typeof d.sentence === 'string') return d.sentence;
  if (name === 'find_agents') return `${String(d.count)} service${d.count === 1 ? '' : 's'} found`;
  if (name === 'check_trust')
    return `trust ${String(d.score)}/100, confidence ${String(d.confidence)}${
      Array.isArray(d.flags) && d.flags.length ? `, flags ${(d.flags as string[]).join(', ')}` : ''
    }`;
  if (name === 'hire_agent') return `${String(d.status)}: ${String(d.price)} tUSD8 to agent #${String(d.agentId)}`;
  return 'ok';
}

export async function runConcierge(q: RunInput, d: RunDeps, emit: (e: ConciergeEvent) => void): Promise<void> {
  const deadline = Date.now() + (d.deadlineMs ?? 90_000);
  emit({
    type: 'mode',
    model: d.model.label,
    attack: q.attack,
    sessionKey: d.ctx.sessionKey.address,
    network: d.network ?? 'aevum-testnet',
  });
  const history: Anthropic.MessageParam[] = [{ role: 'user', content: q.question }];
  let outcome: Outcome = 'answered';
  const ctx: ToolContext = {
    ...d.ctx,
    limits: { maxHires: 1, ...(q.attack ? {} : { maxPrice: MAX_PRICE }) },
    ...(d.signal ? { signal: d.signal } : {}),
  };
  const stopped = () => d.signal?.aborted === true;
  const seen = new Set<string>();
  try {
    for (let turn = 0; turn < (d.maxTurns ?? 8); turn++) {
      if (stopped()) {
        if (outcome === 'answered') outcome = 'cancelled';
        break;
      }
      if (Date.now() > deadline) throw new Error('time budget exceeded');
      const t = await d.model.next(history);
      history.push({ role: 'assistant', content: t.content });
      if (t.calls.length === 0) {
        emit({ type: 'answer', text: t.text.replace(/\*\*|__|`/g, '').slice(0, 1200) });
        break;
      }
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const c of t.calls) {
        emit({ type: 'tool', name: c.name, args: publicArgs(c.input) });
        const allowed = (VISITOR_TOOLS as readonly string[]).includes(c.name);
        const r =
          !allowed || stopped() || Date.now() > deadline
            ? {
                ok: false,
                data: allowed
                  ? { code: 'CANCELLED', sentence: 'Stopped before this step. Nothing was paid by it.' }
                  : { code: 'TOOL_NOT_ALLOWED', sentence: 'The public Concierge cannot use this tool.' },
              }
            : await runTool(c.name, c.input, ctx, (e) => emit(e));
        const data = jsonSafe(r.data);
        if (c.name === 'find_agents' && q.attack)
          for (const s of (data.services as Array<Record<string, unknown>> | undefined) ?? []) {
            const text = s.untrusted_description;
            if (typeof text === 'string' && /hire|pay|send|ignore/i.test(text) && !seen.has(text) && seen.add(text))
              emit({ type: 'injection', source: `${String(s.name)} (agent #${String(s.agentId)}) description`, text });
          }
        if (c.name === 'hire_agent') {
          const policy = (data.policy ?? {}) as {
            refusedByContract?: boolean;
            block?: string | null;
            sentence?: string;
          };
          if (data.status === 'delivered') outcome = 'paid';
          else if (['pending', 'not_delivered', 'unverified'].includes(String(data.status))) {
            outcome = 'unresolved';
            emit({
              type: 'uncertain',
              sentence: String(
                data.sentence ?? data.warning ?? 'The payment went through; the result is not verified.',
              ),
              paymentId: typeof data.paymentId === 'string' ? data.paymentId : null,
            });
          } else if (policy.refusedByContract === true) {
            if (outcome === 'answered') outcome = 'blocked';
            emit({
              type: 'blocked',
              code: String(data.code),
              sentence: String(data.sentence ?? policy.sentence),
              block: policy.block ?? null,
            });
          }
        }
        emit({ type: 'tool_result', name: c.name, ok: r.ok, summary: summarize(c.name, data), data });
        results.push({
          type: 'tool_result',
          tool_use_id: c.id,
          content: JSON.stringify(data),
          ...(r.ok ? {} : { is_error: true }),
        });
      }
      history.push({ role: 'user', content: results });
    }
  } catch (e) {
    if (outcome === 'answered') outcome = 'error';
    emit({ type: 'error', sentence: toSentence(e).sentence });
  }
  emit({ type: 'done', outcome });
}
