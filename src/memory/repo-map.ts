// The repo map (docs/08-shared-memory.md, E18): every tracked file on the integration branch with its
// size, first comment line and exported symbols, so agents know where things are without reading the
// whole tree. Derived: cached in .mozart/cache/repo-map.json, keyed by the integration head, never
// committed.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname } from "node:path";
import { git, gitTry } from "../git/git.ts";
import { globMatch } from "../harness/profiles.ts";
import type { Ledger } from "../ledger/ledger.ts";

export interface MapFile {
  path: string;
  bytes: number;
  /** The file's first comment line, if it starts with one. */
  about?: string;
  /** Exported (JS/TS) or top-level (Python, Go) symbols. */
  symbols: string[];
}

export interface RepoMap {
  head: string;
  files: MapFile[];
}

export const REPO_MAP_CACHE = "cache/repo-map.json";
const MAX_FILE = 200_000;
const MAX_SYMBOLS = 12;

const SYMBOL_RES: Record<string, RegExp[]> = {
  js: [
    /^export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm,
    /^export\s+default\s+(?!function|class|async)([A-Za-z_$][\w$]*)/gm,
    /^module\.exports\.([A-Za-z_$][\w$]*)\s*=/gm,
  ],
  py: [/^(?:async\s+)?def\s+([A-Za-z_]\w*)/gm, /^class\s+([A-Za-z_]\w*)/gm],
  go: [/^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)/gm, /^type\s+([A-Z]\w*)/gm],
};
const LANG: Record<string, keyof typeof SYMBOL_RES> = {
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".ts": "js",
  ".tsx": "js",
  ".jsx": "js",
  ".mts": "js",
  ".py": "py",
  ".go": "go",
};

/** Exported or top-level symbols of a source file, in order, without duplicates. */
export function symbolsOf(path: string, text: string): string[] {
  const lang = LANG[extname(path)];
  if (!lang) return [];
  const found: { at: number; name: string }[] = [];
  for (const re of SYMBOL_RES[lang]!)
    for (const m of text.matchAll(re)) found.push({ at: m.index, name: m[1]! });
  return [...new Set(found.sort((a, b) => a.at - b.at).map((f) => f.name))].slice(0, MAX_SYMBOLS);
}

/** The first line of a leading comment (after a shebang), trimmed to one sentence. */
export function aboutOf(text: string): string | undefined {
  const lines = text.split("\n").slice(0, 12);
  let i = lines[0]?.startsWith("#!") ? 1 : 0;
  while (i < lines.length && !lines[i]!.trim()) i++;
  const line = lines[i]?.trim() ?? "";
  const m = /^(?:\/\/+|#+|\/\*+|\*|"""|''')\s*(.*?)\s*(?:\*\/|"""|''')?$/.exec(line);
  const t = m?.[1]?.trim();
  if (!t || /^(eslint|@ts-|prettier|type:|coding[:=]|-\*-|!)/i.test(t)) return undefined;
  return t.length > 140 ? `${t.slice(0, 137)}...` : t;
}

/** Builds the map of `ref` (a branch or commit) from git's objects, without a checkout. */
export async function buildRepoMap(repo: string, ref: string): Promise<RepoMap> {
  const head = (await git(repo, ["rev-parse", ref])).trim();
  const tree = await git(repo, ["ls-tree", "-r", "-l", "--full-tree", head]);
  const files: MapFile[] = [];
  for (const line of tree.split("\n")) {
    const m = /^\d+ blob ([0-9a-f]+)\s+(\d+)\t(.+)$/.exec(line);
    if (!m) continue;
    const [, blob, size, path] = m;
    if (/^\.(mozart|worktrees)\//.test(path!)) continue;
    const bytes = Number(size);
    const f: MapFile = { path: path!, bytes, symbols: [] };
    if (bytes <= MAX_FILE && (LANG[extname(path!)] || /\.(sh|rb|rs|java|md)$/.test(path!))) {
      const text = (await gitTry(repo, ["cat-file", "-p", blob!])).stdout;
      f.about = /\.md$/.test(path!) ? /^#\s+(.+)$/m.exec(text)?.[1]?.trim() : aboutOf(text);
      f.symbols = symbolsOf(path!, text);
    }
    files.push(f);
  }
  return { head, files };
}

/** The map of the integration branch, from the cache when its head has not moved. */
export async function repoMap(ledger: Ledger, ref: string): Promise<RepoMap | undefined> {
  const head = (await gitTry(ledger.repo, ["rev-parse", "--verify", "--quiet", ref])).stdout.trim();
  if (!head) return undefined;
  const cache = ledger.path(REPO_MAP_CACHE);
  try {
    const cached = JSON.parse(readFileSync(cache, "utf8")) as RepoMap;
    if (cached.head === head) return cached;
  } catch {
    // no cache yet, or an unreadable one: rebuild
  }
  const map = await buildRepoMap(ledger.repo, head);
  mkdirSync(dirname(cache), { recursive: true });
  writeFileSync(cache, JSON.stringify(map));
  return map;
}

/** The cached map, without git: what the (synchronous) broker reads. */
export function cachedRepoMap(ledger: Ledger): RepoMap | undefined {
  try {
    return JSON.parse(readFileSync(ledger.path(REPO_MAP_CACHE), "utf8")) as RepoMap;
  } catch {
    return undefined;
  }
}

function fileLine(f: MapFile): string {
  const parts = [f.path];
  if (f.about) parts.push(`— ${f.about}`);
  if (f.symbols.length) parts.push(`[${f.symbols.join(", ")}]`);
  return `- ${parts.join(" ")}`;
}

/** Directories with their file counts, one line each. */
export function outline(map: RepoMap): string {
  const dirs = new Map<string, number>();
  for (const f of map.files) {
    const d = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/") + 1) : "./";
    dirs.set(d, (dirs.get(d) ?? 0) + 1);
  }
  return [...dirs]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([d, n]) => `${d} (${n})`)
    .join(", ");
}

/**
 * The map as prompt text: entries under `areas` first (glob or path prefix), then the rest while they fit
 * in `max` characters, then the directory outline for what did not.
 */
export function renderRepoMap(map: RepoMap, areas: string[], max: number): string {
  const inArea = (p: string) =>
    areas.some((a) =>
      /[*?[]/.test(a) ? globMatch(p, a) : p === a || p.startsWith(a.endsWith("/") ? a : `${a}/`),
    );
  const first = areas.length ? map.files.filter((f) => inArea(f.path)) : [];
  const rest = map.files.filter((f) => !first.includes(f));
  const lines: string[] = [];
  let used = 0;
  let left = 0;
  for (const f of [...first, ...rest]) {
    const l = fileLine(f);
    if (used + l.length + 1 > max - 400) {
      left++;
      continue;
    }
    lines.push(l);
    used += l.length + 1;
  }
  if (left) lines.push(`- ... ${left} more files. Directories: ${outline(map)}`);
  return lines.join("\n");
}
