/**
 * Writes test/fixtures/TE-*.json: the scenario world + the engine output, pinned. Run only on purpose
 * (`npm run fixtures -w @chainpe-aevum/trust-engine`) and review the diff: engine.test.ts checks the pinned values AND the
 * expectations independently, so a regenerated fixture cannot hide a broken expectation.
 */
import { writeFileSync } from 'node:fs';
import { evaluateWorld, hashCanonical, MODEL_V1, specHash } from '../src/index.ts';
import { CONFIG, scenarios } from './scenarios.ts';

const dir = new URL('./fixtures/', import.meta.url);
for (const s of scenarios()) {
  const variants: Record<string, unknown> = {};
  for (const [name, { world, evalTime }] of Object.entries(s.variants)) {
    const { scores } = evaluateWorld(world, MODEL_V1, CONFIG, evalTime);
    const expected = Object.fromEntries(s.subjects.map((id) => [id, scores.get(id)!]));
    variants[name] = { evalTime, world, expected, outputHash: hashCanonical(expected) };
  }
  const doc = {
    id: s.id,
    title: s.title,
    specHash: specHash(MODEL_V1),
    config: CONFIG,
    subjects: s.subjects,
    variants,
  };
  writeFileSync(new URL(`${s.id}.json`, dir), `${JSON.stringify(doc, null, 1)}\n`);
  console.log(`wrote ${s.id}`);
}
