// `mozart init`: creates the .mozart/ ledger and the integration branch (docs/04-workflow.md step 1).
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  loadProjectConfig,
  parseProjectConfig,
  projectConfigPath,
  renderProjectConfig,
  type ProjectConfig,
} from "./config/project.ts";
import { git, gitTry } from "./git/git.ts";
import { ensureIntegrationBranch } from "./git/worktree.ts";
import { atomicWrite, Ledger, LAYOUT } from "./ledger/ledger.ts";

/** D4: commit plan and memory, ignore the derived index, raw transcripts and the lock. */
export const GITIGNORE_ENTRIES = [
  ".worktrees/",
  ".mozart/index.sqlite*",
  ".mozart/runs/*/transcript.jsonl",
  ".mozart/runs/*/tmp/",
  ".mozart/lock",
  ".mozart/cache/",
  ".mozart-result.json",
];

export interface InitResult {
  created: boolean;
  config: ProjectConfig;
  notes: string[];
}

/** Guesses the test command from common project files. */
export function detectTestCommand(repo: string): string {
  const pkg = join(repo, "package.json");
  if (existsSync(pkg)) {
    try {
      const scripts = (JSON.parse(readFileSync(pkg, "utf8")) as { scripts?: Record<string, string> }).scripts;
      if (scripts?.test && !scripts.test.includes("no test specified")) return "npm test";
    } catch {
      // fall through
    }
  }
  if (existsSync(join(repo, "Cargo.toml"))) return "cargo test";
  if (existsSync(join(repo, "go.mod"))) return "go test ./...";
  if (existsSync(join(repo, "pyproject.toml")) || existsSync(join(repo, "pytest.ini"))) return "pytest -q";
  if (existsSync(join(repo, "Makefile")) && /^test:/m.test(readFileSync(join(repo, "Makefile"), "utf8")))
    return "make test";
  return "";
}

function ensureGitignore(repo: string): boolean {
  const p = join(repo, ".gitignore");
  const current = existsSync(p) ? readFileSync(p, "utf8") : "";
  const lines = new Set(current.split("\n").map((l) => l.trim()));
  const missing = GITIGNORE_ENTRIES.filter((e) => !lines.has(e));
  if (!missing.length) return false;
  const sep = current && !current.endsWith("\n") ? "\n" : "";
  writeFileSync(p, `${current}${sep}${current ? "\n" : ""}# Mozart\n${missing.join("\n")}\n`);
  return true;
}

/**
 * Brings the commit init just made on main into an existing integration branch, so the sprint's promote
 * PR (integration → main) does not conflict on it (Phase 3 exit run). Done in a temporary worktree; a
 * conflict is aborted and reported, never resolved here.
 */
async function mergeIntoIntegration(repo: string, main: string, integration: string): Promise<string> {
  if ((await gitTry(repo, ["merge-base", "--is-ancestor", main, integration])).ok)
    return `${integration} already contains ${main}`;
  const wt = mkdtempSync(join(tmpdir(), "mozart-init-"));
  rmSync(wt, { recursive: true, force: true });
  const added = await gitTry(repo, ["worktree", "add", "-q", wt, integration]);
  if (!added.ok)
    return `could not merge ${main} into ${integration} (${added.stderr.trim().split("\n")[0]}): merge it before the sprint`;
  try {
    const merged = await gitTry(wt, ["merge", "-q", "--no-edit", "--no-verify", main]);
    if (merged.ok)
      return `merged ${main} into ${integration}, so the promote PR includes the .gitignore change`;
    await gitTry(wt, ["merge", "--abort"]);
    return `merging ${main} into ${integration} conflicts: merge it by hand before the sprint, or the promote PR will conflict`;
  } finally {
    await gitTry(repo, ["worktree", "remove", "--force", wt]);
  }
}

export async function initProject(
  repo: string,
  opts: {
    testCommand?: string;
    provider?: ProjectConfig["git"]["provider"];
    tracker?: ProjectConfig["tracker"]["provider"];
  } = {},
): Promise<InitResult> {
  const notes: string[] = [];
  if (!(await gitTry(repo, ["rev-parse", "--git-dir"])).ok)
    throw new Error(`${repo} is not a git repository (run \`git init\` first)`);

  const ignoreChanged = ensureGitignore(repo);
  const hasCommit = (await gitTry(repo, ["rev-parse", "--verify", "--quiet", "HEAD"])).ok;
  if (!hasCommit) {
    await git(repo, ["add", ".gitignore"]);
    await git(repo, ["commit", "-q", "--no-verify", "-m", "Initial commit (mozart init)"]);
    notes.push("the repository had no commits: committed .gitignore as the initial commit");
  } else if (ignoreChanged) {
    // Committed so the integration branch, and every story worktree cut from it, ignores them too.
    await git(repo, ["add", ".gitignore"]);
    await git(repo, [
      "commit",
      "-q",
      "--no-verify",
      "-m",
      "Ignore Mozart's local files (mozart init)",
      "--",
      ".gitignore",
    ]);
    notes.push("added Mozart entries to .gitignore and committed it");
  }
  const head = (await gitTry(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim() || "main";

  const ledger = new Ledger(repo);
  const existed = ledger.exists();
  let config: ProjectConfig;
  if (existed) {
    config = loadProjectConfig(repo);
    const set: string[] = [];
    if (opts.provider && opts.provider !== config.git.provider) {
      config.git.provider = opts.provider;
      set.push(`git.provider to ${opts.provider}`);
    }
    if (opts.tracker && opts.tracker !== config.tracker.provider) {
      config.tracker.provider = opts.tracker;
      set.push(`tracker.provider to ${opts.tracker}`);
    }
    if (set.length) {
      atomicWrite(projectConfigPath(repo), renderProjectConfig(config));
      notes.push(`set ${set.join(" and ")} in .mozart/project.yaml`);
    } else notes.push(".mozart/project.yaml already exists: left unchanged");
  } else {
    const test = opts.testCommand ?? detectTestCommand(repo);
    if (!test) notes.push("no test command detected: set commands.test in .mozart/project.yaml");
    config = parseProjectConfig({
      project: basename(repo),
      git: { main_branch: head, provider: opts.provider ?? "local" },
      tracker: { provider: opts.tracker ?? "local" },
      commands: { test },
    });
    ledger.ensureLayout();
    atomicWrite(projectConfigPath(repo), renderProjectConfig(config));
    ledger.appendEvent("project.initialized", { data: { project: config.project, main: head } });
  }
  ledger.ensureLayout();
  if (!existsSync(ledger.path(LAYOUT.brief)))
    ledger.writeText(
      LAYOUT.brief,
      "# Project brief\n\n(The Program Manager fills this in after the interview.)\n",
    );

  const integration = config.git.integration_branch;
  const hadIntegration = (
    await gitTry(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${integration}`])
  ).ok;
  await ensureIntegrationBranch(repo, integration, config.git.main_branch);
  if (hadIntegration && ignoreChanged && head === config.git.main_branch)
    notes.push(await mergeIntoIntegration(repo, head, integration));
  return { created: !existed, config, notes };
}
