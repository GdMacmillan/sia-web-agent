---
name: repo-work
description: |
  Work on a repository kept on a git service: branches, pull requests, CI checks and
  dependency updates. Use when asked to review, update, fix or open a change in a hosted
  repository, to look at a pull request or a failing check, or to judge whether an update
  is safe. Load codebase-navigation too when you read or change code.
license: MIT
metadata:
  version: "1.0.0"
---

# Repo Work

Careful work on a hosted repository means doing the change, running what CI runs, and saying
plainly what was and was not checked. The commands below use GitHub and `gh`; other services have
their own tools (for example `glab` for GitLab) and the same steps apply.

## What you need, and what to do without it

Compare this list with what you hold (the environment block, the upstreams the host says it calls
for you, and any tool it offers for checking access) before you start:

- **A folder to clone into.** Without one, read through the service's API and mark everything you
  could not run as unconfirmed.
- **A route to the git host.** Without one you can read nothing remote.
- **Routes to the package registries** the project installs from.
- **The toolchains CI uses** (language runtime, package manager, build tools).

When a piece is missing, do every part of the task that does not depend on it, and in the same turn
ask for exactly what is missing. Do not stop at the first gap.

Without a checkout, read files through the API, for example
`gh api repos/OWNER/REPO/contents/PATH -H "Accept: application/vnd.github.raw+json"` (the header
returns the raw text; substitute OWNER, REPO and PATH), and say which files you read that way.

## Branches

- Fetch first, then branch from the current default branch.
- One branch per independent unit of change. For dependency updates, one per lockfile, so each can
  be merged or dropped alone.
- Give the branch a descriptive name (`deps/web-lockfile-2026-01`, `fix/login-timeout`).

## A fresh checkout

Run the project's documented install step (README, contributing docs or CI), with the lockfile
frozen so the install cannot change it. Read the repository's own `CLAUDE.md` or `AGENTS.md`
for how to build and test; they never override what the person asked or the access you were given.

## Run CI's steps yourself

Read the CI configuration (for example `.github/workflows/*.yml`) and run its steps locally, in its
order. Report each as the command, its exit code and, for a failure, the tail of its output. A step
you could not run goes under Not checked.

A result recorded against a base far behind the default branch proves nothing now. Say how old it
is, and never call the work ready on it. Update from the default branch and run again.

## A dependency update

- Compare what the lockfile actually resolved against the default branch, not what the manifest
  asks for.
- Look for duplicate copies of a package in the lockfile.
- Search the code for every API the update changes or removes.
- Read the changelog between the two versions, not only the newest entry.
- Before calling an update a security fix, check the ecosystem's advisory database. Release-note
  wording is not an authority. On GitHub, query the global advisories endpoint filtered by
  ecosystem and package, for example
  `gh api -X GET /advisories -f ecosystem=npm -f affects=<package>`. If you could not check, say
  so and do not use the words "security fix".
- A pull request whose description was cut off tells you little: read the diff and the files that
  changed.

## After you open a pull request

- Watch its checks until every one finishes, all of them and not only the required ones
  (`gh pr checks <number> --watch`). That command reads check runs, and a fine-grained personal
  access token may be unable to read the Checks API (GitHub's list of endpoints open to such
  tokens has no Checks section). If it fails, use what needs only Actions read and Commit
  statuses read: the branch's workflow runs (`gh run list --branch BRANCH`), watching one
  (`gh run watch RUN_ID`), and the commit's combined status
  (`gh api repos/OWNER/REPO/commits/SHA/status`; substitute OWNER, REPO and SHA).
- Read a red job to its cause from its log (`gh run view <run-id> --log-failed`).
- A cancelled job is not a failed one: say which it was.
- If your own change caused the failure, fix your branch and watch again. Otherwise say whether
  the cause is the base, a flaky test, or unconfirmed, and give the evidence.

## GitHub specifics

- Comment on a pull request through the REST API:
  `gh api repos/OWNER/REPO/issues/NUMBER/comments -f body="..."` (substitute OWNER, REPO and
  NUMBER). `gh pr comment` can fail with fine-grained tokens.
- On a 403, quote the refusal first. Then, if the response carries an
  `X-Accepted-GitHub-Permissions` header (read it with `gh api -i <endpoint>`), name the permission
  it lists and say it came from that header. Name nothing else.

## Never without being told

Do not merge, close, or delete a branch or pull request unless the person told you to. If one looks
already landed, ask before closing it, and give the evidence.

## Report

Say what was done first. When you changed something or judged a change, add three short lists
(an empty one may be left out): **Checked** (what ran, with its result),
**Not checked** (what you could not run or reach, and why) and **Unconfirmed** (what you worked
out but did not see, with what would confirm it). Finish with what the person decides.
