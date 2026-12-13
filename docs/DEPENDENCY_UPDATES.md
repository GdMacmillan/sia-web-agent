# Dependency Update Policy

This repo is public OSS with a single maintainer. Dependabot opens PRs
weekly (`.github/dependabot.yml`); this document defines what happens to
them after that.

---

## Auto-merge tiers

Two workflows implement the policy:

- **`.github/workflows/ci.yml`** — runs `yarn typecheck`, `yarn lint`,
  `yarn build`, `yarn test` on every PR. Required to pass before any PR
  (dependabot or otherwise) can merge.
- **`.github/workflows/dependabot-auto-merge.yml`** — runs only on PRs
  opened by `dependabot[bot]`, decides eligibility from
  `dependabot/fetch-metadata`, and calls `gh pr merge --auto --squash`
  for eligible PRs. GitHub then merges automatically once `ci.yml`'s
  `verify` check passes.

### Auto-merges (patch/minor only)

- Any package that patch/minor-bumps and actually lives in
  `devDependencies` in `package.json` on the PR branch — eslint,
  jest/ts-jest, typescript, `@types/*`, etc. Covers the `testing` and
  `eslint` dependabot groups.
- Any `github-actions` ecosystem bump.

**Eligibility is checked against the live `package.json`, not
Dependabot's own `dependency-type` metadata.** On 2026-07-13, `tsx`
auto-merged (PR #16) despite being a production dependency: Dependabot's
commit trailer still reported `dependency-type: direct:development`,
stale from before `tsx` was moved into `dependencies`, and `@dependabot
recreate` didn't refresh it. The gate now runs `jq` against `package.json`
directly in `dependabot-auto-merge.yml` instead of trusting that field.

### Always manual review

- Anything in the `dependencies` block (production runtime deps) — this
  includes the `langchain` dependabot group. See
  [`UPDATE_WORKFLOW.md`](./UPDATE_WORKFLOW.md) for how to evaluate
  langchain/deepagentsjs-related bumps specifically; that workflow is
  about behavioral parity with upstream, not just "does it build," so it
  stays a deliberate, human-reviewed step regardless of semver level.
- Any **major** version bump, in any ecosystem — the auto-merge gate only
  ever fires on `version-update:semver-patch` or `-minor`.
- Any PR where dependabot groups mixed dependency types together (the
  eligibility check fails closed, not open, in that case).

---

## Version bumps

`ci.yml` fails a PR that changes shipped files without a new `version`
in `package.json` (`.github/scripts/check-version-bump.mjs`). Dependabot's
PRs skip that step: a dependency update is merged without a bump and
goes out with the next release. A hand-made PR that gathers several
dependency updates is not exempt and carries its own bump.

---

## Why no auto-approval step

GitHub blocks a workflow's own `GITHUB_TOKEN` from approving a PR unless
"Allow GitHub Actions to create and approve pull requests" is enabled for
the repo — a setting worth leaving off on a public repo. This repo's
branch ruleset already requires 0 approving reviews, so
`dependabot-auto-merge.yml` skips approval entirely and goes straight to
`gh pr merge --auto`.

---

## Triaging the backlog

The auto-merge workflow only evaluates PRs on
`opened`/`synchronize`/`reopened`/`ready_for_review`. It does **not**
retroactively evaluate PRs that were already open before the workflow
landed. To bring an old PR under the policy, comment `@dependabot
recreate` on it (forces a new commit, which fires `synchronize`), or
merge it by hand.
