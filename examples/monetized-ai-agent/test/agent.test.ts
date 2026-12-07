/** the model writes the answer when there is one; without it, or when it fails, the paid request is still served. No network. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { startResearchAgent, type ResearchAgent, type Writer } from '../src/agent.ts';

let a: ResearchAgent | undefined;
afterEach(async () => a?.close());
const freePort = () =>
  new Promise<number>((r) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => r(port));
    });
  });
async function ask(write: Writer | null) {
  a = await startResearchAgent({ port: await freePort(), write });
  const r = await fetch(`${a.url}/research`, {
    method: 'POST',
    body: JSON.stringify({ question: 'What is ERC-8004?' }),
  });
  return (await r.json()) as { answer: string; sources: string[] };
}

it('without a model the note is the answer', async () => {
  expect((await ask(null)).answer).toMatch(/on-chain identity/);
});
it('with a model its text is the answer; the sources still come from the notes', async () => {
  const r = await ask(async (q, note) => `${q} → ${note.length > 0}; see https://made-up.example`);
  expect(r.answer).toBe('What is ERC-8004? → true; see https://made-up.example');
  expect(r.sources.every((s) => s.startsWith(a!.url))).toBe(true);
});
it('a failing or empty model falls back to the note', async () => {
  expect((await ask(() => Promise.reject(new Error('overloaded')))).answer).toMatch(/on-chain identity/);
  await a!.close();
  expect((await ask(async () => null)).answer).toMatch(/on-chain identity/);
});
