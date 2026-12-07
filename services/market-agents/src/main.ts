/** Market backends: 127.0.0.1:$PORT (default 8790). Claude Haiku when ANTHROPIC_API_KEY is set, deterministic fallback otherwise. */
import { claudeLlm, createApp } from './app.ts';

const port = parseInt(process.env.PORT ?? '8790', 10);
const key = process.env.ANTHROPIC_API_KEY;
createApp({ llm: key ? claudeLlm(key, process.env.MARKET_MODEL ?? 'claude-haiku-5-5') : null }).listen(
  port,
  '127.0.0.1',
  () =>
    process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'market agents listening', port, llm: !!key })}\n`),
);
