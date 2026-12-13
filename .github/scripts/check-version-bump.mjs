#!/usr/bin/env node
/**
 * Fail a pull request that changes what a release ships and leaves the
 * version in package.json alone.
 *
 * A release is cut only when a push to `main` carries a version that has no
 * tag yet (`.github/workflows/release.yml`); otherwise that workflow skips
 * every step and stays green. A change merged without a new version is
 * therefore in no release, and nothing says so. This check says so on the
 * pull request.
 *
 * Usage: node .github/scripts/check-version-bump.mjs [base] [head]
 *   base  the commit the change is compared with (default HEAD^1: on a pull
 *         request's merge commit, the tip of the target branch)
 *   head  the commit that holds the change (default HEAD)
 *
 * Exit 0 when the change needs no release or the version is new, 1 otherwise.
 */

import { execFileSync } from "node:child_process";

// Paths that change nothing a release runs. Everything else is shipped,
// prompts and skills included: they are Markdown, and they are behavior.
const NOT_SHIPPED = [
  /^\.github\//,
  /^docs\//,
  /^tests\//,
  /^(README|SECURITY|CLAUDE)\.md$/,
  /^LICENSE$/,
  /^\.gitignore$/,
  /^\.env\.example$/,
  /^eslint\.config\.js$/,
  /^jest\.config(\.[a-z]+)?\.js$/,
  /^babel\.config\.cjs$/,
  /^tsconfig\.test\.json$/,
];

const LISTED = 20;

function git(args) {
  return execFileSync("git", args, { encoding: "utf8" });
}

function versionAt(commit) {
  const version = JSON.parse(git(["show", `${commit}:package.json`])).version;
  if (typeof version !== "string" || version === "") {
    throw new Error(`package.json at ${commit} has no version`);
  }
  return version;
}

/** Asked of the remote, so a shallow checkout answers like a full one. */
function isReleased(version) {
  return git(["ls-remote", "--tags", "origin", `refs/tags/v${version}`]).trim() !== "";
}

function fail(headline, lines) {
  const mark = process.env.GITHUB_ACTIONS ? "::error::" : "";
  console.error(`${mark}${headline}`);
  for (const line of lines) {
    console.error(line);
  }
  process.exit(1);
}

function main() {
  const [base = "HEAD^1", head = "HEAD"] = process.argv.slice(2);

  // Without rename detection a moved file is listed at both of its paths,
  // so moving a file out of the shipped tree still counts.
  const shipped = git(["diff", "--name-only", "--no-renames", base, head])
    .split("\n")
    .filter((file) => file !== "")
    .filter((file) => !NOT_SHIPPED.some((pattern) => pattern.test(file)));

  if (shipped.length === 0) {
    console.log("No shipped file changed: this change needs no release.");
    return;
  }

  const before = versionAt(base);
  const after = versionAt(head);
  const listed = shipped.slice(0, LISTED).map((file) => `  ${file}`);
  if (shipped.length > LISTED) {
    listed.push(`  and ${shipped.length - LISTED} more`);
  }

  if (after === before) {
    fail(`This change ships in a release, but package.json still says ${before}.`, [
      "Changed and shipped:",
      ...listed,
      "A release is cut only for a version that has no tag yet, so without a new",
      'version this change would be merged and never released. Bump "version" in',
      "package.json.",
    ]);
  }

  if (isReleased(after)) {
    fail(`package.json says ${after}, and v${after} is already released.`, [
      "Changed and shipped:",
      ...listed,
      "Pick a version that has no tag yet.",
    ]);
  }

  console.log(`Version ${before} -> ${after}: v${after} is not released yet.`);
}

main();
