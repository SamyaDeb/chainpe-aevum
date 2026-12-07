/**
 * one HTTP process serving every market service backend (POST /<name> {input} → JSON) plus GET /health.
 * It sits BEHIND the ChainPe provider proxy (`chainpe start --target http://127.0.0.1:<port>/<name>`), which enforces payment and
 * serves only after confirmation; this backend therefore binds to 127.0.0.1 only.
 */
import Anthropic from '@anthropic-ai/sdk';
import express, { type Express } from 'express';
import { SERVICES, type Llm } from './services.ts';

export function claudeLlm(apiKey: string, model = 'claude-haiku-5-5'): Llm {
  const client = new Anthropic({ apiKey, timeout: 30_000, maxRetries: 1 });
  return async (system, user) => {
    try {
      const r = await client.messages.create({
        model,
        max_tokens: 400,
        system,
        output_config: { effort: 'low' },
        messages: [{ role: 'user', content: user.slice(0, 4000) }],
      });
      if (r.stop_reason === 'refusal') return null;
      const t = r.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
        .trim();
      return t || null;
    } catch {
      return null; // the deterministic fallback answers
    }
  };
}

/** Canonical JSON (sorted keys, no spaces): the proxy stores only canonical outputs, which the validator needs to check them. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`)
      .join(',')}}`;
  return JSON.stringify(v);
}

export function createApp(o: { llm: Llm | null }): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb', strict: true }));
  app.get('/health', (_req, res) => {
    res.json({ ok: true, llm: !!o.llm, services: SERVICES.map((s) => s.name) });
  });
  for (const s of SERVICES)
    app.post(`/${s.name}`, async (req, res) => {
      const b = (req.body ?? {}) as { input?: unknown };
      const input = typeof b.input === 'string' ? b.input.slice(0, 4000) : '';
      if (!input) return res.status(400).json({ error: 'send {"input": "<text>"}' });
      return res.type('application/json').send(canonical({ service: s.name, ...(await s.handle(input, o.llm)) }));
    });
  app.use((_req, res) => {
    res.status(404).json({ error: 'not found' });
  });
  return app;
}
