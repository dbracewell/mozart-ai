// The default Exec: execFile, no shell, a timeout, the caller's environment (the CLIs read their own
// credentials from it or from their config files; Mozart never reads or stores tokens).
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ForgeError, type Exec, type ExecResult } from "./types.ts";

export const execCli: Exec = (bin, argv, opts) =>
  new Promise((resolve) => {
    execFile(
      bin,
      argv,
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? 120_000,
        maxBuffer: 32 * 1024 * 1024,
        // gh and glab page and colour output on a TTY; keep it plain.
        env: { ...process.env, GH_PAGER: "", PAGER: "cat", NO_COLOR: "1", GH_PROMPT_DISABLED: "1" },
      },
      (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout, stderr });
        const e = err as NodeJS.ErrnoException & { code?: number | string };
        if (e.code === "ENOENT") return resolve({ code: 127, stdout: "", stderr: `${bin}: not found` });
        resolve({ code: typeof e.code === "number" ? e.code : 1, stdout, stderr: stderr || e.message });
      },
    );
  });

/** Runs and throws a ForgeError on a non-zero exit. */
export async function run(exec: Exec, bin: string, argv: string[], cwd: string): Promise<string> {
  const res: ExecResult = await exec(bin, argv, { cwd });
  if (res.code !== 0) throw new ForgeError(bin, argv, res);
  return res.stdout;
}

/** Writes `text` to a temporary file for `--body-file`, calls `fn`, and removes it. */
export async function withBodyFile<T>(text: string, fn: (path: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "mozart-body-"));
  try {
    const p = join(dir, "body.md");
    writeFileSync(p, text);
    return await fn(p);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
