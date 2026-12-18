import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { analyzeWorkflows } from "../src/engine/analyze.js";
import { detectLocalGitHubRepo, parseGitHubRemoteUrl, readLocalWorkspace } from "../src/workspace/local.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const workflow = ".github/workflows/new.yml";
function checkout() {
  const root = mkdtempSync(path.join(tmpdir(), "skive-index-"));
  roots.push(root);
  function write(file: string, content: string | Buffer) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  write(workflow, `on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
      - run: npm install
`);
  write("package.json", "{}");
  write("package-lock.json", "{}");
  write("packages/app/untracked", "");
  return { root, write, nested: path.join(root, "packages/app") };
}

// Encode small fixtures without requiring a Git installation.
function index(version: number, names: string[], extension = "TREE") {
  const header = Buffer.alloc(12);
  header.write("DIRC");
  header.writeUInt32BE(version, 4);
  header.writeUInt32BE(names.length, 8);
  let previous = "";
  const entries = names.map(name => {
    const extended = version === 3;
    const entry = Buffer.alloc(extended ? 64 : 62);
    entry.writeUInt16BE(Buffer.byteLength(name) | (extended ? 0x4000 : 0), 60);
    if (extended) entry.writeUInt16BE(0x4000, 62); // skip-worktree
    if (version === 4) {
      let common = 0;
      while (common < previous.length && previous[common] === name[common]) common++;
      const remove = Buffer.byteLength(previous.slice(common));
      previous = name;
      return Buffer.concat([entry, Buffer.from([remove]), Buffer.from(name.slice(common) + "\0")]);
    }
    const padding = 8 - (entry.length + Buffer.byteLength(name)) % 8;
    return Buffer.concat([entry, Buffer.from(name), Buffer.alloc(padding)]);
  });
  const data = Buffer.concat([header, ...entries, Buffer.from(extension), Buffer.alloc(4)]);
  return Buffer.concat([data, createHash("sha1").update(data).digest()]);
}

it.each([2, 3, 4])("uses tracked files from index v%i and includes new workflow files", version => {
  const { root, nested, write } = checkout();
  write(".git/config", '[remote "origin"]\nurl = git@github.com:acme/widgets.git\n');
  write(".git/index", index(version, ["package.json", "packages/app/é.txt", "packages/app/日本語.txt"]));
  const workspace = readLocalWorkspace(nested);
  expect(workspace.root).toBe(root);
  expect(detectLocalGitHubRepo(nested)).toBe("acme/widgets");
  expect(workspace.repoFiles).toEqual(new Set(["package.json", "packages/app/é.txt", "packages/app/日本語.txt", workflow]));
  const analysis = analyzeWorkflows(workspace.workflows, workspace.repoFiles, { kind: "offline" });
  expect(analysis.workflows[0]?.patchedRaw).toContain("npm install");
  expect(analysis.workflows[0]?.patchedRaw).not.toContain("cache: npm");
  write(".gitignore", "package-lock.json\n");
  expect(readLocalWorkspace(root).repoFiles.has("package-lock.json")).toBe(false);
  write(".git/index", index(version, ["package-lock.json", "package.json"]));
  expect(readLocalWorkspace(root).repoFiles.has("package-lock.json")).toBe(true);
});

it("reads the worktree index and shared origin from different directories", () => {
  const { root, nested, write } = checkout();
  write(".git", "gitdir: meta/worktrees/one\n");
  write("meta/worktrees/one/commondir", "../..\n");
  write("meta/worktrees/one/index", index(4, ["package.json"]));
  write("meta/index", index(2, ["package-lock.json"]));
  write("meta/config", '[remote "origin"]\nurl = https://github.com/acme/app.git\n');
  expect(detectLocalGitHubRepo(nested)).toBe("acme/app");
  expect(readLocalWorkspace(nested)).toEqual(expect.objectContaining({
    root, repoFiles: new Set(["package.json", workflow]),
  }));
});

it.each(["export", "missing", "empty", "truncated", "unsupported", "split"])("filters ignored files on %s fallback", kind => {
  const { nested, write } = checkout();
  if (kind !== "export") write(".git/config", "");
  if (kind === "empty") write(".git/index", "");
  if (kind === "truncated") write(".git/index", index(2, ["package.json"]).subarray(0, 50));
  if (kind === "unsupported") write(".git/index", index(5, ["other"]));
  if (kind === "split") write(".git/index", index(2, ["other"], "link"));
  write(".gitignore", "*-lock.json\nignored/\n");
  write("ignored/package.json", "");
  write("packages/app/.gitignore", "/untracked\n");
  const workspace = readLocalWorkspace(nested);
  expect(workspace.workflows[0]?.path).toBe(workflow);
  expect(workspace.repoFiles.has("package.json")).toBe(true);
  for (const file of ["package-lock.json", "ignored/package.json", "packages/app/untracked"]) {
    expect(workspace.repoFiles.has(file)).toBe(false);
  }
});

it.each([
  "https://github.com/acme/widgets/tree/main", "https://www.github.com/acme/widgets.git?tab=readme-ov-file",
  "github.com/acme/widgets", "www.github.com/acme/widgets#readme", "http://github.com/acme/widgets/blob/main/file",
  ...["actions", "issues", "pulls", "releases", "commits"].map(page => "https://github.com/acme/widgets/" + page),
])("parses GitHub browser URL %s", url => {
  expect(parseGitHubRemoteUrl(url)).toBe("acme/widgets");
});

it.each(["evilgithub.com/acme/widgets", "github.com/acme/..", "github.com/acme!/widgets", "github.com/acme/widgets/unknown"])
("rejects invalid browser URL %s", url => {
  expect(parseGitHubRemoteUrl(url)).toBeUndefined();
});
