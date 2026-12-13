// Dependency-graph layout: one column per wave, stories stacked in each, edges as curves from a
// dependency's right edge to the dependent's left edge. Pure, so it is unit-tested.
import type { StoryCard } from "./types.ts";

export interface NodeBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  wave: number;
  critical: boolean;
}

export interface Edge {
  from: string;
  to: string;
  path: string;
  critical: boolean;
}

export interface GraphLayout {
  nodes: NodeBox[];
  edges: Edge[];
  width: number;
  height: number;
  waves: { x: number; label: string }[];
}

export const NODE_W = 184;
export const NODE_H = 56;
const COL_GAP = 64;
const ROW_GAP = 14;
const PAD = 16;
const HEADER = 28;

const TOP = PAD + HEADER;

function curve(x1: number, y1: number, x2: number, y2: number): string {
  const mid = (x1 + x2) / 2;
  return `M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`;
}

/** The y of the gap above row `k` (k = rows: below the last row). Gaps are free in every column. */
export const gapY = (k: number) => TOP + k * (NODE_H + ROW_GAP) - ROW_GAP / 2;

/**
 * An edge that skips waves: curve into the row gap nearest to its ends, run along it past the
 * columns in between (so it never passes behind a card), and curve out to the target.
 */
function lanePath(x1: number, y1: number, x2: number, y2: number, rows: number): string {
  let lane = gapY(0);
  for (let k = 0; k <= rows; k++)
    if (Math.abs(gapY(k) - (y1 + y2) / 2) < Math.abs(lane - (y1 + y2) / 2)) lane = gapY(k);
  const a = x1 + COL_GAP;
  const b = x2 - COL_GAP;
  return `${curve(x1, y1, a, lane)} L${b},${lane} ${curve(b, lane, x2, y2).replace(/^M[^ ]+ /, "")}`;
}

/**
 * Lays out `waves` (ids per wave, as the server computed them). Ids not in `stories` are skipped;
 * edges to stories outside the waves (earlier sprints) are left out.
 */
export function layoutGraph(waves: string[][], stories: StoryCard[], criticalPath: string[]): GraphLayout {
  const byId = new Map(stories.map((s) => [s.id, s]));
  const crit = new Set(criticalPath);
  const nodes: NodeBox[] = [];
  let tallest = 0;
  waves.forEach((wave, i) => {
    const ids = wave.filter((id) => byId.has(id));
    ids.forEach((id, j) => {
      nodes.push({
        id,
        x: PAD + i * (NODE_W + COL_GAP),
        y: PAD + HEADER + j * (NODE_H + ROW_GAP),
        w: NODE_W,
        h: NODE_H,
        wave: i,
        critical: crit.has(id),
      });
    });
    tallest = Math.max(tallest, ids.length);
  });
  const at = new Map(nodes.map((n) => [n.id, n]));
  const critEdges = new Set(criticalPath.slice(1).map((id, i) => `${criticalPath[i]}>${id}`));
  const edges: Edge[] = [];
  for (const n of nodes) {
    for (const dep of byId.get(n.id)?.depends_on ?? []) {
      const d = at.get(dep);
      if (!d) continue;
      const x1 = d.x + d.w;
      const y1 = d.y + d.h / 2;
      const x2 = n.x;
      const y2 = n.y + n.h / 2;
      edges.push({
        from: dep,
        to: n.id,
        path: n.wave - d.wave > 1 ? lanePath(x1, y1, x2, y2, tallest) : curve(x1, y1, x2, y2),
        critical: critEdges.has(`${dep}>${n.id}`),
      });
    }
  }
  return {
    nodes,
    edges,
    width: PAD * 2 + Math.max(1, waves.length) * (NODE_W + COL_GAP) - COL_GAP,
    height: PAD * 2 + HEADER + Math.max(1, tallest) * (NODE_H + ROW_GAP) - ROW_GAP,
    waves: waves.map((_, i) => ({ x: PAD + i * (NODE_W + COL_GAP), label: `Wave ${i + 1}` })),
  };
}
