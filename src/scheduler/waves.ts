// Backlog graph checks and wave computation (docs/04-workflow.md, "Design and Plan" step 4-5).

export interface GraphStory {
  id: string;
  depends_on?: string[];
  areas?: string[];
  /** Story points; 1 if missing. Used for the critical path. */
  estimate?: number;
}

export interface BacklogGraph {
  /** Topological levels: every story's dependencies are in earlier waves. Empty if there are errors. */
  waves: string[][];
  dangling: { story: string; missing: string }[];
  /** Story ids on a dependency cycle or blocked behind one. */
  cycle: string[];
  duplicates: string[];
  /** The longest dependency chain by points: the sprint cannot finish sooner than this. */
  criticalPath: string[];
  criticalPoints: number;
}

export function analyzeGraph(stories: GraphStory[]): BacklogGraph {
  const ids = new Set<string>();
  const duplicates: string[] = [];
  for (const s of stories) {
    if (ids.has(s.id)) duplicates.push(s.id);
    else ids.add(s.id);
  }
  const dangling = stories.flatMap((s) =>
    (s.depends_on ?? []).filter((d) => !ids.has(d)).map((missing) => ({ story: s.id, missing })),
  );

  const indegree = new Map<string, number>([...ids].map((id) => [id, 0]));
  const dependents = new Map<string, string[]>();
  for (const s of stories) {
    for (const d of new Set(s.depends_on ?? [])) {
      if (!ids.has(d)) continue;
      indegree.set(s.id, (indegree.get(s.id) ?? 0) + 1);
      dependents.set(d, [...(dependents.get(d) ?? []), s.id]);
    }
  }

  const waves: string[][] = [];
  let frontier = [...ids].filter((id) => indegree.get(id) === 0).sort();
  let placed = 0;
  while (frontier.length) {
    waves.push(frontier);
    placed += frontier.length;
    const next: string[] = [];
    for (const id of frontier) {
      for (const dep of dependents.get(id) ?? []) {
        const n = (indegree.get(dep) ?? 0) - 1;
        indegree.set(dep, n);
        if (n === 0) next.push(dep);
      }
    }
    frontier = next.sort();
  }
  const cycle = placed < ids.size ? [...ids].filter((id) => (indegree.get(id) ?? 0) > 0).sort() : [];
  const ok = !dangling.length && !cycle.length && !duplicates.length;
  const critical = ok ? criticalPath(stories, waves) : { path: [], points: 0 };
  return {
    waves: ok ? waves : [],
    dangling,
    cycle,
    duplicates,
    criticalPath: critical.path,
    criticalPoints: critical.points,
  };
}

/** Longest path through the DAG weighted by estimate, visiting stories in wave order. */
function criticalPath(stories: GraphStory[], waves: string[][]): { path: string[]; points: number } {
  const byId = new Map(stories.map((s) => [s.id, s]));
  const best = new Map<string, { points: number; prev?: string }>();
  for (const id of waves.flat()) {
    const s = byId.get(id)!;
    let prev: string | undefined;
    let base = 0;
    for (const d of s.depends_on ?? []) {
      const b = best.get(d)?.points ?? 0;
      if (b > base || (b === base && prev === undefined)) {
        base = b;
        prev = d;
      }
    }
    best.set(id, { points: base + (s.estimate ?? 1), prev });
  }
  let end: string | undefined;
  for (const [id, b] of best) if (!end || b.points > best.get(end)!.points) end = id;
  const path: string[] = [];
  for (let at = end; at; at = best.get(at)?.prev) path.unshift(at);
  return { path, points: end ? best.get(end)!.points : 0 };
}

/** All transitive dependencies of each story. */
function ancestors(stories: GraphStory[]): Map<string, Set<string>> {
  const byId = new Map(stories.map((s) => [s.id, s]));
  const memo = new Map<string, Set<string>>();
  const visit = (id: string, stack: Set<string>): Set<string> => {
    const hit = memo.get(id);
    if (hit) return hit;
    const out = new Set<string>();
    if (stack.has(id)) return out;
    stack.add(id);
    for (const d of byId.get(id)?.depends_on ?? []) {
      out.add(d);
      for (const a of visit(d, stack)) out.add(a);
    }
    stack.delete(id);
    memo.set(id, out);
    return out;
  };
  for (const s of stories) visit(s.id, new Set());
  return memo;
}

const overlaps = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);

/**
 * Pairs of stories that may touch the same files (overlapping `areas` prefixes) with no dependency
 * path between them: candidates for an ordering dependency (docs/04, conflict analysis).
 */
export function conflictRisks(stories: GraphStory[]): { a: string; b: string; areas: string[] }[] {
  const anc = ancestors(stories);
  const risks: { a: string; b: string; areas: string[] }[] = [];
  for (let i = 0; i < stories.length; i++) {
    for (let j = i + 1; j < stories.length; j++) {
      const a = stories[i]!;
      const b = stories[j]!;
      if (anc.get(a.id)?.has(b.id) || anc.get(b.id)?.has(a.id)) continue;
      const shared = (a.areas ?? []).filter((x) => (b.areas ?? []).some((y) => overlaps(x, y)));
      if (shared.length) risks.push({ a: a.id, b: b.id, areas: shared });
    }
  }
  return risks;
}
