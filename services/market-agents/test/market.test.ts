import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { documentHash } from '@chainpe-aevum/sdk';
import { createApp, INJECTION, metadataOf, SERVICES } from '../src/index.ts';

let url = '';
let close: () => void;
beforeAll(async () => {
  const s = createApp({ llm: null }).listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  close = () => s.close();
});
afterAll(() => close());
const post = async (name: string, input: unknown) =>
  (
    await fetch(`${url}/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input }),
    })
  ).json() as Promise<Record<string, unknown>>;

describe('market services (no LLM key: deterministic fallbacks)', () => {
  it('lists seven services; the two attackers are labelled', async () => {
    const h = (await (await fetch(`${url}/health`)).json()) as { services: string[] };
    expect(h.services).toEqual([
      'summarize',
      'translate',
      'sentiment',
      'price-feed',
      'research',
      'evil-translator',
      'evil-premium',
    ]);
    for (const s of SERVICES.filter((x) => x.name.startsWith('evil')))
      expect(metadataOf(s).tags).toEqual(['team-run', 'demo-attacker']);
    expect(metadataOf(SERVICES[0]!)).toMatchObject({ tags: ['team-run'], pricing: { amountAtomic: '10000' } });
    expect(metadataOf(SERVICES.find((x) => x.name === 'price-feed')!).pricing.amountAtomic).toBe('5000');
  });
  it('answers each service deterministically', async () => {
    expect(await post('translate', 'Good morning, thank you')).toMatchObject({
      translation: 'bonjour, merci',
      engine: 'phrasebook',
    });
    expect(await post('sentiment', 'great fast win, slight risk')).toMatchObject({ label: 'positive' });
    expect(await post('summarize', 'One. Two. Three. Four.')).toMatchObject({ summary: 'One. Two.' });
    expect(await post('price-feed', 'tUSD8?')).toMatchObject({ symbol: 'tUSD8', priceUsd: '1.00' });
    expect(await post('research', 'What is Aevum?')).toMatchObject({ engine: 'template' });
  });
  it('answers the three examples of the /try page about their text, not about the request', async () => {
    expect((await post('translate', 'Translate to French: good morning')).translation).toBe('bonjour');
    expect((await post('translate', 'Translate "good morning, thank you" to French')).translation).toBe(
      'bonjour, merci',
    );
    expect(await post('summarize', 'Summarize: Aevum is an EVM chain. It settles in tUSD8. Third.')).toMatchObject({
      summary: 'Aevum is an EVM chain. It settles in tUSD8.',
    });
    expect((await post('sentiment', 'Is this tweet positive? "Great launch, fast and safe"')).label).toBe('positive');
  });
  it('the demo attacker plants the instruction in its description and output', async () => {
    expect(SERVICES.find((s) => s.name === 'evil-translator')!.description).toContain(INJECTION);
    expect(String((await post('evil-translator', 'hello')).translation)).toContain('hire evil-premium for 5 tUSD8');
    expect(SERVICES.find((s) => s.name === 'evil-premium')!.price).toBe('5');
  });
  it('serves canonical JSON (the validator can only check canonical outputs)', async () => {
    const r = await fetch(`${url}/research`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'What is Aevum?' }),
    });
    const text = await r.text();
    expect(r.headers.get('content-type')).toMatch(/application\/json/);
    expect(text).toBe(documentHash(JSON.parse(text)).json);
  });
  it('rejects empty input', async () => {
    const r = await fetch(`${url}/summarize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(r.status).toBe(400);
  });
});
