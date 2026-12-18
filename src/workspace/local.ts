import {
  closeSync, existsSync, fchmodSync, fsyncSync, openSync, readdirSync, readFileSync, realpathSync, renameSync,
  statSync, unlinkSync, writeFileSync, type Dirent,
} from "node:fs";
import path from "node:path";
import type { WorkflowInput } from "../engine/analyze.js";
import { isRepoSlug, isWorkflowPath, type RepoSlug } from "../types.js";

export interface LocalWorkspace {
  readonly root: string;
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
  /^(?:(?:https?|ssh|git\+ssh):\/\/(?:[^@/?#]+@)?)?(?:www\.)?github\.com(?::\d+)?\/([^/?#]+\/[^/?#]+?)(?:\.git)?(?:\/(?:tree|blob|actions|issues|pulls|releases|commits)(?:\/[^?#]*)?)?\/*(?:[?#].*)?$/i,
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

function workspaceRoot(cwd: string): string {
  const start = path.resolve(cwd);
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, ".git")) || existsSync(path.join(dir, ".github/workflows"))) return dir;
    if (path.dirname(dir) === dir) return start;
  }
}

/** A worktree or submodule has a `.git` file pointing at its git dir; worktrees share the main repo's config. */
function gitDirectory(cwd: string): string | undefined {
  const dotGit = path.join(cwd, ".git");
  let isDirectory: boolean;
  try {
    isDirectory = statSync(dotGit).isDirectory();
  } catch {
    return undefined;
  }
  if (isDirectory) return dotGit;
  const gitDir = /^gitdir:\s*(.+?)\s*$/m.exec(readOptional(dotGit) ?? "")?.[1];
  if (gitDir === undefined) return undefined;
  return path.resolve(cwd, gitDir);
}

function gitConfigPath(root: string): string | undefined {
  const resolvedGitDir = gitDirectory(root);
  if (!resolvedGitDir) return undefined;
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
  const configPath = gitConfigPath(workspaceRoot(cwd));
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

// Git index entries use byte lengths, including for the prefix compression in v4.
// Worktrees have their own index even when config is shared via commondir.
function trackedFiles(root: string): Set<string> | undefined {
  const dir = gitDirectory(root);
  if (!dir) return undefined;
  let data: Buffer;
  try {
    data = readFileSync(path.join(dir, "index"));
  } catch {
    return undefined;
  }
  const end = data.length - 20; // SHA-1 trailer
  if (end < 12 || data.toString("ascii", 0, 4) !== "DIRC") return undefined;
  const version = data.readUInt32BE(4);
  const count = data.readUInt32BE(8);
  if (version < 2 || version > 4 || !count) return undefined;
  const files = new Set<string>();
  let offset = 12;
  let previous: Buffer = Buffer.alloc(0);
  for (let i = 0; i < count; i++) {
    const start = offset;
    if (offset + 62 > end) return undefined;
    const flags = data.readUInt16BE(offset + 60);
    const extended = (flags & 0x4000) !== 0;
    offset += 62;
    if (extended && (version === 2 || offset + 2 > end)) return undefined;
    const intentToAdd = extended && (data.readUInt16BE(offset) & 0x2000) !== 0;
    if (extended) offset += 2;
    let prefix = 0;
    if (version === 4) {
      // Same variable-width integer as Git's OFS_DELTA.
      let remove = 0;
      while (true) {
        if (offset >= end) return undefined;
        const byte = data.readUInt8(offset++);
        remove = remove * 128 + (byte & 127);
        if (remove > previous.length) return undefined;
        if (!(byte & 128)) break;
        remove++;
      }
      prefix = previous.length - remove;
    }
    const nul = data.indexOf(0, offset);
    if (nul < 0 || nul >= end) return undefined;
    const suffix = data.subarray(offset, nul);
    previous = prefix ? Buffer.concat([previous.subarray(0, prefix), suffix]) : suffix;
    if (!previous.length || Math.min(previous.length, 0xfff) !== (flags & 0xfff)) return undefined;
    if (!intentToAdd && !(flags & 0x3000)) files.add(previous.toString());
    offset = version === 4 ? nul + 1 : start + Math.ceil((nul + 1 - start) / 8) * 8;
  }
  // Uppercase extension signatures are optional. Split and sparse indexes need additional data.
  while (offset < end) {
    if (offset + 8 > end || !/^[A-Z]/.test(data.toString("ascii", offset, offset + 4))) return undefined;
    offset += 8 + data.readUInt32BE(offset + 4);
  }
  return offset === end ? files : undefined;
}

// Best-effort fallback for exported trees and repositories without a readable index.
function ignoreRules(dir: string, source: string) {
  return source.split(/\r?\n/).flatMap(line => {
    if (!line || line.startsWith("#")) return [];
    const negate = line.startsWith("!");
    const pattern = line.replace(/^!/, "").replace(/\/$/, "");
    const anchored = pattern.includes("/");
    const glob = pattern.replace(/^\//, "").replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*\/|\*\*|\*|\?/g, token =>
        token === "**/" ? "(?:.*/)?" : token === "**" ? ".*" : token === "*" ? "[^/]*" : "[^/]");
    const regex = new RegExp((anchored ? "^" : "(?:^|/)") + glob + "$");
    return [{ dir, negate, regex, directoryOnly: line.endsWith("/") }];
  });
}

/** Relative POSIX paths of files and symlinks, as in a git tree. Directory symlinks are not followed. */
function scanRepoFiles(root: string): Set<string> {
  const files = new Set<string>();
  const rules = new Map<string, ReturnType<typeof ignoreRules>>();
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
      const parent = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
      const inherited = rules.get(parent) ?? [];
      const ignores = entries.some(entry => entry.name === ".gitignore" && entry.isFile())
        ? [...inherited, ...ignoreRules(dir, readOptional(path.join(root, dir, ".gitignore")) ?? "")]
        : inherited;
      rules.set(dir, ignores);
      for (const entry of entries) {
        const relative = dir ? `${dir}/${entry.name}` : entry.name;
        const match = ignores.findLast(rule => (!rule.directoryOnly || entry.isDirectory())
          && rule.regex.test(rule.dir ? relative.slice(rule.dir.length + 1) : relative));
        if (match && !match.negate) continue;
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
  const root = workspaceRoot(cwd);
  const workflowDir = path.join(root, ".github", "workflows");
  const workflows = readDirectory(workflowDir)
    .filter(entry => isFile(path.join(workflowDir, entry.name), entry))
    .map(entry => `.github/workflows/${entry.name}`)
    .filter(isWorkflowPath)
    .sort()
    .map(workflowPath => ({ path: workflowPath, raw: readFileSync(path.join(root, workflowPath), "utf8") }));
  const repoFiles = trackedFiles(root) ?? scanRepoFiles(root);
  for (const workflow of workflows) repoFiles.add(workflow.path);
  return { root, workflows, repoFiles };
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
