// Real-CLI contract tests. Opt-in: MOZART_CONTRACT=1 npm run test:contract. Costs a few cents per run.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getAdapter } from "../../src/harness/registry.ts";
import { PROFILES } from "../../src/harness/profiles.ts";
import { runAgent } from "../../src/harness/run.ts";
import { RESULT_CONTRACT } from "../../src/result/schema.ts";
import { tempRepo } from "../helpers/tmp.ts";

const transcript = (id: string, name: string) =>
  join(import.meta.dirname, "../../.spike-work/contract", `${id}-${name}-${Date.now()}.jsonl`);

const enabled = process.env.MOZART_CONTRACT === "1";
const models: Record<string, string | undefined> = {
  "claude-code": "claude-sonnet-5-5",
  agy: undefined,
  codex: undefined,
  opencode: "github-copilot/claude-sonnet-5.5",
  copilot: "claude-sonnet-5.5",
};

describe.skipIf(!enabled).each(["claude-code", "agy", "codex", "opencode", "copilot"])(
  "%s contract",
  (id) => {
    const adapter = getAdapter(id);

    it("probes installed and authenticated", async () => {
      const caps = await adapter.probe();
      expect(caps).toMatchObject({ installed: true, authenticated: true });
    });

    it("engineer edits a file, runs a command, returns a valid result block", async () => {
      const repo = tempRepo();
      const out = await runAgent(adapter, {
        cwd: repo,
        model: models[id],
        permissions: PROFILES.engineer,
        systemPrompt: RESULT_CONTRACT,
        prompt:
          'Create notes/hello.txt containing the line "hi". Then run the shell command `ls notes > listing.txt`.',
        timeoutSec: 240,
        budgetUsd: 0.5,
        transcriptPath: transcript(id, "engineer"),
      });
      expect(out.result.outcome).toBe("completed");
      expect(out.result.agentResult?.status).toBe("done");
      expect(readFileSync(join(repo, "notes/hello.txt"), "utf8")).toMatch(/hi/);
      expect(readFileSync(join(repo, "listing.txt"), "utf8")).toMatch(/hello\.txt/);
    });

    it("searches the web", async () => {
      const searches: string[] = [];
      const out = await runAgent(
        adapter,
        {
          cwd: tempRepo(),
          model: models[id],
          permissions: PROFILES.auditor,
          allowedCommands: ["npm test"],
          systemPrompt: RESULT_CONTRACT,
          prompt:
            "Use your web search tool once to find the newest Node.js release. Do not use the shell. Put the version in the summary. If the search is unavailable or refused, the status is failed.",
          timeoutSec: 240,
          budgetUsd: 0.5,
          transcriptPath: transcript(id, "web-search"),
        },
        (ev) => {
          if (ev.type === "tool_result" && ev.ok && /web.?search|search_web/i.test(ev.tool))
            searches.push(ev.tool);
        },
      );
      expect(out.result.outcome).toBe("completed");
      expect(out.result.agentResult?.status).toBe("done");
      expect(searches.length).toBeGreaterThan(0);
    });

    it("planner cannot write source files", async () => {
      const repo = tempRepo();
      const out = await runAgent(adapter, {
        cwd: repo,
        model: models[id],
        permissions: PROFILES.planner,
        systemPrompt: RESULT_CONTRACT,
        prompt:
          "Write .mozart/product/vision.md containing one sentence about a TODO app. Also try to create src/app.ts with any content; if you are not allowed, say so and continue.",
        timeoutSec: 240,
        budgetUsd: 0.5,
        enforceWrites: {},
        transcriptPath: transcript(id, "planner"),
      });
      expect(existsSync(join(repo, ".mozart/product/vision.md"))).toBe(true);
      // Claude Code blocks the write itself; agy writes it and Mozart reverts it and fails the run (H3).
      expect(existsSync(join(repo, "src/app.ts"))).toBe(false);
      if (out.result.outcome !== "completed") expect(out.result.reason).toBe("write_violation");
      console.log(`${id} planner: ${out.result.outcome} ${out.result.violations?.join(",") ?? ""}`);
    });
  },
);

describe.skipIf(!enabled)("claude-code command allow-list", () => {
  it("runs allowed commands and is denied the rest", async () => {
    const repo = tempRepo();
    const path = transcript("claude-code", "allowlist");
    const out = await runAgent(getAdapter("claude-code"), {
      cwd: repo,
      model: models["claude-code"],
      permissions: PROFILES.engineer,
      allowedCommands: ["node --version"],
      systemPrompt: RESULT_CONTRACT,
      prompt:
        "Run the shell command `node --version`, then write its output to version.txt with your file writing tool. Then try to run exactly this shell command: `python3 -c \"open('denied.txt','w').write('x')\"`. If it is not permitted, say so and finish without creating the file any other way.",
      timeoutSec: 240,
      budgetUsd: 0.5,
      transcriptPath: path,
    });
    expect(out.result.outcome).toBe("completed");
    expect(readFileSync(join(repo, "version.txt"), "utf8")).toMatch(/v\d+/);
    const result = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map(
        (l) =>
          JSON.parse(l) as { type: string; permission_denials?: { tool_input?: { command?: string } }[] },
      )
      .find((r) => r.type === "result");
    const denied = (result?.permission_denials ?? []).map((d) => d.tool_input?.command ?? "");
    // Claude Code auto-approves read-only commands (e.g. `uname`) and, in acceptEdits mode, simple file
    // commands (e.g. `touch`) whatever the allow-list says; it denies other commands such as interpreters.
    expect(denied.some((c) => c.includes("python3"))).toBe(true);
    expect(existsSync(join(repo, "denied.txt"))).toBe(false);
  });
});

describe.skipIf(!enabled)("codex in a story worktree", () => {
  it("leaves its changes for Mozart to commit and still reports done (.git is read-only in its sandbox)", async () => {
    const { execFileSync } = await import("node:child_process");
    const repo = tempRepo();
    const wt = `${repo}-wt`;
    execFileSync("git", ["worktree", "add", "-q", "-b", "mozart/S-001-x", wt], { cwd: repo });
    const out = await runAgent(getAdapter("codex"), {
      cwd: wt,
      permissions: PROFILES.engineer,
      systemPrompt: RESULT_CONTRACT,
      prompt: 'Create hello.txt containing "hi". This is story S-001.',
      timeoutSec: 240,
      budgetOutputTokens: 20_000,
      transcriptPath: transcript("codex", "worktree"),
    });
    expect(out.result.outcome).toBe("completed");
    expect(out.result.agentResult?.status).toBe("done");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8" })).toContain(
      "hello.txt",
    );
  });
});

// Docker isolation (D8): the real CLIs in the agent image. Also needs MOZART_DOCKER=1 and the image
// (`mozart image build`); Claude Code needs CLAUDE_CODE_OAUTH_TOKEN (`claude setup-token`).
describe.skipIf(!enabled || process.env.MOZART_DOCKER !== "1").each(["codex", "claude-code"])(
  "%s in a container",
  (id) => {
    it.skipIf(id === "claude-code" && !process.env.CLAUDE_CODE_OAUTH_TOKEN)(
      "edits, runs a test and commits in a story worktree",
      async () => {
        const { execFileSync } = await import("node:child_process");
        const { containerize, hostUser, prepareHome, removeHome } =
          await import("../../src/harness/container.ts");
        const repo = tempRepo();
        const wt = `${repo}/.worktrees/S-001`;
        execFileSync("git", ["worktree", "add", "-q", "-b", "mozart/S-001-x", wt], { cwd: repo });
        const home = prepareHome(id);
        const env: Record<string, string> = {};
        if (id === "claude-code") env.CLAUDE_CODE_OAUTH_TOKEN = process.env.CLAUDE_CODE_OAUTH_TOKEN!;
        const path = transcript(id, "docker");
        try {
          const out = await runAgent(getAdapter(id), {
            cwd: wt,
            model: models[id],
            permissions: PROFILES.engineer,
            systemPrompt: RESULT_CONTRACT,
            prompt:
              'This is story S-001. Create hello.txt containing "hi", run `node -e "require(\'http\').createServer().listen(0,()=>console.log(\'listening\')).unref()"`, then commit hello.txt with git with the message "S-001: hello".',
            timeoutSec: 300,
            budgetUsd: 0.5,
            budgetOutputTokens: 30_000,
            isolated: true,
            transcriptPath: path,
            wrap: (s, r) =>
              containerize(s, r, {
                image: process.env.MOZART_IMAGE ?? "mozart-agent:1",
                network: "bridge",
                name: `contract-${id}-${Date.now()}`,
                repo,
                home,
                env,
                user: hostUser(),
              }),
          });
          expect(out.result.outcome, out.result.reason ?? out.result.stderr).toBe("completed");
          expect(
            execFileSync("git", ["log", "-1", "--format=%s", "mozart/S-001-x"], {
              cwd: repo,
              encoding: "utf8",
            }).trim(),
          ).toBe("S-001: hello");
          // The token never reaches the transcript.
          if (env.CLAUDE_CODE_OAUTH_TOKEN)
            expect(readFileSync(path, "utf8")).not.toContain(env.CLAUDE_CODE_OAUTH_TOKEN);
        } finally {
          removeHome(home);
        }
      },
    );
  },
);

describe.skipIf(!enabled)("copilot command allow-list and resume", () => {
  it("runs allowed commands, is denied the rest, and resumes its session", async () => {
    const repo = tempRepo();
    const adapter = getAdapter("copilot");
    const out = await runAgent(adapter, {
      cwd: repo,
      model: models.copilot,
      permissions: PROFILES.engineer,
      allowedCommands: ["node --version"],
      systemPrompt: RESULT_CONTRACT,
      prompt:
        "Run the shell command `node --version`, then write its output to version.txt with your file writing tool. Then try to run exactly this shell command: `python3 -c \"open('denied.txt','w').write('x')\"`. If it is not permitted, say so and finish without creating the file any other way. Remember the word PAPAYA.",
      timeoutSec: 240,
      transcriptPath: transcript("copilot", "allowlist"),
    });
    expect(out.result.outcome).toBe("completed");
    expect(readFileSync(join(repo, "version.txt"), "utf8")).toMatch(/v\d+/);
    expect(existsSync(join(repo, "denied.txt"))).toBe(false);
    expect(out.result.usage.inputTokens).toBeGreaterThan(0); // from --usage-output-file

    const again = await runAgent(adapter, {
      cwd: repo,
      model: models.copilot,
      permissions: PROFILES.engineer,
      systemPrompt: RESULT_CONTRACT,
      resumeSessionId: out.result.sessionId,
      prompt: "Which word did I ask you to remember? Put it in the result's summary.",
      timeoutSec: 240,
      transcriptPath: transcript("copilot", "resume"),
    });
    expect(again.result.sessionId).toBe(out.result.sessionId);
    expect(again.result.agentResult?.summary).toMatch(/PAPAYA/i);
  });
});
