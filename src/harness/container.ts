// Docker isolation per run (D8, docs/02-architecture.md "Execution"): an adapter's command runs in
// `docker run` instead of on the host. The container sees the story's worktree, the repository's .git
// (a worktree's commits land there), the run directory, the ledger and Mozart read-only, and a home of
// its own. Mounts keep their host paths, so every path in the prompt, the MCP config and the transcript
// means the same inside and out. Write enforcement and the merge queue stay on the host.
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { filterEnv, type SpawnSpec } from "./process.ts";
import type { RunRequest } from "./types.ts";

const run = promisify(execFile);

/** Where the per-run home is mounted (the image's HOME). */
export const CONTAINER_HOME = "/home/mozart";
/** Mozart's own directory: the memory MCP server runs from it. */
export const MOZART_DIR = fileURLToPath(new URL("../../", import.meta.url));

/** Host variables that describe the host and would be wrong inside the container. */
const HOST_ONLY = /^(PATH|HOME|SHELL|USER|LOGNAME|TMPDIR|XDG_.*|DOCKER_.*)$/;

export interface ContainerOptions {
  image: string;
  network: string;
  /** Unique per run: the container's name is mozart-<name>. */
  name: string;
  /** The project's main repository (its .mozart is mounted read-only). */
  repo: string;
  /** The per-run home (host directory), mounted at CONTAINER_HOME. */
  home: string;
  /** Extra variables for the container (names go in argv, values only in the docker CLI's env). */
  env?: Record<string, string>;
  /** The host user, so files written in the worktree belong to it. */
  user?: string;
}

/**
 * The repository's git directory when `cwd` is a linked worktree (`.git` is a file): commits write
 * there, outside the worktree, so it is mounted too.
 */
export function worktreeGitDir(cwd: string): string | undefined {
  const dotGit = join(cwd, ".git");
  if (!existsSync(dotGit) || statSync(dotGit).isDirectory()) return undefined;
  const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
  if (!m) return undefined;
  const gitdir = resolve(cwd, m[1]!.trim()); // <repo>/.git/worktrees/<name>
  const common = join(gitdir, "commondir");
  return existsSync(common) ? resolve(gitdir, readFileSync(common, "utf8").trim()) : dirname(dirname(gitdir));
}

/** The container's name for a run. */
export const containerName = (name: string) => `mozart-${name}`;

/**
 * Wraps an adapter's spawn spec in `docker run`. Values never go in argv: `-e NAME` makes docker read
 * NAME from its own environment, which spawnRun builds from the adapter's allow-list and req.env.
 */
export function containerize(
  spec: SpawnSpec,
  req: RunRequest,
  o: ContainerOptions,
): { spec: SpawnSpec; req: RunRequest } {
  const vol = (host: string, mode: "rw" | "ro" = "rw") => ["-v", `${host}:${host}:${mode}`];
  const mounts: string[] = [...vol(req.cwd)];
  const gitDir = worktreeGitDir(req.cwd);
  if (gitDir && !gitDir.startsWith(`${req.cwd}/`)) mounts.push(...vol(gitDir));
  const ledger = join(o.repo, ".mozart");
  if (existsSync(ledger) && !req.cwd.startsWith(`${ledger}/`)) mounts.push(...vol(ledger, "ro"));
  // The run directory (transcript, MCP config, scratch TMPDIR) is inside the ledger: rw over the ro mount.
  if (req.transcriptPath) mounts.push(...vol(dirname(req.transcriptPath)));
  if (req.env?.TMPDIR && !req.env.TMPDIR.startsWith(`${dirname(req.transcriptPath ?? "/nonexistent")}/`))
    mounts.push(...vol(req.env.TMPDIR));
  mounts.push(...vol(MOZART_DIR.replace(/\/$/, ""), "ro"));
  mounts.push("-v", `${o.home}:${CONTAINER_HOME}:rw`);

  const env = { ...req.env, ...o.env };
  const passed = Object.keys(filterEnv(process.env, spec.envAllowPrefixes, env)).filter(
    (k) => !HOST_ONLY.test(k) || (k === "TMPDIR" && !!env.TMPDIR),
  );
  const args = [
    "run",
    "--rm",
    "-i",
    "--init",
    "--name",
    containerName(o.name),
    "--network",
    o.network,
    ...(o.user ? ["--user", o.user] : []),
    "-w",
    req.cwd,
    "-e",
    `HOME=${CONTAINER_HOME}`,
    // The host's TMPDIR is not mounted; a run's own scratch TMPDIR (req.env) is.
    ...(env.TMPDIR ? [] : ["-e", "TMPDIR=/tmp"]),
    ...mounts,
    ...passed.sort().flatMap((k) => ["-e", k]),
    o.image,
    spec.command,
    ...spec.args,
  ];
  const name = containerName(o.name);
  return {
    spec: {
      ...spec,
      command: "docker",
      args,
      envAllowPrefixes: [...spec.envAllowPrefixes, "DOCKER_", ...Object.keys(o.env ?? {})],
      // Killing the docker client does not stop the container.
      onStop: () => {
        execFile("docker", ["rm", "-f", name], () => {});
        spec.onStop?.();
      },
    },
    req: { ...req, env },
  };
}

/** The host user and group for `docker run --user` (undefined on Windows). */
export function hostUser(): string | undefined {
  return typeof process.getuid === "function" ? `${process.getuid()}:${process.getgid!()}` : undefined;
}

/**
 * A fresh home for one run with the sign-in files its harness needs (Codex: auth.json). Deleted by
 * the caller after the run. It lives outside the ledger, so a crash leaves no copy there, and under
 * $HOME (~/.cache/mozart/homes), because Docker VMs share $HOME with containers but not always the OS
 * temp directory (Colima mounts only $HOME; macOS's /var/folders is invisible to it).
 */
export function prepareHome(harness: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = env.MOZART_HOMES ?? join(homedir(), ".cache", "mozart", "homes");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const home = mkdtempSync(join(base, "run-"));
  if (harness === "codex") {
    const src = join(env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
    if (existsSync(src)) {
      mkdirSync(join(home, ".codex"), { recursive: true, mode: 0o700 });
      copyFileSync(src, join(home, ".codex", "auth.json"));
    }
  }
  return home;
}

export function removeHome(home: string): void {
  rmSync(home, { recursive: true, force: true });
}

/** Where Mozart looks for the Claude token when the project names no file: its config folder. */
export function defaultClaudeTokenFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.MOZART_CONFIG_DIR ?? join(homedir(), ".config", "mozart"), "claude-token");
}

/**
 * The Claude Code token for containers (`claude setup-token`): from an env var, else from the
 * project's `claude_token_file`, else from `claude-token` in Mozart's config folder.
 */
export function claudeToken(
  cfg: { claude_token_env: string; claude_token_file?: string },
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const v = env[cfg.claude_token_env]?.trim();
  if (v) return v;
  const f = cfg.claude_token_file
    ? cfg.claude_token_file.replace(/^~(?=\/)/, homedir())
    : defaultClaudeTokenFile(env);
  if (existsSync(f)) return readFileSync(f, "utf8").trim() || undefined;
  return undefined;
}

export interface DockerStatus {
  ok: boolean;
  /** Why runs cannot start in a container, when !ok. */
  reason?: string;
  server?: string;
}

/** Is the daemon up and the image there? Never throws. */
export async function dockerStatus(image: string): Promise<DockerStatus> {
  try {
    const { stdout } = await run("docker", ["version", "--format", "{{.Server.Version}}"], {
      timeout: 15_000,
    });
    const server = stdout.trim();
    try {
      await run("docker", ["image", "inspect", "--format", "{{.Id}}", image], { timeout: 15_000 });
    } catch {
      return { ok: false, server, reason: `image ${image} not found: run \`mozart image build\`` };
    }
    return { ok: true, server };
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { stderr?: string };
    if (err.code === "ENOENT") return { ok: false, reason: "docker is not installed" };
    return {
      ok: false,
      reason: `the Docker daemon is not reachable: ${(err.stderr ?? err.message).trim().split("\n")[0]}`,
    };
  }
}
