// Static files for the dashboard. Client code is TypeScript under web/, served with its types
// stripped (node:module stripTypeScriptTypes), so there is no build step; Preact, htm and marked are
// served from node_modules under /vendor/ and mapped by the page's import map.
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import * as nodeModule from "node:module";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web");

const require = createRequire(import.meta.url);
/** A package's directory: up from its entry point (some packages do not export package.json). */
function pkgDir(name: string): string {
  let dir = dirname(require.resolve(name));
  while (!existsSync(join(dir, "package.json")) || !dir.endsWith(`${sep}${name}`)) {
    const up = dirname(dir);
    if (up === dir) throw new Error(`cannot find the ${name} package`);
    dir = up;
  }
  return dir;
}

/** /vendor/<name> → file in node_modules. */
export const VENDOR: Record<string, () => string> = {
  "preact.js": () => join(pkgDir("preact"), "dist", "preact.mjs"),
  "preact-hooks.js": () => join(pkgDir("preact"), "hooks", "dist", "hooks.mjs"),
  "htm.js": () => join(pkgDir("htm"), "dist", "htm.module.js"),
  "marked.js": () => join(pkgDir("marked"), "lib", "marked.esm.js"),
};

export const IMPORT_MAP = {
  imports: {
    preact: "/vendor/preact.js",
    "preact/hooks": "/vendor/preact-hooks.js",
    htm: "/vendor/htm.js",
    marked: "/vendor/marked.js",
  },
};

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".ts": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

type Strip = (code: string, opts?: { mode?: "strip" | "transform" }) => string;
const strip = (nodeModule as unknown as { stripTypeScriptTypes: Strip }).stripTypeScriptTypes;

// stripTypeScriptTypes is experimental in Node 26 and warns once per process; the warning is noise here.
let warningMuted = false;
function muteStripWarning(): void {
  if (warningMuted) return;
  warningMuted = true;
  const emit = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === "string" ? warning : warning.message;
    if (text.includes("stripTypeScriptTypes")) return;
    (emit as (w: string | Error, ...r: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;
}

const cache = new Map<string, { mtimeMs: number; body: string }>();

/** Type-stripped JavaScript for a web/*.ts file (cached by mtime). */
export function stripped(path: string): string {
  const mtimeMs = statSync(path).mtimeMs;
  const hit = cache.get(path);
  if (hit && hit.mtimeMs === mtimeMs) return hit.body;
  muteStripWarning();
  const body = strip(readFileSync(path, "utf8"), { mode: "strip" });
  cache.set(path, { mtimeMs, body });
  return body;
}

export interface StaticFile {
  type: string;
  body: string | Buffer;
}

/** Resolves a URL path to a static file, or undefined. Never leaves web/ or the vendor list. */
export function staticFile(urlPath: string): StaticFile | undefined {
  if (urlPath.startsWith("/vendor/")) {
    const f = VENDOR[urlPath.slice("/vendor/".length)];
    if (!f) return undefined;
    return { type: TYPES[".js"]!, body: readFileSync(f()) };
  }
  if (!urlPath.startsWith("/web/")) return undefined;
  const rel = normalize(decodeURIComponent(urlPath.slice("/web/".length)));
  if (rel.startsWith("..") || rel.includes(`${sep}..`)) return undefined;
  const path = join(WEB_DIR, rel);
  if (!path.startsWith(WEB_DIR + sep) || !existsSync(path) || !statSync(path).isFile()) return undefined;
  const ext = extname(path);
  const type = TYPES[ext];
  if (!type) return undefined;
  return { type, body: ext === ".ts" ? stripped(path) : readFileSync(path) };
}

/** The page shell: web/index.html with the import map and the per-server token filled in. */
export function indexHtml(token: string, readOnly: boolean, entry = "/web/main.ts"): string {
  return readFileSync(join(WEB_DIR, "index.html"), "utf8")
    .replace('src="/web/main.ts"', `src="${entry}"`)
    .replace("<!--IMPORTMAP-->", `<script type="importmap">${JSON.stringify(IMPORT_MAP)}</script>`)
    .replace("<!--CONFIG-->", `<script>window.MOZART = ${JSON.stringify({ token, readOnly })};</script>`);
}
