// Named permission profiles (examples/team.default.yaml) and after-the-fact write enforcement.
import { matchesGlob } from "node:path";
import { changedPaths } from "../git/git.ts";
import type { PermissionProfile, ProfileName } from "./types.ts";

export const PROFILES: Record<ProfileName, PermissionProfile> = {
  planner: {
    name: "planner",
    writePaths: [
      ".mozart/product/**",
      ".mozart/design/**",
      ".mozart/backlog/**",
      ".mozart/reports/**",
      ".mozart/memory/project-brief.md",
    ],
    shell: "read_only",
  },
  engineer: { name: "engineer", writePaths: ["**"], shell: "build_test" },
  reviewer: {
    name: "reviewer",
    writePaths: ["test/**", "tests/**", "**/*.test.*", "**/*_test.*"],
    shell: "build_test",
  },
};

/** Files Mozart itself may leave in a worktree regardless of profile. */
const ALWAYS_ALLOWED = [".mozart-result.json"];

export function isAllowedWrite(profile: PermissionProfile, path: string): boolean {
  if (ALWAYS_ALLOWED.includes(path)) return true;
  return profile.writePaths.some((g) => matchesGlob(path, g));
}

/**
 * Paths changed in the worktree (vs. `base`, committed or not) that the profile does not allow.
 * Used for harnesses that cannot restrict writes precisely (docs/05, "Permission profiles").
 */
export async function writeViolations(
  cwd: string,
  profile: PermissionProfile,
  base = "HEAD",
): Promise<string[]> {
  const paths = await changedPaths(cwd, base);
  return paths.filter((p) => !isAllowedWrite(profile, p));
}
