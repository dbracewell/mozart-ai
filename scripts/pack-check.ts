// `npm run pack:check`: builds the package, packs it, installs the tarball in an empty folder, and
// runs what a user would: the CLI's help, `config`, the demo project, and `serve` on it, until the
// dashboard's page, its TypeScript, its vendored Preact and a fake-harness run (spawned from the
// compiled bin/) have all been seen. Nothing is published and no model is called.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "mozart-pack-"));
const run = (cmd: string, args: string[], cwd = work): string =>
  execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const step = (s: string): void => console.log(`- ${s}`);

try {
  run(process.execPath, [join(ROOT, "scripts", "build.ts")], ROOT);
  const tgz = run("npm", ["pack", join(ROOT, "dist"), "--pack-destination", work, "--silent"])
    .trim()
    .split("\n")
    .at(-1)!;
  step(`packed ${tgz}`);
  run("npm", ["init", "-y"]);
  run("npm", ["install", "--no-fund", "--no-audit", join(work, tgz)]);
  const bin = (name: string): string => join(work, "node_modules", ".bin", name);

  if (!run(bin("mozart"), ["--help"]).includes("Usage: mozart"))
    throw new Error("mozart --help printed no usage");
  step("mozart --help");
  const demo = join(work, "demo");
  run(bin("mozart-demo"), [demo]);
  step("mozart-demo");
  if (!run(bin("mozart"), ["config", "git.provider", "--cwd", demo]).startsWith("git.provider = local"))
    throw new Error("mozart config printed no setting");
  step("mozart config");
  run(bin("mozart"), ["approve", "sprint", "--cwd", demo]);
  step("mozart approve sprint");

  const serve = spawn(bin("mozart"), ["serve", "--cwd", demo, "--port", "0"], {
    cwd: work,
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const url = await new Promise<string>((ok, fail) => {
      let out = "";
      serve.stdout.on("data", (d: Buffer) => {
        out += d.toString();
        const m = /Mozart dashboard: (\S+)/.exec(out);
        if (m) ok(m[1]!.replace(/\/$/, ""));
      });
      serve.on("exit", (code) => fail(new Error(`mozart serve exited (${String(code)}): ${out}`)));
    });
    for (const path of ["/", "/web/main.ts", "/vendor/preact.js"]) {
      const res = await fetch(url + path);
      if (!res.ok) throw new Error(`GET ${path}: ${res.status}`);
    }
    step("mozart serve: page, web TypeScript and vendor files");
    const deadline = Date.now() + 60_000;
    for (;;) {
      const state = (await (await fetch(`${url}/api/state`)).json()) as { runs?: unknown[] };
      if (JSON.stringify(state).includes('"R-')) break;
      if (Date.now() > deadline) throw new Error("no agent run started within 60 s");
      await new Promise((r) => setTimeout(r, 1000));
    }
    step("mozart serve: the engine ran the fake harness");
  } finally {
    serve.kill("SIGINT");
    await new Promise((r) => setTimeout(r, 500));
    serve.kill("SIGKILL");
  }
  console.log("Package check passed.");
} finally {
  rmSync(work, { recursive: true, force: true });
}
