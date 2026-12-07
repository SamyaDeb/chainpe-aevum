/**
 * Writes test/fixtures/graph/<id>.json: the scenario world + the pinned graph output (clusters, graph flags with
 * evidence, risk flag codes per agent). Run only on purpose (`npm run fixtures:graph -w @chainpe-aevum/trust-engine`) and review
 * the diff: graph.test.ts checks the pinned output AND the hand-written expectations in graph-scenarios.ts.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { MODEL_V1, specHash } from '../src/index.ts';
import { graphScenarios } from './graph-scenarios.ts';
import { CONFIG } from './scenarios.ts';
import { pinnedOutput } from './graph-output.ts';

const dir = new URL('./fixtures/graph/', import.meta.url);
mkdirSync(dir, { recursive: true });
for (const s of graphScenarios()) {
  const doc = {
    id: s.id,
    title: s.title,
    specHash: specHash(MODEL_V1),
    config: CONFIG,
    evalTime: s.evalTime,
    world: s.world,
    expected: pinnedOutput(s.world, CONFIG, s.evalTime),
  };
  writeFileSync(new URL(`${s.id}.json`, dir), `${JSON.stringify(doc, null, 1)}\n`);
  console.log(`wrote graph/${s.id}`);
}
