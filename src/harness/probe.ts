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
