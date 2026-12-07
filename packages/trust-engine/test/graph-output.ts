/** The pinned part of a graph run (fixtures): plain JSON, deterministic order. */
import { evaluateWorld, MODEL_V1, type TrustConfig, type World } from '../src/index.ts';
import { cmpId } from '../src/world.ts';

export interface PinnedGraphOutput {
  clusters: Record<string, { members: string[]; confidence: number; signals: unknown[] }>;
  graphFlags: Record<string, Array<{ code: string; related: string[]; evidence: Record<string, unknown> }>>;
  riskFlags: Record<string, string[]>;
  stats: Record<string, unknown>;
}

export function pinnedOutput(world: World, cfg: TrustConfig, evalTime: number): PinnedGraphOutput {
  const { graph, scores } = evaluateWorld(world, MODEL_V1, cfg, evalTime);
  const clusters = Object.fromEntries([...graph.clusters.clusters].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
  const graphFlags = Object.fromEntries(
    [...graph.flags]
      .sort((a, b) => cmpId(a[0], b[0]))
      .map(([id, fl]) => [id, [...fl].sort((x, y) => (x.code < y.code ? -1 : x.code > y.code ? 1 : 0))]),
  );
  const riskFlags = Object.fromEntries(
    [...scores]
      .sort((a, b) => cmpId(a[0], b[0]))
      .map(([id, s]) => [id, s.riskFlags.map((f) => f.code)])
      .filter(([, codes]) => (codes as string[]).length > 0),
  );
  return JSON.parse(JSON.stringify({ clusters, graphFlags, riskFlags, stats: graph.stats })) as PinnedGraphOutput;
}
