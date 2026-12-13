// Picks the provider for a project, and the git side of a remote (push, fetch, checks).
import type { ProjectConfig } from "../../config/project.ts";
import { git, gitTry } from "../git.ts";
import { execCli } from "./exec.ts";
import { GiteaProvider } from "./gitea.ts";
import { GitHubProvider } from "./github.ts";
import { GitLabProvider } from "./gitlab.ts";
import type { Exec, ForgeId, GitProvider, ProbeResult } from "./types.ts";

export const DEFAULT_CLI: Record<ForgeId, string> = { github: "gh", gitlab: "glab", gitea: "tea" };

/** The forge for a project, or undefined for a local one. */
export function createProvider(
  repo: string,
  cfg: ProjectConfig,
  exec: Exec = execCli,
): GitProvider | undefined {
  const id = cfg.git.provider;
  if (id === "local") return undefined;
  const bin = cfg.git.cli ?? DEFAULT_CLI[id];
  switch (id) {
    case "github":
      return new GitHubProvider(repo, exec, bin);
    case "gitlab":
      return new GitLabProvider(repo, exec, bin);
    case "gitea":
      return new GiteaProvider(repo, exec, bin, cfg.git.remote);
  }
}

export async function remoteUrl(repo: string, remote: string): Promise<string | undefined> {
  const r = await gitTry(repo, ["remote", "get-url", remote]);
  return r.ok ? r.stdout.trim() : undefined;
}

/**
 * Pushes `branch` to `remote`. With `expect` (the remote's sha Mozart last saw, or "" for "must not
 * exist yet") it force-pushes with that lease, so a rebased branch replaces Mozart's own push but
 * never someone else's.
 */
export async function pushBranch(
  repo: string,
  remote: string,
  branch: string,
  expect?: string,
): Promise<void> {
  const args = ["push", "--quiet", "--no-verify"];
  if (expect !== undefined) args.push(`--force-with-lease=refs/heads/${branch}:${expect}`);
  await git(repo, [...args, remote, `refs/heads/${branch}:refs/heads/${branch}`]);
}

/** The remote's sha for `branch`, or undefined if it has none. */
export async function remoteSha(repo: string, remote: string, branch: string): Promise<string | undefined> {
  const r = await gitTry(repo, ["ls-remote", "--heads", remote, `refs/heads/${branch}`]);
  return r.ok ? r.stdout.split(/\s/)[0] || undefined : undefined;
}

export async function deleteRemoteBranch(repo: string, remote: string, branch: string): Promise<void> {
  await gitTry(repo, ["push", "--quiet", "--no-verify", remote, "--delete", branch]);
}

export async function fetchBranch(repo: string, remote: string, branch: string): Promise<string> {
  await git(repo, ["fetch", "--quiet", remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
  return (await git(repo, ["rev-parse", `refs/remotes/${remote}/${branch}`])).trim();
}

export async function remoteHasBranch(repo: string, remote: string, branch: string): Promise<boolean> {
  const r = await gitTry(repo, ["ls-remote", "--exit-code", "--heads", remote, branch]);
  return r.ok;
}

export interface RemoteCheck {
  ok: boolean;
  provider: ProjectConfig["git"]["provider"];
  probe?: ProbeResult;
  lines: string[];
}

/**
 * `mozart remote check`: the CLI is installed and signed in, the remote exists, and the integration
 * branch is on it (pushed if missing). Mozart never creates the hosted repository itself.
 */
export async function checkRemote(
  repo: string,
  cfg: ProjectConfig,
  exec: Exec = execCli,
): Promise<RemoteCheck> {
  const g = cfg.git;
  const out: RemoteCheck = { ok: true, provider: g.provider, lines: [] };
  if (g.provider === "local") {
    out.lines.push(
      "git.provider is local: stories merge into the local integration branch; nothing to check.",
    );
    return out;
  }
  const provider = createProvider(repo, cfg, exec)!;
  const p = await provider.probe();
  out.probe = p;
  out.lines.push(
    `${p.bin}: ${p.installed ? `installed${p.version ? ` (${p.version})` : ""}` : "not installed"}, ${p.authenticated ? "signed in" : "not signed in"}${p.verified ? "" : " (adapter not verified against a real host)"}`,
  );
  for (const w of p.warnings) out.lines.push(`warning: ${w}`);
  for (const pr of p.problems) out.lines.push(`problem: ${pr}`);
  if (p.problems.length) out.ok = false;

  const url = await remoteUrl(repo, g.remote);
  if (!url) {
    out.ok = false;
    out.lines.push(
      `problem: no git remote named ${g.remote}: create the repository on the forge and \`git remote add ${g.remote} <url>\``,
    );
    return out;
  }
  out.lines.push(`remote ${g.remote}${p.repo ? `: ${p.repo}` : ""}`);
  if (!out.ok) return out;

  if (!(await remoteHasBranch(repo, g.remote, g.main_branch))) {
    await pushBranch(repo, g.remote, g.main_branch);
    out.lines.push(`pushed ${g.main_branch} (it was not on ${g.remote})`);
  }
  if (await remoteHasBranch(repo, g.remote, g.integration_branch)) {
    const remoteSha = await fetchBranch(repo, g.remote, g.integration_branch);
    const local = (await git(repo, ["rev-parse", `refs/heads/${g.integration_branch}`])).trim();
    if (remoteSha === local) out.lines.push(`${g.integration_branch} is on ${g.remote} and up to date`);
    else if ((await gitTry(repo, ["merge-base", "--is-ancestor", local, remoteSha])).ok)
      out.lines.push(
        `${g.integration_branch} on ${g.remote} is ahead of the local branch; \`mozart run\` fast-forwards it`,
      );
    else if ((await gitTry(repo, ["merge-base", "--is-ancestor", remoteSha, local])).ok) {
      await pushBranch(repo, g.remote, g.integration_branch);
      out.lines.push(`pushed ${g.integration_branch} (the local branch was ahead)`);
    } else {
      out.ok = false;
      out.lines.push(
        `problem: ${g.integration_branch} has diverged between here and ${g.remote}; reconcile it by hand`,
      );
    }
  } else {
    await pushBranch(repo, g.remote, g.integration_branch);
    out.lines.push(`pushed ${g.integration_branch} to ${g.remote}`);
  }
  // The promote PR (integration → main) conflicts if main has changes integration lacks, as when
  // `mozart init` commits .gitignore on main after the integration branch was cut (Phase 3 exit run).
  const ahead = (
    await gitTry(repo, [
      "rev-list",
      "--count",
      `refs/heads/${g.integration_branch}..refs/heads/${g.main_branch}`,
    ])
  ).stdout.trim();
  if (ahead && ahead !== "0")
    out.lines.push(
      `warning: ${g.main_branch} has ${ahead} commit(s) that ${g.integration_branch} lacks, so the promote PR may conflict: merge ${g.main_branch} into ${g.integration_branch} before the sprint`,
    );
  if (p.defaultBranch && p.defaultBranch !== g.main_branch)
    out.lines.push(
      `warning: the forge's default branch is ${p.defaultBranch}, git.main_branch is ${g.main_branch}`,
    );
  return out;
}
