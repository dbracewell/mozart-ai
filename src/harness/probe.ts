import { execFile } from "node:child_process";

export interface ExecOut {
  ok: boolean;
  stdout: string;
  stderr: string;
  missing: boolean;
}

/** Runs a short-lived command for probing. Never throws. */
export function execProbe(command: string, args: string[], timeoutMs = 30_000): Promise<ExecOut> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      const missing = (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
      resolve({ ok: !err, stdout: String(stdout), stderr: String(stderr), missing });
    });
  });
}

export function firstVersion(text: string): string | undefined {
  return text.match(/\d+\.\d+\.\d+/)?.[0];
}

function cmp(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/** The version range an adapter was tested with: [min, below) where `below` is exclusive. */
export interface TestedRange {
  min: string;
  below: string;
}

/** A probe note when the installed version is outside the tested range, else undefined. */
export function versionNote(version: string | undefined, tested: TestedRange): string | undefined {
  if (!version) return "version unknown";
  if (cmp(version, tested.min) < 0 || cmp(version, tested.below) >= 0)
    return `version ${version} is outside the tested range ${tested.min} to <${tested.below}: run npm run test:contract before relying on it`;
  return undefined;
}
