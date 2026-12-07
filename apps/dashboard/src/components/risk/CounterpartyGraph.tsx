/**
 * Counterparty graph (screen 9). Library choice: react-force-graph-2d 1.29.2 — a canvas
 * force layout (d3-force) that handles ≤ 50 nodes without tuning and lets us draw cluster hulls in onRenderFramePre. @xyflow/react has
 * no force layout of its own. Loaded lazily (its own chunk) and always paired with the table fallback (PairFlagTable).
 */
import { useMemo, useRef } from 'react';
import ForceGraph2D, { type ForceGraphMethods } from 'react-force-graph-2d';
import type { Counterparty } from '../../api/generated.ts';
import { asBand, BANDS } from '../trust/bands.ts';

interface GNode {
  id: string;
  label: string;
  self: boolean;
  sameCluster: boolean;
  band: string | null;
  x?: number;
  y?: number;
}
interface GLink {
  source: string;
  target: string;
  jobs: number;
  failed: number;
}

const css = (v: string) =>
  `rgb(${getComputedStyle(document.documentElement).getPropertyValue(v).trim().split(/\s+/).join(',')})`;

export const MAX_NODES = 50;

/** Andrew's monotone chain; returns the hull in order (2 points → the segment). */
export function convexHull(points: ReadonlyArray<readonly [number, number]>): Array<readonly [number, number]> {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o: readonly number[], a: readonly number[], b: readonly number[]) =>
    (a[0]! - o[0]!) * (b[1]! - o[1]!) - (a[1]! - o[1]!) * (b[0]! - o[0]!);
  const lower: Array<readonly [number, number]> = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper: Array<readonly [number, number]> = [];
  for (const q of [...p].reverse()) {
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, q) <= 0) upper.pop();
    upper.push(q);
  }
  return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

export default function CounterpartyGraph({
  agentId,
  selfBand = null,
  data,
  width,
}: {
  agentId: string;
  selfBand?: string | null;
  data: Counterparty[];
  width: number;
}) {
  const graph = useMemo(() => {
    // one node per counterparty (a pair can appear once per role), at most MAX_NODES with the agent itself
    const seen = new Set<string>();
    const top = [...data]
      .sort((a, b) => b.jobsTotal - a.jobsTotal)
      .filter((c) => !seen.has(c.counterpartyAgentId) && Boolean(seen.add(c.counterpartyAgentId)))
      .slice(0, MAX_NODES - 1);
    const nodes: GNode[] = [
      { id: agentId, label: `#${agentId}`, self: true, sameCluster: false, band: selfBand },
      ...top.map((c) => ({
        id: c.counterpartyAgentId,
        label: `#${c.counterpartyAgentId}`,
        self: false,
        sameCluster: c.sameCluster,
        band: (c.band as string | null | undefined) ?? null,
      })),
    ];
    const links: GLink[] = top.map((c) => ({
      source: agentId,
      target: c.counterpartyAgentId,
      jobs: c.jobsTotal,
      failed: c.jobsFailed,
    }));
    return { nodes, links };
  }, [agentId, data]);
  const fg = useRef<ForceGraphMethods | undefined>(undefined);
  const colors = useMemo(
    () => ({
      bands: Object.fromEntries(Object.entries(BANDS).map(([k, v]) => [k, css(v.cssVar)])) as Record<string, string>,
      accent: css('--accent'),
      warn: css('--band-low'),
      muted: css('--muted'),
      text: css('--text'),
      danger: css('--band-restricted'),
    }),
    [],
  );
  return (
    <ForceGraph2D
      ref={fg}
      onEngineStop={() => fg.current?.zoomToFit(300, 40)}
      graphData={graph}
      width={width}
      height={280}
      backgroundColor="rgba(0,0,0,0)"
      cooldownTicks={80}
      nodeRelSize={5}
      linkWidth={(l) => Math.min(6, 1 + (l as GLink).jobs / 2)}
      linkColor={(l) => ((l as GLink).failed > 0 ? colors.danger : colors.muted)}
      nodeCanvasObject={(n, ctx, scale) => {
        const node = n as GNode;
        // fill = trust band (unscored = muted); the agent itself gets an accent ring
        const b = asBand(node.band);
        ctx.beginPath();
        ctx.arc(node.x ?? 0, node.y ?? 0, node.self ? 7 : 5, 0, 2 * Math.PI);
        ctx.fillStyle = b ? colors.bands[b]! : colors.muted;
        ctx.fill();
        if (node.self) {
          ctx.lineWidth = 2 / scale;
          ctx.strokeStyle = colors.accent;
          ctx.stroke();
        }
        ctx.font = `${11 / scale}px Inter, sans-serif`;
        ctx.fillStyle = colors.text;
        ctx.fillText(node.label, (node.x ?? 0) + 8, (node.y ?? 0) + 3);
      }}
      onRenderFramePre={(ctx) => {
        // cluster hull: the convex hull of the agent and its same-cluster counterparties, padded by a round 28 px stroke
        const pts = graph.nodes.filter((n) => n.self || n.sameCluster).map((n) => [n.x ?? 0, n.y ?? 0] as const);
        if (pts.length < 2) return;
        const hull = convexHull(pts);
        ctx.save();
        ctx.beginPath();
        hull.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.closePath();
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.lineWidth = 28;
        ctx.strokeStyle = 'rgba(245,158,75,0.14)';
        ctx.fillStyle = 'rgba(245,158,75,0.14)';
        ctx.stroke();
        ctx.fill();
        ctx.restore();
      }}
    />
  );
}
