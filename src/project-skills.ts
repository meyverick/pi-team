import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Skills `pi-team` reconciles into every trusted project. */
export const MANAGED_SKILLS = [
  "team-coordination",
  "team-authoring",
  "team-staffing",
  "team-tasking",
] as const;

export type ManagedSkill = (typeof MANAGED_SKILLS)[number];

/** Marker written inside each managed skill directory. */
export const MANAGED_MARKER_FILE = ".pi-team-managed.json";

export type ManagedMarker = {
  readonly schema: 1;
  readonly name: string;
  readonly version: string;
  readonly sourceHash: string;
};

export type ReconcileOutcome =
  | "created"
  | "updated"
  | "unchanged"
  | "skipped-foreign"
  | "skipped-untrusted"
  | "skipped-missing-source";

export type SkillReconcileResult = {
  readonly skill: ManagedSkill;
  readonly outcome: ReconcileOutcome;
};

export type ReconcileResult = {
  readonly projectRoot: string;
  readonly skillsRoot: string;
  readonly results: readonly SkillReconcileResult[];
};

export type ReconcileOptions = {
  /** Session working directory; the repository root is derived from it. */
  readonly cwd: string;
  /** Project trust; untrusted projects receive no writes. */
  readonly trusted: boolean;
  /** Override the bundled skill source (tests, embedding). */
  readonly sourceRoot?: string;
  /** Override the installed package version (tests). */
  readonly version?: string;
  /** Warning sink; defaults to silence. */
  readonly warn?: (message: string) => void;
};

/**
 * Walk up from `moduleUrl` to the nearest directory containing `package.json`.
 * Works from `dist/index.js` and from `src/project-skills.ts`.
 */
export function resolvePackageRoot(moduleUrl: string = import.meta.url): string {
  let dir = dirname(fileURLToPath(moduleUrl));
  while (true) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`pi-team: could not find package.json above ${fileURLToPath(moduleUrl)}`);
    }
    dir = parent;
  }
}

/** Canonical source of the managed skill suite. */
export function resolveSkillsSourceRoot(moduleUrl: string = import.meta.url): string {
  return join(resolvePackageRoot(moduleUrl), "resources", "skills");
}

export function readPackageVersion(packageRoot: string = resolvePackageRoot()): string {
  const raw = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { version?: unknown };
  return typeof raw.version === "string" ? raw.version : "0.0.0";
}

/**
 * Nearest ancestor of `cwd` containing `.git` or `.agents`, falling back to `cwd`.
 * Matches Pi's skill discovery, which stops at the repository root.
 */
export function resolveProjectRoot(cwd: string): string {
  const start = resolve(cwd);
  let dir = start;
  while (true) {
    if (existsSync(join(dir, ".git")) || existsSync(join(dir, ".agents"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

function listFiles(root: string, base: string = root): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFiles(full, base));
    } else if (entry.isFile()) {
      files.push(relative(base, full).split(sep).join("/"));
    }
  }
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Deterministic hash over every relative path and file content in a skill tree. */
export function hashSkillTree(dir: string): string {
  const hash = createHash("sha256");
  for (const relativePath of listFiles(dir)) {
    hash.update(relativePath);
    hash.update("\0");
    hash.update(readFileSync(join(dir, relativePath)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function readManagedMarker(skillDir: string, expectedName: string): ManagedMarker | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(skillDir, MANAGED_MARKER_FILE), "utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.schema !== 1 || record.name !== expectedName) return undefined;
  if (typeof record.version !== "string" || typeof record.sourceHash !== "string") return undefined;
  return {
    schema: 1,
    name: expectedName,
    version: record.version,
    sourceHash: record.sourceHash,
  };
}

function replaceSkillDir(sourceDir: string, targetDir: string, marker: ManagedMarker): void {
  const parent = dirname(targetDir);
  mkdirSync(parent, { recursive: true });
  const suffix = `${process.pid}-${Date.now()}`;
  const name = basename(targetDir);
  const tempDir = join(parent, `.${name}.tmp-${suffix}`);
  const backupDir = join(parent, `.${name}.old-${suffix}`);

  rmSync(tempDir, { recursive: true, force: true });
  cpSync(sourceDir, tempDir, { recursive: true });
  writeFileSync(join(tempDir, MANAGED_MARKER_FILE), `${JSON.stringify(marker, null, 2)}\n`);

  let backedUp = false;
  try {
    if (existsSync(targetDir)) {
      renameSync(targetDir, backupDir);
      backedUp = true;
    }
    renameSync(tempDir, targetDir);
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    if (backedUp && !existsSync(targetDir)) renameSync(backupDir, targetDir);
    throw error;
  } finally {
    rmSync(backupDir, { recursive: true, force: true });
  }
}

/**
 * Reconcile the managed skill suite into `./.agents/skills/` of the project.
 * Owned directories are replaced wholesale; foreign directories are never touched.
 */
export function reconcileProjectSkills(options: ReconcileOptions): ReconcileResult {
  const projectRoot = resolveProjectRoot(options.cwd);
  const skillsRoot = join(projectRoot, ".agents", "skills");

  if (!options.trusted) {
    return {
      projectRoot,
      skillsRoot,
      results: MANAGED_SKILLS.map((skill) => ({ skill, outcome: "skipped-untrusted" as const })),
    };
  }

  const sourceRoot = options.sourceRoot ?? resolveSkillsSourceRoot();
  const version = options.version ?? readPackageVersion();
  const warn = options.warn ?? (() => {});
  const results: SkillReconcileResult[] = [];

  for (const skill of MANAGED_SKILLS) {
    const sourceDir = join(sourceRoot, skill);
    if (!existsSync(sourceDir)) {
      results.push({ skill, outcome: "skipped-missing-source" });
      continue;
    }

    const targetDir = join(skillsRoot, skill);
    const sourceHash = hashSkillTree(sourceDir);

    if (!existsSync(targetDir)) {
      replaceSkillDir(sourceDir, targetDir, { schema: 1, name: skill, version, sourceHash });
      results.push({ skill, outcome: "created" });
      continue;
    }

    const marker = readManagedMarker(targetDir, skill);
    if (!marker) {
      warn(`pi-team: ${targetDir} exists without a ${MANAGED_MARKER_FILE} marker; leaving it untouched`);
      results.push({ skill, outcome: "skipped-foreign" });
      continue;
    }

    if (marker.sourceHash === sourceHash && marker.version === version) {
      results.push({ skill, outcome: "unchanged" });
      continue;
    }

    replaceSkillDir(sourceDir, targetDir, { schema: 1, name: skill, version, sourceHash });
    results.push({ skill, outcome: "updated" });
  }

  return { projectRoot, skillsRoot, results };
}
