import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MANAGED_MARKER_FILE,
  MANAGED_SKILLS,
  type ReconcileOptions,
  reconcileProjectSkills,
  resolveProjectRoot,
} from "../src/project-skills.ts";

let tempRoot: string;
let projectDir: string;
let sourceRoot: string;

function writeSkillSource(name: string, body: string): void {
  mkdirSync(join(sourceRoot, name), { recursive: true });
  writeFileSync(join(sourceRoot, name, "SKILL.md"), body);
}

function reconcile(overrides: Partial<ReconcileOptions> = {}) {
  return reconcileProjectSkills({
    cwd: projectDir,
    trusted: true,
    sourceRoot,
    version: "1.0.0",
    ...overrides,
  });
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "pi-team-skills-"));
  projectDir = join(tempRoot, "project");
  sourceRoot = join(tempRoot, "source");
  mkdirSync(join(projectDir, ".git"), { recursive: true });
  for (const skill of MANAGED_SKILLS) writeSkillSource(skill, `# ${skill}\n`);
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("reconcileProjectSkills", () => {
  test("creates the managed suite on first reconcile", () => {
    const result = reconcile();
    expect(result.projectRoot).toBe(projectDir);
    expect(result.results.every((entry) => entry.outcome === "created")).toBe(true);
    for (const skill of MANAGED_SKILLS) {
      const dir = join(projectDir, ".agents", "skills", skill);
      expect(existsSync(join(dir, "SKILL.md"))).toBe(true);
      expect(existsSync(join(dir, MANAGED_MARKER_FILE))).toBe(true);
    }
  });

  test("is idempotent when source hash and version match", () => {
    reconcile();
    const second = reconcile();
    expect(second.results.every((entry) => entry.outcome === "unchanged")).toBe(true);
  });

  test("rewrites owned directories to full parity on upgrade", () => {
    reconcile();
    const target = join(projectDir, ".agents", "skills", "team-authoring");
    writeFileSync(join(target, "user-extra.md"), "extra\n");
    writeFileSync(join(sourceRoot, "team-authoring", "SKILL.md"), "# updated\n");
    writeFileSync(join(sourceRoot, "team-authoring", "new-file.md"), "new\n");

    const result = reconcile({ version: "1.1.0" });
    expect(result.results.find((entry) => entry.skill === "team-authoring")?.outcome).toBe("updated");
    expect(existsSync(join(target, "user-extra.md"))).toBe(false);
    expect(existsSync(join(target, "new-file.md"))).toBe(true);
    expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe("# updated\n");
    const marker = JSON.parse(readFileSync(join(target, MANAGED_MARKER_FILE), "utf8")) as { version: string };
    expect(marker.version).toBe("1.1.0");
  });

  test("never touches a foreign same-name directory", () => {
    const foreign = join(projectDir, ".agents", "skills", "team-staffing");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "# mine\n");

    const warnings: string[] = [];
    const result = reconcile({ warn: (message) => warnings.push(message) });
    expect(result.results.find((entry) => entry.skill === "team-staffing")?.outcome).toBe("skipped-foreign");
    expect(readFileSync(join(foreign, "SKILL.md"), "utf8")).toBe("# mine\n");
    expect(existsSync(join(foreign, MANAGED_MARKER_FILE))).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("team-staffing");
  });

  test("restores a deleted managed skill", () => {
    reconcile();
    rmSync(join(projectDir, ".agents", "skills", "team-tasking"), { recursive: true });
    const result = reconcile();
    expect(result.results.find((entry) => entry.skill === "team-tasking")?.outcome).toBe("created");
  });

  test("resolves the repository root from a subdirectory session", () => {
    const nested = join(projectDir, "a", "b");
    mkdirSync(nested, { recursive: true });
    const result = reconcile({ cwd: nested });
    expect(result.projectRoot).toBe(projectDir);
    expect(existsSync(join(projectDir, ".agents", "skills", "team-coordination", "SKILL.md"))).toBe(true);
    expect(existsSync(join(nested, ".agents"))).toBe(false);
  });

  test("writes nothing when the project is untrusted", () => {
    const result = reconcile({ trusted: false });
    expect(result.results.every((entry) => entry.outcome === "skipped-untrusted")).toBe(true);
    expect(existsSync(join(projectDir, ".agents"))).toBe(false);
  });

  test("falls back to the working directory without a repository marker", () => {
    const standalone = join(tempRoot, "standalone");
    mkdirSync(standalone, { recursive: true });
    expect(resolveProjectRoot(standalone)).toBe(standalone);
  });
});
