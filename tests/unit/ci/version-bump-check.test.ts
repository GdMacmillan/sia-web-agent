/**
 * The pull-request version check, `.github/scripts/check-version-bump.mjs`,
 * run as CI runs it: as a process, against a real repository.
 *
 * Each case builds a small repository in a temporary directory, with itself
 * as `origin` so the tag lookup has a remote to ask.
 */
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getProjectRoot } from "../../../src/utils/path-utils.js";

const script = path.join(getProjectRoot(), ".github", "scripts", "check-version-bump.mjs");

// Nothing from the machine's own git configuration reaches the test.
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GITHUB_ACTIONS: "",
};

let repo = "";

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
}

/** Write the files, commit them, and return the commit. */
function commit(files: Record<string, string>): string {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    writeFileSync(path.join(repo, name), content);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "change");
  return git("rev-parse", "HEAD");
}

const manifest = (version: string): string => JSON.stringify({ name: "x", version }, null, 2);

function check(...args: string[]): { status: number | null; output: string } {
  const run = spawnSync(process.execPath, [script, ...args], { cwd: repo, env, encoding: "utf8" });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

describe("the pull-request version check", () => {
  let base = "";

  beforeEach(() => {
    repo = mkdtempSync(path.join(os.tmpdir(), "version-bump-"));
    git("init", "-q", "-b", "main");
    git("remote", "add", "origin", repo);
    base = commit({
      "package.json": manifest("1.0.0"),
      "src/graph.ts": "export const graph = 1;\n",
      "prompts/manager.md": "You are an agent.\n",
      "docs/GUIDE.md": "A guide.\n",
    });
    git("tag", "v1.0.0");
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it("fails a change to shipped code that leaves the version alone", () => {
    const head = commit({ "src/graph.ts": "export const graph = 2;\n" });
    const { status, output } = check(base, head);
    expect(status).toBe(1);
    expect(output).toContain("package.json still says 1.0.0");
    expect(output).toContain("  src/graph.ts");
  });

  it("counts a prompt as shipped although it is Markdown", () => {
    const head = commit({ "prompts/manager.md": "You are a careful agent.\n" });
    const { status, output } = check(base, head);
    expect(status).toBe(1);
    expect(output).toContain("  prompts/manager.md");
  });

  it("passes a change to shipped code that carries a new version", () => {
    const head = commit({
      "src/graph.ts": "export const graph = 2;\n",
      "package.json": manifest("1.1.0"),
    });
    const { status, output } = check(base, head);
    expect(output).toContain("Version 1.0.0 -> 1.1.0");
    expect(status).toBe(0);
  });

  it("fails a version that is already released", () => {
    git("tag", "v1.1.0");
    const head = commit({
      "src/graph.ts": "export const graph = 2;\n",
      "package.json": manifest("1.1.0"),
    });
    const { status, output } = check(base, head);
    expect(status).toBe(1);
    expect(output).toContain("v1.1.0 is already released");
  });

  it("passes a change that touches nothing a release runs", () => {
    const head = commit({
      "docs/GUIDE.md": "A longer guide.\n",
      "tests/unit/graph.test.ts": "// a test\n",
      ".github/workflows/ci.yml": "name: CI\n",
      "README.md": "Read me.\n",
      "CLAUDE.md": "Notes.\n",
      "jest.config.interpreter.js": "export default {};\n",
    });
    const { status, output } = check(base, head);
    expect(output).toContain("No shipped file changed");
    expect(status).toBe(0);
  });

  it("counts a file moved out of the shipped tree", () => {
    git("mv", "prompts/manager.md", "docs/manager.md");
    const head = commit({});
    const { status, output } = check(base, head);
    expect(status).toBe(1);
    expect(output).toContain("  prompts/manager.md");
  });

  it("compares the last commit with the one before it when given no commits", () => {
    commit({ "src/graph.ts": "export const graph = 2;\n" });
    expect(check().status).toBe(1);
    commit({ "docs/GUIDE.md": "A longer guide.\n" });
    expect(check().status).toBe(0);
  });
});
