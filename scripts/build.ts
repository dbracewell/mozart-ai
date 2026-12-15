// `npm run build`: the npm package in dist/. Node does not strip types under node_modules, so the
// published package is compiled JavaScript (tsconfig.build.json rewrites the .ts imports to .js).
// The layout mirrors the repository, so the paths the code finds from import.meta.url
// (../../prompts, ../../config, ../../web) hold in both. web/ stays TypeScript: the dashboard
// server strips its types itself when it serves a file. Publish with `npm publish ./dist`.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");

const ASSETS = ["prompts", "config", "web", "examples", "README.md", "GUIDE.md", "LICENSE"].filter((a) =>
  existsSync(join(ROOT, a)),
);
/** What the published package.json keeps from the repository's. */
const KEEP = [
  "name",
  "version",
  "description",
  "type",
  "engines",
  "license",
  "keywords",
  "repository",
  "dependencies",
];

if (existsSync(DIST)) rmSync(DIST, { recursive: true });
mkdirSync(DIST);

execFileSync(
  process.execPath,
  [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"],
  {
    cwd: ROOT,
    stdio: "inherit",
  },
);

for (const a of ASSETS) cpSync(join(ROOT, a), join(DIST, a), { recursive: true });
// web/'s tsconfig is for the typecheck only.
rmSync(join(DIST, "web", "tsconfig.json"), { force: true });

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<string, unknown>;
const out: Record<string, unknown> = {};
for (const k of KEEP) if (pkg[k] !== undefined) out[k] = pkg[k];
out.bin = Object.fromEntries(
  Object.entries(pkg.bin as Record<string, string>).map(([name, path]) => [
    name,
    path.replace(/\.ts$/, ".js"),
  ]),
);
out.files = ["src", "bin", ...ASSETS];
writeFileSync(join(DIST, "package.json"), `${JSON.stringify(out, null, 2)}\n`);

console.log(
  `Built ${String(out.name)}@${String(out.version)} in dist/. Check it with \`npm run pack:check\`.`,
);
