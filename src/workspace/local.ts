import {
  closeSync, existsSync, fchmodSync, fsyncSync, openSync, readdirSync, readFileSync, realpathSync, renameSync,
  statSync, unlinkSync, writeFileSync, type Dirent,
} from "node:fs";
import path from "node:path";
import type { WorkflowInput } from "../engine/analyze.js";
import { isRepoSlug, isWorkflowPath, type RepoSlug } from "../types.js";

export interface LocalWorkspace {
  readonly workflows: readonly WorkflowInput[];
  readonly repoFiles: ReadonlySet<string>;
}

const SKIPPED_DIRS = new Set([
  ".git", "node_modules", "dist", ".next", "target", "build", "coverage", "__pycache__", ".venv",
]);
// The rules look for manifests and lockfiles, which sit near the root. Each directory read costs a
// syscall round trip, so these bounds keep `--offline` instant in huge checkouts. The walk is
// breadth-first, so a bound drops the deepest paths, and a missing lockfile only suppresses a finding.
const MAX_SCAN_DEPTH = 6;
const MAX_SCAN_DIRS = 256;
const MAX_SCAN_ENTRIES = 20_000;

const REMOTE_URL_PATTERNS = [
  /^(?:https?|ssh|git\+ssh):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/([^/]+\/[^/]+?)(?:\.git)?\/*$/i,
  /^(?:[^@/:]+@)?github\.com:\/?([^/]+\/[^/]+?)(?:\.git)?\/*$/i,
];

export function parseGitHubRemoteUrl(url: string): RepoSlug | undefined {
  const trimmed = url.trim();
  for (const pattern of REMOTE_URL_PATTERNS) {
    const slug = pattern.exec(trimmed)?.[1];
    if (slug !== undefined) return isRepoSlug(slug) ? slug : undefined;
  }
  return undefined;
}

function readOptional(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** A worktree or submodule has a `.git` file pointing at its git dir; worktrees share the main repo's config. */
function gitConfigPath(cwd: string): string | undefined {
  const dotGit = path.join(cwd, ".git");
  let isDirectory: boolean;
  try {
    isDirectory = statSync(dotGit).isDirectory();
  } catch {
    return undefined;
  }
  if (isDirectory) return path.join(dotGit, "config");
  const gitDir = /^gitdir:\s*(.+?)\s*$/m.exec(readOptional(dotGit) ?? "")?.[1];
  if (gitDir === undefined) return undefined;
  const resolvedGitDir = path.resolve(cwd, gitDir);
  const commonDir = readOptional(path.join(resolvedGitDir, "commondir"))?.trim();
  return path.join(commonDir ? path.resolve(resolvedGitDir, commonDir) : resolvedGitDir, "config");
}

function originUrl(config: string): string | undefined {
  let inOrigin = false;
  for (const line of config.split(/\r?\n/)) {
    const section = /^\s*\[\s*([\w.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
    if (section) {
      const name = section[1]?.toLowerCase();
      inOrigin = (name === "remote" && section[2] === "origin") || (name === "remote.origin" && section[2] === undefined);
      continue;
    }
    const value = inOrigin ? /^\s*url\s*=\s*(.*)$/i.exec(line)?.[1] : undefined;
    if (value !== undefined) return value.replace(/\s+[#;].*$/, "").trim().replace(/^"(.*)"$/, "$1");
  }
  return undefined;
}

/** Reads `.git/config` directly rather than spawning `git`, which keeps startup fast. */
export function detectLocalGitHubRepo(cwd: string): RepoSlug | undefined {
  const configPath = gitConfigPath(cwd);
  const config = configPath === undefined ? undefined : readOptional(configPath);
  const url = config === undefined ? undefined : originUrl(config);
  return url === undefined ? undefined : parseGitHubRemoteUrl(url);
}

function readDirectory(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return [];
    throw error;
  }
}

/** Relative POSIX paths of files and symlinks, as in a git tree. Directory symlinks are not followed. */
function scanRepoFiles(root: string): Set<string> {
  const files = new Set<string>();
  let level = [""];
  let dirs = 0;
  let entriesSeen = 0;
  for (let depth = 0; depth <= MAX_SCAN_DEPTH && level.length; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      if (dirs >= MAX_SCAN_DIRS || entriesSeen >= MAX_SCAN_ENTRIES) return files;
      dirs++;
      let entries: Dirent[];
      try {
        entries = readdirSync(path.join(root, dir), { withFileTypes: true });
      } catch {
        // An unreadable directory only hides lockfiles; the scan is best-effort.
        continue;
      }
      entriesSeen += entries.length;
      for (const entry of entries) {
        const relative = dir ? `${dir}/${entry.name}` : entry.name;
        if (!entry.isDirectory()) files.add(relative);
        else if (!SKIPPED_DIRS.has(entry.name)) next.push(relative);
      }
    }
    // Directory order decides where a bound cuts, so sort it for a deterministic result.
    level = next.sort();
  }
  return files;
}

function isFile(file: string, entry: Dirent) {
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

export function readLocalWorkspace(cwd: string): LocalWorkspace {
  const workflowDir = path.join(cwd, ".github", "workflows");
  const workflows = readDirectory(workflowDir)
    .filter(entry => isFile(path.join(workflowDir, entry.name), entry))
    .map(entry => `.github/workflows/${entry.name}`)
    .filter(isWorkflowPath)
    .sort()
    .map(workflowPath => ({ path: workflowPath, raw: readFileSync(path.join(cwd, workflowPath), "utf8") }));
  const repoFiles = scanRepoFiles(cwd);
  for (const workflow of workflows) repoFiles.add(workflow.path);
  return { workflows, repoFiles };
}

/**
 * Writes through a sibling temp file and renames it over the target, so a crash or full disk
 * leaves either the old file or the new one, never a partial workflow. Keeps the target's mode
 * and writes through a symlink to its target.
 */
export function writeFileAtomic(filePath: string, content: string): void {
  const target = existsSync(filePath) ? realpathSync(filePath) : filePath;
  const mode = existsSync(target) ? statSync(target).mode & 0o7777 : 0o644;
  const random = Math.random().toString(36).slice(2, 10);
  const temp = path.join(path.dirname(target), `.skive-tmp-${process.pid}-${random}`);
  const fd = openSync(temp, "wx", mode);
  try {
    try {
      fchmodSync(fd, mode);
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, target);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // The temp file is already gone; report the original failure.
    }
    throw error;
  }
}
