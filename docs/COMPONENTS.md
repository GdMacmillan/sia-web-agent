# Components

A **component** is a versioned unit of agent code that lives on disk, outside
the agent's own source tree, and is assembled into the agent at boot. Each
component ships with a **manifest** that describes it, a **contract** that
proves a version works, and an **entry** that builds the thing it contributes.

This document is the spec for the component loader and for the runtime
registration of remote tools. The loader, SDK and contract runner are
implemented in `src/components/`; the remote-tool registrar (§7) is
`src/middleware/remote-tools.ts`. The rejected alternatives are recorded so they are not
re-litigated.

Vocabulary used here: *component*, *version*, *manifest*, *contract*,
*scope*, *server*. Nothing else.

---

## 1. Why

Three things drive the design:

- **Prompt-shaped capabilities already hot-load.** Skills are discovered on
  disk (`src/utils/skills-loader.ts`) and re-read on every agent turn
  (`src/middleware/skills.ts`, `beforeAgent`). Code-shaped capabilities do
  not: they are welded into the source tree and change only with a release.
  Components give code the same on-disk, versioned life that skills have.
- **Component code cannot import a package.** Only the agent's own source
  tree has `node_modules`. A file loaded from anywhere else that says
  `import { z } from "zod"` fails with `ERR_MODULE_NOT_FOUND`. So a
  component receives everything it needs as an argument (**dependency
  injection**) and imports no package and no source file. Node's own
  built-ins (`node:fs`, `node:path` and the rest) resolve from any
  directory and are the one exception.
- **A version must prove itself before it is trusted.** Test runners are
  dev dependencies and are absent from a production install; `tsx` is
  present. So the contract is a plain module the agent itself can run, in
  the same process, on demand.

The first component is the `execute_code` wrapper: the middleware that
defines the tool, formats results, and manages the executor lifecycle. It
ships as the seed `components/execute-code` (registered as
`CodeExecutionMiddleware`, with a six-case black-box contract), and the
bundled registration in `src/middleware/code-execution.ts` evaluates a
byte-identical in-tree twin of the same entry (see §2, *The seed and its
in-tree twin*). The heavy internals (session manager, IPC bridge, tool-API
generator) stay in the source tree and reach the component through the
SDK. The next change to the wrapper is a new `.versions/<version>/`
directory, not a source edit.

---

## 2. Layout and discovery

Two roots are consulted, in order:

| Root | Source | Purpose |
|---|---|---|
| `SIA_COMPONENTS_DIR` | env var, stamped by the host | Host-managed versions. Optional. |
| `<projectRoot>/components` | shipped with the agent source | The **seed** set: the versions the agent boots with when nothing else is present. |

A component name found in the first root shadows the same name in the
second. When `SIA_COMPONENTS_DIR` is unset only the seed root is read.
A name found in neither root falls back to whatever the source tree
bundles (for `execute_code`, the bundled middleware) — so a missing
component directory can never remove a capability, only fail to override it.

Inside a root:

```
<root>/
  <name>/
    current -> .versions/<version>       # the pointer: a link, a junction, or
                                         # a one-line file naming the version
    .versions/
      0.1.0/
        component.json                   # manifest
        entry.ts                         # factory (default export)
        contract.ts                      # contract (default export)
      0.2.0/
        ...
```

The loader lists `<root>/*/current/component.json`. It never reads
`.versions/` directly. Flipping `current` is the whole act of switching
versions; old versions are never deleted by the loader, so a revert is a
pointer flip back.

**Two pointer forms.** `current` is either a link (or junction) to the
version directory, or a regular file whose single line names the
`.versions/<version>` directory (`0.1.0\n`). The file form exists for
source trees that ship through archives to platforms where creating a
link needs a privilege; the seed root uses it. Its content must match
`^[0-9A-Za-z][0-9A-Za-z.+-]*$` — no separators, never `.` or `..` — and it
resolves under exactly the containment rules a link does.

**Containment.** Every path the loader touches is resolved with
`realpathSync` and must remain inside the root (`relative(root, real)` must
not start with `..`). This is the same check `isSafePath` applies to skills
(`src/utils/skills-loader.ts`, exported for this purpose). A `current` link
that escapes the root, or that lands anywhere but inside `.versions/`, is
skipped with a warning. Manifests over 10 MB are skipped.

**Reaching the roots from the agent.** The filesystem tools are bounded to
the project root (`validatePathInProject`, `src/utils/path-utils.ts`). At
assembly each component root that exists is added to the allowed roots
(`allowPathRoot`), both as given and fully resolved, so the agent can read
and author component versions that live outside its own source tree. The
allow-list is process-global by design; `prepare_component_version` admits
a host-managed root that appeared after assembly the same way (§6,
*Authoring a version*).

### The seed and its in-tree twin

The seed root ships `components/execute-code/.versions/0.1.0/` with a
one-line `current` file. The bundled `CodeExecutionMiddleware`
registration stays at both assembly sites: it is the `replaces` target and
the fallback that keeps the tool available when the seed is absent, fails
to load, or is shadowed by a broken host-managed version. To keep that
fallback from becoming a second, divergent wrapper, the bundled module
(`src/middleware/code-execution.ts`) does not carry the wrapper itself: it
evaluates `src/components/seed/execute-code/entry.ts` — a byte-for-byte
copy of the seed's current entry — with an in-tree dependency bundle whose
`getExposableTools` returns the call-site tools.

- `yarn sync:seed` (`scripts/sync-seed-components.mjs`) copies each seed's
  current `entry.ts` to its twin; `--check` reports drift without writing.
- `tests/unit/components/seed-parity.test.ts` fails when a twin differs
  from its seed, or the bundled version constant differs from `current`.
- The bundled module does not `import()` the seed at runtime on purpose:
  a seed that throws would then break boot, which §4 forbids.
- A source-tree TypeScript build cannot compile files under `components/`
  (they sit outside `rootDir`), which is the other reason the twin lives
  under `src/`.

With the seed root present, the loader's instance replaces the bundled one
by name at both sites and the bundled instance never runs; a host-managed
root shadows the seed by name.

The seed root also ships `components/image-generation`, a `tools`
component with `generate_image` and `list_image_models`
(OpenRouter's image API, reached with the provider base URL and key the
agent already has). Its entry returns no tools unless the provider is
OpenRouter and a key is set, and its contract makes no network call. It
has a twin under `src/components/seed/image-generation/`, so the entry is
type-checked, linted and unit-tested, but no bundled registration: a
`tools` component replaces nothing, so when this seed fails to load the
two tools are absent and nothing else changes. Both tools sit in a
deferred group (`src/middleware/deferred-tools.ts`) and are advertised
after `load_skill("image")`. Its `current` names `0.2.0`, which reports
each generation's cost to the host through `deps.usage` (§5) and needs SDK
`^1.3.0`; `0.1.0` stays beside it, so going back is a pointer flip.

`components/watch-video` is a second `tools` seed, with one tool,
`watch_video`: the agent asks a question about a video and a model that
watches it (`OPENROUTER_VIDEO_MODEL`, default
`google/gemini-3.5-flash-lite`) answers in text. A link is sent as a link,
a local video file (mp4, m4v, mov, webm or mpeg, at most 50 MiB) inline,
and up to 32 still frames from one video as images. Files and frames are
read only from the project root, the temp directory, the attached-files
inbox and the granted folders, and never go anywhere but the OpenRouter
request. It takes video only: no audio, and a GIF stays an image for
`read_file`. Its gate, twin and contract follow `image-generation`, but it
is not deferred: with the gate open it is advertised on every call. The
design is to sample sparsely and never queue: each call is independent,
nothing is locked, and how much to look at (a few frames, or `mode:
"search"` on a link) is the caller's choice. Every result starts with
header lines, ended by the first blank line, whose prefixes a reader may
parse:

```text
Watched link: <url>
Watched file: <absolute path> (<size>)    size absent when the path is not a readable file
Watched frames: <count> from <folder>
Watched nothing                           neither source nor frames, or both
Mode: whole video (static) | search (agentic) | unknown
Model: <model id>
Cost: $<amount> | not reported            only when OpenRouter answered with 200
```

One `Watched` line comes first, then `Mode:` and `Model:`, then `Cost:`
when present. A file or frames asked for in search mode reads `Mode: whole
video (static); search works only on links`. Header values never span a
line (control characters are escaped as `\uXXXX`). After the blank line
comes the answer, or a single sentence starting `Error: `, which is how a
reader tells a failure; an answer that itself begins with `Error:` is
prefixed `Answer: `. A cost the provider reported is sent through
`deps.usage` (§5) once per call, also when the answer turned out unusable.

`components/publish-facet-state` is a fourth `tools` seed, with one tool,
`publish_facet_state`: the agent hands over the record its facet page draws
(a title, a summary and up to 20 decisions, each with two or three answers).
The tool stores nothing: the record is the call's own arguments, and the
page reads it from the conversation as data, never as code. It has no gate
and reports no cost. See §11.

**How a seed version reaches an agent that already has the seed.** A new
seed version is a new `.versions/<version>/` directory beside the old ones
and a `current` that names it; old versions are never deleted. Then
`yarn sync:seed` refreshes the twin; `yarn sync:seed --check` and
`tests/unit/components/seed-parity.test.ts` fail while it is stale. A
version that uses a newer SDK member raises the manifest's `sdk` range.

- An agent whose seed root is the shipped `components/` picks the new version
  up at its next restart once that tree is replaced. Code is
  restart-gated (§4).
- An agent whose host-managed root already holds its own copy of the
  component, made by `prepare_component_version`, keeps running that copy,
  because a host-managed root shadows the seed by name and a later
  `prepare_component_version` copies from that copy, not from the seed. The
  new seed version governs only when the host activates it or removes that
  copy. If the running version is an unchanged seed version, activating the
  new one is all there is to do. If it is the agent's own, activating the
  seed version drops the agent's changes, so the agent brings the seed's
  change into a version of its own instead: `describe_component` says where
  the seed versions are, and the `iterate-component` skill says how. The
  parent stays the version it was copied from.
- A version number does not tell a seed version from the agent's own: both
  count up from the same start, so a host root may hold an unrelated version
  under the new seed's number. Read seed versions from the source tree.

---

## 3. Manifest

`component.json` is flat, strict (unknown keys are an error), and leans on
conventions so a minimal manifest is a handful of lines.

```ts
import { z } from "zod/v4";

export const ComponentManifestSchema = z
  .object({
    /** Directory name and registry key. */
    name: z.string().regex(/^[a-z][a-z0-9-]*$/),
    /** Semver. Must equal the `.versions/<version>` directory name. */
    version: z.string(),                        // validated as semver
    /** What this component contributes. Exactly one thing per component. */
    kind: z.enum(["middleware", "tools", "service"]),
    /** One paragraph, written for a person: what this version is for. */
    intent: z.string().min(1),
    /** Semver range the entry was written against. See §5. */
    sdk: z.string(),                            // validated as a semver range
    /** Relative to the version directory. */
    entry: z.string().default("entry.ts"),
    contract: z.string().default("contract.ts"),
    /**
     * `kind: middleware` only. Name of the bundled middleware this
     * component stands in for. Omit for a novel middleware.
     */
    replaces: z.string().optional(),
    /** Position in the component tree; 0 = top level. */
    depth: z.number().int().min(0).default(0),
    lineage: z
      .object({
        /** `name@version` this version was derived from, if any. */
        parent: z.string().optional(),
        /** The need that prompted this version, in the author's words. */
        need: z.string().optional(),
        /** Who or what produced it (a person, an agent id, a tool). */
        producedBy: z.string().min(1),
      })
      .strict(),
    /** Optional assembly tuning: the harness-profile config shape. */
    profile: harnessProfileConfigSchema.optional(),
  })
  .strict();
```

(`harnessProfileConfigSchema` is the strict zod/v4 schema in
`src/profiles/harness.ts`; `HarnessProfileOptions` is the matching TS
interface. `entry` and `contract` must be relative and may not contain
`..`.)

Rules the loader enforces beyond the schema:

- `name` must equal the directory name; `version` must equal the
  `.versions/<version>` directory the `current` link resolves to.
- `replaces` must name a middleware that exists in the assembled default
  stack and must not name one in `REQUIRED_MIDDLEWARE_NAMES`
  (`src/profiles/harness.ts`). Replacing scaffolding is refused. It is
  only valid on `kind: middleware`. The loader pre-checks it against
  `KNOWN_MIDDLEWARE_NAMES` (`src/agent.ts`, every name the stack can
  carry); the assembly site re-checks it against the stack it actually
  builds (§4).
- A `kind: middleware` component **without** `replaces` whose returned
  middleware carries the name of a bundled one is refused: a replacement
  is always declared, never inferred from `.name`.
- `depth` is recorded, not inferred. A parent may have been pruned; the
  tree shape is carried by every node so the whole tree can be listed
  without walking lineage.
- `profile`, when present, is validated through `parseHarnessProfileConfig`
  (`src/profiles/harness.ts`) at parse time, so a required-middleware
  exclusion is a manifest failure rather than an assembly failure. It is
  applied at assembly (restart-gated, see §4) by folding it into the
  resolved harness profile with `mergeHarnessProfile`: excluded sets are
  unioned, prompt suffixes are joined, overrides are overlay-wins. A
  component's `excludedTools` applies at the main agent only — the
  tool-exclusion middleware is appended to the main stack alone.

Example — the seed `execute_code` component:

```json
{
  "name": "execute-code",
  "version": "0.1.0",
  "kind": "middleware",
  "intent": "Run the TypeScript the agent writes, one fresh process per call in a per-conversation workspace with typed access to the agent's other tools, and hand back stdout, stderr and the exit status as text — including a clear timeout message instead of a silent kill.",
  "sdk": "^1.0.0",
  "replaces": "CodeExecutionMiddleware",
  "depth": 0,
  "lineage": { "producedBy": "seed" }
}
```

**Rejected:** a manifest that may contribute several things at once (a
`path | array | inline` union per field). One component contributes one
thing; composition happens in the tree, not inside a manifest. Also
rejected: any registry or marketplace identity field, and inferring
`depth` from `parent`.

---

## 4. Loading and activation

The loader runs once at assembly (`prepareComponentAssembly`,
`src/components/assemble.ts`, called from `createDeepAgentWithDefaults`)
and yields four things:

- `middleware: AgentMiddleware[]` — from `kind: middleware` entries, plus
  `componentsMiddleware`, which re-reads the active manifests each turn.
- `tools: StructuredTool[]` — from `kind: tools` entries, appended after
  the built-in tools (built-ins first). They reach the main agent, the
  general-purpose sub-agent and the `execute_code` tool API; the named
  sub-agents select tools by fixed name lists (`src/tools/tool-sets.ts`)
  and do not see them. A component tool whose name collides with a
  built-in **or middleware-provided** tool (`read_file`, `execute_code`,
  `task`, `load_skill`, …) is skipped with a warning.
- `services: Record<string, unknown>` — from `kind: service` entries,
  published under `deps.services[name]` for other components to use.
  Services load **first**, so `deps.services` is populated for every later
  entry; each component receives a frozen snapshot, so no component can
  alter another's view.
- `profiles: HarnessProfile[]` — the `profile` of every loaded component,
  folded into the resolved harness profile in load order.

**Middleware replacement is name-based.** `mergeMiddlewareStack`
(`src/middleware/utils.ts`) already replaces a default middleware in place
when a custom one carries the same `name`, and inserts a novel one between
the default and tail segments. The loader passes its middleware as the
`customMiddleware` argument at **both** assembly sites — the main stack and
the sub-agent stack (`src/agent.ts`) — so a replacement swaps in both at
once. The loader asserts that the middleware an entry returns has
`.name === manifest.replaces`; a mismatch is a load failure for that
component.

Two things happen at the assembly site before the merge:

- `replaces` is re-validated against the stack actually built. A target
  that is absent there (a feature-gated middleware that is off, say) would
  otherwise merge as an addition; such an entry is dropped with a warning
  at both sites.
- At the sub-agent site, custom entries whose name exists only in the main
  stack (delegation, knowledge formation, the tail, `componentsMiddleware`)
  are filtered out first. Otherwise `mergeMiddlewareStack` would append
  them as novel entries and a "replacement" would become an addition the
  sub-agents never had.

**Rejected:** a `resolveComponent(name) ?? bundledDefault` call at each
registration site. It is a second primitive beside `mergeMiddlewareStack`,
has to be repeated per site, and cannot express `kind: tools`.

### Hot versus restart-gated

Two different things change at two different speeds:

| What | When it is read | Effect of a change |
|---|---|---|
| Manifest fields: `intent`, `depth`, `lineage`, `version` | every agent turn (`componentsMiddleware`, `beforeAgent`, like skills) | visible on the next turn |
| Code: `entry`, `contract`; manifest `profile` | once, at assembly | visible after restart |

`profile` is restart-gated because every point at which a profile is
applied lives inside `createDeepAgent`. The active set
(`src/components/registry.ts`) records each component's loaded version
beside its live manifest, so a flipped pointer is described immediately
while the loaded version stays what it was.

The code is loaded with a cache-busted dynamic `import()` so a restart
always sees the current pointer; there is no in-process module reload.
**The manifest is live; the code is not.** A tool or skill that flips
`current` must say so: the new version is described immediately and runs
after the next restart.

### Never break boot

An invalid component — unparsable manifest, containment failure, SDK range
mismatch, entry that throws, wrong `.name` — is **skipped with a warning**
and the bundled default (if any) stays in place. Nothing a component does
at load time can prevent the agent from starting. With no component roots
present at all, the agent behaves exactly as it does today.

---

## 5. The SDK (`ComponentDeps`)

`src/components/sdk.ts` defines the only surface component code sees.

```ts
export const SDK_VERSION = "1.3.0";

export interface ComponentDeps {
  sdkVersion: string;                 // SDK_VERSION
  z: typeof z;                        // zod/v4
  tool: typeof tool;                  // langchain `tool()`
  createMiddleware: typeof createMiddleware;
  dispatchCustomEvent: typeof dispatchCustomEvent;
  logger: Logger;
  config: Readonly<{ agentId: string; agentName: string; projectRoot: string }>;
  manifest: ComponentManifest;        // this component's parsed manifest
  componentDir: string;               // the resolved version directory
  services: Readonly<Record<string, unknown>>;  // frozen snapshot, see §4
  /** Authenticated APIs through the host, by upstream name. Since 1.2.0. */
  host: {
    fetch(upstream: string, path: string, init?: RequestInit): Promise<Response>;
    upstreams(): Promise<{ name: string; host: string }[] | undefined>;
  };
  /** Report what a paid call cost to the host. Since 1.3.0. */
  usage: {
    report(input: {
      kind: string;                   // what was bought, e.g. "image"
      model: string;                  // the model that was paid for
      costUsd: number;                // the cost the provider reported
      threadId?: string;
    }): Promise<boolean>;
  };
  /** Bundled internals exposed for specific components. Unstable. */
  internals: {
    codeExecution: {
      ToolEnabledExecutor: typeof ToolEnabledExecutor;
      validateCode: typeof validateCode;
      formatCodePreview: typeof formatCodePreview;
      DEFAULT_TIMEOUT_MS: number;
      MAX_TIMEOUT_MS: number;
      /** The assembled pool minus the middleware-only tools. Since 1.1.0. */
      getExposableTools: () => StructuredToolInterface[];
    };
  };
}
```

`internals.codeExecution` carries exactly the symbols the `execute_code`
wrapper uses, so it needs nothing past the SDK. `getExposableTools()`
returns the tools a code-execution session may call through its generated
tool API: the assembled agent's pool (`getActiveToolPool`) minus
`MIDDLEWARE_ONLY_TOOL_NAMES` (`write_todos`, `load_skill`, `task`,
`execute_code`, `eval`) — a script cannot delegate, load a skill, or nest
another execution. It is empty before assembly and populated after, which
is why the wrapper creates its executor lazily on first call. `logger` is
a child of the agent's pino logger named `component:<name>`.

**`host`** is how a component calls an API that needs a credential without
ever holding it. The host configures each such API as an **upstream** — a
name, a pinned base URL, and a credential it keeps to itself — and
`host.fetch(upstream, path, init)` sends the request to the host's egress
route (`HOST_CONTRACT.md` §3.7), which injects the credential and forwards
it. The result is the upstream's `Response`, as returned by the host.

- `path` is relative to the upstream's base URL and may carry a query; a
  `.` or `..` segment (percent-encoded or not) throws before anything is
  sent. The upstream name is percent-encoded into the route.
- The request carries the agent's own host bearer (`SIA_DAEMON_TOKEN`);
  any `Authorization` the caller sets is replaced. There is nothing else to
  authenticate with — the agent has no credential to send.
- `host.upstreams()` reads `GET /egress`: the names this host will call for
  the agent and the `host[:port]` each is pinned to, never a credential.
  `undefined` means "unknown": no host token, a host that predates the
  listing (404/405), or a failed read.
- `host.fetch` checks the name against that listing first (reused for 30 s)
  and, when the listing is known and lacks it, throws
  `upstream "<name>" is not configured on this host (available: a, b) — ask the host's owner to configure it`
  (`available: none` when empty). With the listing unknown it sends the
  request and the host's own answer stands (an unknown upstream is a 404).
- `describe_component` and `create_component` print the live listing as a
  `host upstreams:` line, and omit it when the listing is unknown.

A component never asks a person for a credential and never writes one
anywhere; a missing upstream is something the host's owner configures.

**`usage`** is how a component tells the host what a paid call cost when
that call is not a chat completion (chat completions are reported by the
usage-events middleware already). `usage.report({ kind, model, costUsd,
threadId? })` sends the usage envelope of `HOST_CONTRACT.md` §2 with zero
tokens, `kind`, and `reportedCostUsd: costUsd`; every other field (agent,
workspace, provider, timestamp, a fresh `runId`) is filled the way a token
event fills it.

- `kind` is trimmed and must match `^[a-z0-9][a-z0-9._-]{0,63}$`.
- `model` is trimmed, non-empty and at most 256 characters.
- `costUsd` is a finite number from `0` to `1000` inclusive
  (`MAX_REPORTED_COST_USD`). Report the cost the provider returned; never
  compute one from a rate table.
- `threadId`, when given, is a string; an empty one is left out. A component
  should not forward a placeholder thread id it uses for itself.
- An invalid report is dropped with a warning and sends nothing.
- It never throws or rejects. It resolves `true` when the host was sent the
  report, and `false` when the report was invalid, the usage endpoint is not
  configured (no `SIAD_EVENTS_URL`, `SIAD_LOCAL_TOKEN`, `SIA_AGENT_ID` or
  `SIA_WORKSPACE_ID`), or the send failed. Delivery is best-effort (2 s
  timeout, no retry), so a component never makes its own result depend on
  it.

Report once per paid call, after the call succeeded and only when the
provider reported a cost. The `image-generation` seed reports
`kind: "image"` with the total for the request. The `watch-video` seed
reports `kind: "video"` for each request OpenRouter answered with a cost,
also when the answer was unusable (the video never reached the model, or
the provider's error came back inside the answer), because that spend is
real.

The `publish-facet-state` seed reports nothing: it makes no paid call.

`entry.ts` is:

```ts
export default function (deps: ComponentDeps): AgentMiddleware | StructuredTool[] | unknown;
```

An entry may carry a **type-only** import of the SDK types for editors and
type checkers (`import type { ComponentDeps } from "<path to>/src/components/sdk.js"`).
Type-only imports are erased before execution, so the rule that an entry
imports no package at runtime still holds; the path only has to resolve
where the file is type-checked. A value import of a Node built-in
(`import { readFileSync } from "node:fs"`) is fine. A value import of
anything else is still an error.

The return type follows `kind`: `middleware` → one `AgentMiddleware`;
`tools` → `StructuredTool[]`; `service` → any value, published as-is.

**Versioning.** Everything on `ComponentDeps` except `internals` is stable
across a major version of `SDK_VERSION`: additions bump the minor,
removals or signature changes bump the major. `internals` is the one
unstable namespace and is documented as such — a component that reaches
into it accepts that a minor SDK bump may break it. The manifest's `sdk`
range is checked against `SDK_VERSION` at load; a mismatch skips the
component with a warning (§4). History: 1.0.0 the initial surface; 1.1.0
added `internals.codeExecution.getExposableTools`; 1.2.0 added `host`;
1.3.0 added `usage`.

**Component-to-component use** goes only through `deps.services`. There is
no import path between components.

---

## 6. Contracts

`contract.ts` proves a version works, black-box, through the real tool or
middleware:

```ts
export default async function (deps: ContractDeps): Promise<void>;

export type ContractDeps = ComponentDeps & {
  /** The value `entry.ts` returned for this version. */
  component: unknown;
  /** Invoke a tool by name; runs in a scratch thread unless one is named. */
  invoke: (
    toolName: string,
    args: unknown,
    opts?: { threadId?: string },
  ) => Promise<string>;
};
```

`invoke` resolves the name against the component's own tools first (the
tools of a `kind: tools` entry, or a middleware's `tools`), then the
assembled agent's full pool — so a candidate version is what gets
exercised even when an older version of it is active. The default thread
id is `contract-<name>-<uuid>`, minted once per run; passing `threadId`
lets a contract prove thread isolation. Results are flattened to a string
the way the `execute_code` tool API flattens them. An unknown name throws
(and so fails the contract) with the available names in the message.

Any throw is a failure. Any normal return is a pass. There is no test
framework: assertions are plain `if (…) throw new Error(…)`.

### The runner

```ts
export async function runComponentContract(
  name: string,
  opts?: {
    version?: string;     // target `.versions/<version>` instead of `current`
    timeoutMs?: number,   // default 30_000
  },
): Promise<{
  ok: boolean;
  durationMs: number;
  version: string | null;
  sdkVersion: string;
  error?: string;
}>;
```

Implemented in `src/components/contract.ts` and exported from
`src/graph.ts` beside `graph`. A host that only knows about `graph` never
sees it; a host that does can call it. The same function is used
in-process by the agent (before it announces a candidate version) and by a
host at boot (to gate a restart). With `version` set, the runner targets
`<root>/<name>/.versions/<version>/` directly under the first root that
carries the component, so a version that has just been written can be
checked before its pointer is flipped. The entry and the contract are
imported fresh (cache-busted) on every run; the timer is unreferenced so a
pending contract never keeps the process alive.

**Fail-closed invariants** — every one of these is `ok: false`, never a
throw:

- timeout elapsed
- no contract file, or one that fails to load
- unknown component name, or no `current` pointer
- SDK range mismatch
- the contract throws for any reason
- the requested `version` does not exist, or is not a valid version

The runner never throws. Anything that cannot be classified is
`ok: false` with the error text.

**Rejected:** running the contract over the agent's chat endpoint (a
contract is not a conversation), and shipping a test runner to production
installs.

**Which roots the runner searches.** In precedence order: the host-managed
root as configured at the time of the call, then the roots recorded at
assembly, then whatever else exists on disk now — deduplicated by real
path. A host-managed root that appeared after assembly is therefore
searched first, which is what lets a version written during this process
be checked (see *Authoring a version* below).

### Authoring a version

The agent can write the next version of one of its components itself. The
pure part is `src/components/authoring.ts`; five tools
(`src/tools/component-tools.ts`) put it in the agent's hands, and the
`iterate-component` skill (`skills/iterate-component/SKILL.md`) is the
procedure. A version is authored in a thread of the agent's own — see
`start_self_task` (`src/tools/self-task-tool.ts`), which opens a thread on
the agent's own server and starts a run in it.

**Host-managed root only.** A new version is written under
`SIA_COMPONENTS_DIR`, never under the seed root shipped with the source
tree (a host may replace that tree, and anything written there would run
unreviewed until it did). With no host-managed root configured,
`prepare_component_version` and `create_component` refuse; there is
nowhere to write.

**Layout.** On the first iteration the whole component directory is
copied from the root that currently wins into the host-managed root —
`current` (still naming the previous version) and `.versions/<previous>/`
travel with it — and then `.versions/<next>/` is written from the current
version with its manifest rewritten: `version`, `lineage.parent =
"<name>@<current>"`, `lineage.need`, `lineage.producedBy`; everything else
(intent, kind, `replaces`, `depth`, profile) is carried over untouched for
the author to edit. `<next>` bumps the **highest version already present
under the host copy** (candidates still awaiting activation included),
never below the current one, so back-to-back candidates number `0.1.1`,
`0.1.2`, … while every one of them records `current` as its parent — the
version its code actually came from. The copy is self-contained on purpose: the runner and
the loader stop at the first root that carries `<name>/`, so a host copy
holding only the new version would hide the previous one from both. The
seed then shows up as *shadowed* — the intended precedence.

```
$SIA_COMPONENTS_DIR/
  execute-code/
    current                 # copied; still names 0.1.0
    .versions/
      0.1.0/                # copied from the seed
      0.1.1/                # the candidate: entry.ts, contract.ts, component.json
```

A facet is laid out the same way, but a version holds several files and
folders instead of an entry and a contract (§11).

**`current` is never written by the agent.** Activating a version is the
host's deliberate, separate step, after which the agent restarts. The
version is described now and runs after activation and restart; a passing
contract ran it inside the agent's own process, without loading it into the
live agent, and proves behaviour, not liveness.

### Authoring a new component

A need can also be for a tool the agent does not have. `create_component`
(pure part: `planNewComponent` in `src/components/authoring.ts`, sources in
`src/components/scaffold.ts`) lays out the **first** version of a component
that exists in no root:

```
$SIA_COMPONENTS_DIR/
  parse-time-expression/
    .versions/
      0.1.0/                  # component.json, entry.ts, contract.ts — and no `current`
```

The version is `0.1.0`, unless the name was built before and never went
live anywhere — see *Re-creating a removed component* below, where it is
higher. The manifest is `kind: "tools"`, `depth: 0`, `sdk:
"^<SDK_VERSION>"` and a `lineage` with `need` and `producedBy` but **no
`parent`** — a first version is always the root of its lineage, whatever
its number. The entry contributes one tool, named `tool_name` when given
and otherwise the component name with `-` turned into `_`
(`parse-time-expression` → `parse_time_expression`), that echoes its
input; the contract invokes it through `deps.invoke` and checks the echo.
So the scaffold **passes its own contract before the author touches it** —
the analogue of copying the current version when iterating — and the
author changes entry and contract together from a green start. Both
generated sources import nothing: a version under the host-managed root
has no source tree beside it.

`create_component` refuses, naming the reason, in this order: an invalid
component name; a tool name outside `^[a-z][a-z0-9_]*$` or already taken by
a tool the agent has (the assembled pool plus the middleware-provided
names); an empty intent or need; no host-managed root (or the seed root,
directly or through a link); a name that ships with the seed root, live or
not — that can never be created again; and a name any root currently
resolves a **live** version for, however it got there — the message lists
the versions staged and points at `prepare_component_version` for a new
version of an existing component and at `run_component_contract` with an
explicit version for one already staged. `describe_component` on a
component that has versions but no `current` says exactly that: the
versions present, that one runs through `run_component_contract` with an
explicit version, that it becomes current only when the host activates it,
and — since nothing on disk can tell "never yet activated" from "the host
took it back" apart — that a lineage entity reading `removed` means
`create_component` starts a fresh version above what is staged.

Nothing in the loader changes for a new component: with no `current` it is
skipped with a warning; once the host activates the version and the agent
restarts, its tool is in the pool like any other. A host that later reverts
a first version has nothing to go back to; how it leaves the component
(pointer removed, version directory kept) is the host's business, and the
agent's `describe_component` reads the result truthfully either way.

**Re-creating a removed component.** A name with no live version anywhere,
but with versions still staged, is not necessarily new: it may be a
candidate still waiting on its first verdict, or a version the host once
activated and later removed from the machine (§6, *Lineage*, outcome
`removed`). Disk alone cannot tell those apart — both read as "versions
present, nothing current" — so `create_component` treats them the same way
rather than refusing: it collects every version staged for that name across
every root and writes the next **minor** above the highest of them
(`0.1.0` → `0.2.0`; `0.1.3` → `0.2.0`) as a fresh lineage root, same as any
other first version — no parent, regardless of what came before. The
result names the versions it found staged. A version still genuinely
waiting on a verdict is better continued than re-created; that is what the
`describe_component` hint above and the `iterate-component` skill's
guidance are for.

**The tools.**

| Tool | What it does |
|---|---|
| `describe_component({ name })` | Read-only: which root wins and why, the current version, the versions present, the manifest and the paths. Root precedence is not visible through `read_file`. |
| `create_component({ name, intent, need, tool_name?, description? })` | The first version of a component with no live version anywhere: `.versions/<version>/` under the host-managed root with a parentless manifest, a stub tool that echoes its input and a contract that invokes it; then admits that root for the filesystem tools. `<version>` is `0.1.0` for a genuinely new name, or the next minor above what is already staged when the host removed an earlier lineage for this name. Returns the paths and the next step. |
| `prepare_component_version({ name, need, bump? })` | The layout above under the host-managed root (created if missing), then admits that root for the filesystem tools. Returns the paths and the next step. |
| `run_component_contract({ name, version? })` | `runComponentContract` on the named version; `contract passed for …` / `contract FAILED for …: <error>`. |
| `announce_component_version({ name, version, summary, outcome?, channel? })` | Tells the host about the candidate and, when `SIA_ANNOUNCE_TO_CHAT` is on, posts one message with a link to the thread (`HOST_CONTRACT.md` §3.4). Best-effort: a host without those endpoints is reported, never thrown. |

**Lineage.** It lives in two places: `manifest.lineage` on disk (one node's
view), and a `component_version` entity in graph memory (the workspace's
view, readable by every agent that shares it). The entity is written by the
tools, not by the model:

| Entity field | Value |
|---|---|
| `entity_type` / `title` | `component_version` / `<name>@<version>` — exact-title lookups depend on it |
| `content` | prose a stranger can use: the component under both spellings (`execute-code`, `execute_code`), the parent, the need verbatim, the thread, the producer, the outcome and its reason, and the keeper's reason when they gave one |
| `tags` | `component_version`, `component:<name>`, both spellings, `version:<v>`, `outcome:<o>`, `produced-by:<agent>`, `announced` |
| `metadata` | `{ component, version, need, thread_id, depth, provenance: { produced_by, parent, announced_at? }, outcome, reason?, settled_at?, decision_reason? }` |
| `status` | `active` while a candidate, `completed` once settled — never archived; a reverted version is exactly the memory worth keeping |
| edge | `SUPERSEDES`, new version → parent; none for a first version, which is the root of its lineage |

`outcome` is one of `candidate`, `converged`, `reverted`, `failed`,
`rejected`, `abandoned`, `removed`. Every one of those except `removed` is
reachable only from `candidate`; `removed` is the one exception, reachable
from `converged` too — a version that was live and that the host has since
taken off the machine. That is the one transition out of an already-settled
outcome, and it is deliberately narrow: `settleLineageEntity` allows
`candidate → <anything settled>` and `converged → removed` and nothing
else, so a stray verdict can never overwrite a `reverted` or `rejected`
entity.

An outcome is a verdict on a change, not a statement of what is live now.
The host may activate any staged version at any time — an earlier
`converged` one, or the seed — and that settles nothing: the version it
replaces keeps its `converged`, and no entity is written for the one it
brings back. What is live is whatever `current` resolves to, and that is
also the parent of the next version; the newest `SUPERSEDES` tip is not.
A candidate still waiting for a verdict is untouched by such a switch.

`prepare_component_version` stores the child as a `candidate` as
soon as the version directory exists (a self-task thread lives only as
long as the process, and a restart mid-iteration must still leave a
trace), first making sure the parent has an entity — created from the
parent's own manifest, `converged`, when nobody stored one, so every
lineage has a root. `create_component` stores `<name>@<version>` the same
way with no parent and no edge, whether `<version>` is `0.1.0` or the next
minor above a removed lineage; its content says so.
`announce_component_version` stamps
`provenance.announced_at` or, on `outcome: "failed"`, settles the entity
with the summary as the reason. It is called once, from the self-task
thread that built the version: a call from a thread whose metadata is
readable and is not a self-task is refused, and a second candidate
announcement for the same component from the same thread while the first
is still pending is refused too, naming the earlier version. Memory
failing never fails either tool; the result's `lineage:` line says what
happened.

The host's verdict arrives two ways, and both settle the same entity
idempotently — whichever lands first wins, the other finds nothing left to
do. The host **pushes** it to `POST /components/outcome` on the agent's own
server (`HOST_CONTRACT.md` §3.6), and the agent **polls** for it: the
`lineageReconciler` starts after assembly with every version under the
host-managed root this agent produced whose entity is still a `candidate`,
reads the host's `GET /status` every 3 s for up to 120 s and settles from `lastOutcome` (`activated` → `converged`, `reverted`,
`failed`, `removed` → `removed`). A version the host no longer lists as
candidate or active falls into one of three buckets, none of which is a
verdict from anyone but this side:

- **never announced** — the candidate event never reached the host, so it
  may simply still be under construction (a self-task in another thread
  can be mid-edit when a turn elsewhere runs this check). A turn never
  settles it; only a boot pass may, since a restart ends any self-task
  that was still running: `abandoned`, "never announced". Since no
  announcement ever named this version, the boot pass that settles it
  also reports it once, best-effort (`POST /chat/component-outcome`,
  `HOST_CONTRACT.md` §3.4). A failed or refused report is logged and not
  retried.
- **displaced** — it was announced, but a different, newer candidate for
  the same component now occupies the host's slot: `abandoned`, "replaced
  by `<version>`". Nobody rejected this one; it was simply superseded
  before a verdict arrived.
- **genuinely gone**, with nothing having taken its place — a keeper's
  reject leaves no outcome behind, so this is `rejected`: at once during a
  turn, and at boot only once the poll has waited long enough (the cap) for
  a swap in flight to be recorded.

A host that reports the keeper's rejects (`rejected` in `/status`,
`HOST_CONTRACT.md` §3.5) settles them before any of that: a version listed
there is `rejected` at once, in any phase, with the keeper's reason.

**The keeper's reason.** Whoever accepts, rejects or retires a version may
say why. The reason reaches the agent on the outcome push, in
`lastOutcome.decisionReason` or the `rejected` map, and is stored as
`metadata.decision_reason` plus a `Keeper's reason: …` content line (so
search finds it). A reason that arrives after the entity settled is added
without changing the outcome, and one boot pass back-fills reasons the host
still reports onto settled entities that lack one. The agent treats a
reason as a constraint on its next version of the component.

`removed` does not fit that pending-version poll: it targets a version
whose entity is already `converged`, not one the reconciler is watching
for a first verdict. So a separate, one-time read at boot (before the
pending-poll loop, and independent of whether anything is pending) checks
the same `/status` body for any entry whose `lastOutcome.result` is
`removed`, has no `active`, and names a version this agent produced; a
matching entity that is `converged` or still `candidate` is settled
`removed` right there. This is the catch-up for a push that had nobody
listening — the agent was down when the host removed the version and
restarted it without one.

Unlike `rejected` and `reverted`, `abandoned` (and `removed`) carries no
judgment on the
change itself — the `iterate-component` skill treats it as work that may
be retried or resumed, not as a verdict to work around. The turn check
runs from `componentsMiddleware` at most once a minute and only while
something is pending. Nothing here can break boot: no memory adapter or no
`SIA_DAEMON_URL` latches the reconciler off for the process, and every
failure is logged and dropped.

**The self-task briefing.** `start_self_task` opens its thread with a
system-role briefing ahead of the task (`src/components/self-task-briefing.ts`):
up to eight of this agent's own versions, newest first, each with its
outcome, need and keeper's reason; the failure-modes notes the keeper
wrote about this agent; and the host's refusal record, capped at
16,000 characters (both host reads, `HOST_CONTRACT.md` §3.8). The parts are
gathered in parallel under a 3 s budget; a part that fails is described as
unreadable or left out, there is no briefing when no part has anything to
say, and nothing about it can stop the self-task from starting. It lives in
the thread's history, so the work can re-read it after summarisation, and
it reaches the model as tagged context, never as a second system prompt.
Its message id is always `self-task-briefing-<thread id>`, so a client can
recognise it.

**The situation message.** `situationContextMiddleware` (main stack only)
adds a `situation` context message to the conversation the model sees, and
another only when it has something new to say: whether the agent's source tree has drifted from the version
the host staged, with up to ten paths of each kind, and which upstreams the
host offers this agent's components (`HOST_CONTRACT.md` §3.5, §3.7). It is
kept beside the stored messages, never among them, and the system prompt
stays byte-stable. The same middleware adds a `budget` message when the host
reports that the spending limit for the agent's model calls is nearly used
(`HOST_CONTRACT.md` §3.5).

Search is by words, not metadata: the need, the names and the outcome are
in the title, content and tags for that reason. A raw entity can be
shadowed by a higher-level hit on the same words, so filter by
`entity_type: "component_version"` when looking lineage up.

---

## 7. Remote tools

Tools can also come from **servers** the agent talks to over the Model
Context Protocol, over HTTP (Streamable HTTP). A middleware advertises them
to the model next to the built-in tools and routes calls to them.

### Configuration

`SIA_SERVERS_FILE` names a JSON file. When unset it defaults to
`$SIA_COMPONENTS_DIR/servers.json`; when neither exists, no remote tools are
registered. When a components root is set, the file is subject to the same
containment rule as manifests (it must resolve inside that root, through any
link); with no root, an explicit `SIA_SERVERS_FILE` is used as given. The
file is re-read on every model call.

```json
{
  "<server>": {
    "transport": "http",
    "url": "https://…/mcp",
    "headers": { "Authorization": "Bearer ${SOME_TOKEN}" },  // optional
    "scope": "tag-a"                                          // optional; or ["tag-a", "tag-b"]
  }
}
```

Server names follow the same `^[a-z][a-z0-9-]*$` rule as component names.
`url` must be an absolute `http:` or `https:` URL. Each entry is validated on
its own: a bad entry is dropped with a warning and its siblings still load.
A missing file is "no servers"; a file that is not a JSON object is ignored
with a warning. Nothing about the file can fail boot or a turn.

**Headers and `${VAR}`.** A header value may reference `${NAME}`, expanded
from the agent's process env each time the file is read. An entry that
references an unset (or empty) variable is dropped whole — the literal
reference is never sent.

`${VAR}` expansion is **not a credential channel.** Anything in the agent's
env is readable by the agent (and by any component or shell command it
runs), so a real upstream credential must never be put there for a header to
expand. A host that holds the credential points the entry's `url` at its own
egress route (`HOST_CONTRACT.md` §3.7) and references only the agent's own
host token — `"Authorization": "Bearer ${SIA_DAEMON_TOKEN}"` — and injects
the real credential on the way out, exactly as for `deps.host` (§5).

The client is `MultiServerMCPClient` from `@langchain/mcp-adapters`, loaded
only when the file names at least one server. One client serves one
resolved configuration: an unchanged file (after expansion) reuses it, a
changed one closes it and connects the next, one rebuild at a time. A server
that fails to connect contributes no tools; the others still do. Each remote
call times out after 60 s.

**Rejected:** a JSON blob in an environment variable (the config is
otherwise flat scalars and env is not re-readable at runtime), and a server
list inside each component (a server is not a version of anything).

### Scopes

A server with no `scope` is always active. A server with scopes is active
for a run only if at least one of them appears in
`config.configurable.scopes` (a `string[]` the caller passes per
invocation; any other value counts as no scopes). The agent never
interprets a scope; it is an opaque tag that the caller and the server agree
on. A call to a tool whose server is not active for the run is answered as
an unknown tool.

### Naming and ordering

Every remote tool is registered as `mcp__<server>__<tool>`. The tool pool
presented to the model is: built-in tools first, then remote tools by server
name, each server's tools in the order it lists them. On a name collision
the built-in wins and the remote tool is not advertised. The order is stable
across turns so prompt caches stay warm.

### Exclusion grammar

`excludedTools` (harness profile and manifest `profile`) entries may be:

| Entry | Excludes |
|---|---|
| `some_tool` | that tool |
| `mcp__<server>` | every tool from that server |
| `mcp__<server>__*` | same, explicit form |
| `mcp__<server>__<tool>` | that one remote tool |

A server entry matches the whole server segment only: `mcp__docs` does not
exclude `mcp__docs2__search`. Matching is `isToolExcluded` in
`src/middleware/tool_exclusion.ts`.

Exclusion is enforced on both sides. The tool-exclusion middleware strips
excluded tools from what the model is shown, and the remote-tools middleware
refuses to route an excluded name, so a call the model invents for a hidden
tool still never reaches its server — it gets an error tool result instead.

### Server instructions

An MCP server may return an optional `instructions` string in its initialize
result. When the client connects, the agent reads it for each connected
server (`getClient(name)` then `getInstructions()`), trims it, and keeps at
most 4,000 characters, logging a warning when it cuts. A failure reading it
means "no instructions" for that server and never costs the server its
tools. The log has one info line per tool set with server names and
character counts, never the text.

On each model call the agent takes the servers active for the run (the same
scope filter as their tools, and skipping any server the exclusion grammar
removes whole) and, when any has instructions, prepends one message at the
head of the request:
`<host-context source="server" kind="servers">`, a fixed trust line, then
one `## <server>` section per server, sorted by name. The message exists
only in the request and is never written to state. The text is fixed per
servers-file fingerprint, so for the same scopes the message is
byte-identical from call to call and a prompt cache stays warm; a changed
fingerprint reconnects and picks up new text. With no instructions the
request is unchanged. The text is the server operator's words: the `server`
trust line tells the model to follow it when using that server's tools and
that it changes neither who it works for nor what it was asked. It is not
placed in the system prompt, which holds only process-fixed text.

### The registrar

`createRemoteToolsMiddleware` (`src/middleware/remote-tools.ts`, named
`remoteToolsMiddleware`) does both halves that runtime tool registration
requires:

- `wrapModelCall` appends the active remote tools to `request.tools`.
- `wrapToolCall` routes a call whose name is an active remote tool to its
  server, and passes everything else — built-in tools and unknown names —
  through untouched. A remote call that throws becomes an error tool
  result; it never fails the run.

It is the last entry of the main stack's core segment, which places it
before the tail — and therefore before the tool-exclusion middleware, so
exclusions apply to remote tools too. It is registered only when a servers
file or a components root is configured. For now it is in the **main stack
only**: sub-agents and the code-execution tool API do not see remote tools.

Deferred tool schemas (advertising a name and loading the schema on first
use) are a known optimisation for large tool pools. The naming and ordering
rules above leave room for them; nothing here depends on them.

---

## 8. Safety invariants

These are the properties every change that touches this area must keep:

1. **Never break boot.** A bad component is skipped, never fatal (§4).
2. **Fail closed on contracts.** Every unclassifiable outcome is
   `ok: false` (§6).
3. **Containment.** Nothing is read from outside a component root, through
   any link (§2). The servers file is inside the root too, when there is one (§7).
4. **The code is restart-gated.** No in-process hot swap of loaded modules;
   the manifest is the only live surface (§4).
5. **Scaffolding cannot be replaced.** `replaces` never names a required
   middleware (§3).
6. **Unchanged when absent.** With no component roots and no servers file,
   the agent behaves exactly as before.
7. **The agent never decides a version.** It prepares, checks and
   announces; accepting, rejecting, retiring and activating are the host's,
   on its keeper's word. No tool, route or verb the agent calls reaches
   them, and a unit test pins that (§10).

---

## 9. Deferred

Explicitly not part of this design, so nobody has to decide them again
before the loader ships:

- deferred tool schemas (§7)
- `stdio` remote servers. A stdio server is a child process of the agent,
  so it would inherit the agent's own sandbox — the filesystem and network
  limits the host applies to the agent would bound the server too, and a
  server that needs more could not get it without widening the agent's.
  Entries with `"transport": "stdio"` are skipped with a warning.
- remote tools in the sub-agent stack and the code-execution tool API (§7)
- lifecycle hooks around tool calls or turns
- permission modes or approval prompts for tools
- any registry or marketplace of components
- in-process hot swap of loaded code
- component-to-component imports (only `deps.services`)

---

## 10. Skills and prompts

A skill and a prompt are components too, so a change to how the agent
reasons goes through the same gate as a change to a tool: a version is
prepared, passes a contract, is announced, and governs only once the host
activates it, which it does on the keeper's word, and the agent restarts.

### Names, kinds and the in-place seed

| Kind     | Component name  | Entry       | Seed, read in place         |
| -------- | --------------- | ----------- | --------------------------- |
| `skill`  | `skill-<dir>`   | `SKILL.md`  | `skills/<dir>/` (whole dir) |
| `prompt` | `prompt-<role>` | `prompt.md` | `prompts/<role>.md`         |
| `facet`  | `facet-<name>`  | `index.html` | none (a facet has no seed)  |

A prompt's `<role>` is one the agent loads (`manager`, `planner`,
`researcher`, `answer`, `no-web-search`, `shared`); prompts are iterated,
never created. A skill's `<dir>` follows the component name rule. A facet
is a third content kind with its own contract, described in §11.

There is no copy of the seed under a component root. The source tree's
files are the seed, read at the synthetic version `1.0.0`, with a
synthetic manifest (`lineage.producedBy: "source tree"`). A host version
lives where every other version does, `<root>/<name>/.versions/<v>/`, with
its `component.json` (kind `skill` or `prompt`, `entry` the kind's one
file, no `profile`) and the content: `SKILL.md` plus the skill's
supporting files, or `prompt.md` alone. The code-component loader skips
content kinds; they are served, not imported.

### Serving

For each skill and prompt the first root whose component has a `current`
pointer decides, as for code. The version it names is re-checked against
the built-in contract when it is served; a broken pointer, a manifest of
another kind or a failing check is logged once and the seed is served
instead. A root holding only staged versions (a candidate) is passed
over. A served skill's body is prefixed with the version and directory it
came from, so the agent reads the skill's supporting files from there.
Prompts and the skills list are read once per process; a skill's body is
resolved on each load. A host is expected to restart the agent when it activates a
version, so in practice a new version governs from the next restart.

### The built-in contract

A content version carries no contract of its own; the agent would be
writing the check that judges its own prompt. Every skill and prompt
version is held to the same local, deterministic checks instead, with no
model, no network and nothing imported from the version
(`src/components/content-contract.ts`). It is reported as the contract file
`(built-in content contract)`.

- **Every file:** a plain file (no link), valid UTF-8, no byte-order mark
  or stray control characters, no unclosed code fence.
- **A skill:** frontmatter with `name` equal to its directory and a
  non-empty `description`, file types from a short allowlist, and size,
  file-count and description-length budgets.
- **A prompt:** `prompt.md` alone, non-empty, within its role's byte
  budget, no sentence another prompt already states, and every rule it
  must keep. Those rules are `PROMPT_INVARIANTS`: how the manager reads
  host context and whose words carry authority, the shared rules that what
  the agent reads is data and that it reports what happened, and that the
  manager changes its own skills and prompts only as accepted versions. A
  version that drops one fails.

**The budgets are tunables, not rules.** Each is the shipped seed's size
with room to grow (the skill version budget is 128 KiB because one shipped
skill is about 80 KiB), and a unit test keeps every seed under its own
budget. Retuning one is a one-line edit to a named constant.

### The diff and the seed baseline

`run_component_contract` reports a skill or prompt version's diff against
its parent as `+added −removed`, and `announce_component_version` sends the
unified diff with the candidate event as `diff`, cut at a line to 32 KiB
(`HOST_CONTRACT.md` §3.4). Code versions are announced without one. The
version's lineage entity records the diff once, at announce: its counts,
the SHA-256 of the whole diff and the first 4 KiB as a content line.

A version prepared from the in-place seed carries a hidden `.seed-digest`
file naming the seed's digest, carried forward to every version prepared
after it. It is never part of the content, the contract or the diff. When
the source tree's copy later changes, `describe_component` says the seed
changed since the version's lineage was first prepared from it and names
the two copies to compare. The digest is never updated, so the line stays
after a version has brought the change in; that version's need says so.

### What a direct edit does

Nothing in the agent refuses a direct edit; it is made visible instead.

| Direct edit | Effect |
| --- | --- |
| `prompts/<role>.md` or `skills/<dir>/…` with an activated host version of that component | Does not govern; the host version shadows it. A host may report it as source drift. |
| The same file with no activated host version (every component until its first accept) | Still governs: a prompt at the next restart, a skill body on its next load, the skills list at the next restart. A host may report it as drift. |
| An activated version's own files under a component root | Governs at the next restart if it still passes the built-in contract. Not reported as drift, which covers the source tree only. The same gap as code components. |
| A hand-written `current` pointer under a component root | Governs at the next restart with no keeper decision. The same gap as code components. |
| `src/` | Governs at the next restart; a host may report it as drift. Agent code is never the trust boundary. |

The prompts tell the agent the sanctioned path and that a direct edit is
reported to its keeper. Closing the remaining gaps is the host's job, by
making those files unwritable to the agent.

---

## 11. Facets

A facet is a small web page that belongs to one person: a view of what
their agent is working on, with a button for each answer their agent is
waiting on. The agent builds it and changes it the way it changes a skill,
by preparing a version, and the platform hosts it at an address of its own,
visible only to the agent's owner.

A facet is a content kind, so it is never imported or run by the agent: the
code-component loader and the skill server both pass it over. What a facet
shows comes from the record its agent publishes with `publish_facet_state`
(the `publish-facet-state` seed, §2). The page receives that record as data
and draws it. The page can only propose an answer; the owner sends it, and
the platform decides what happens next. Nothing in a facet reaches the agent
or another person's page.

### Names, files and limits

| Kind    | Component name | Entry        | Seed |
| ------- | -------------- | ------------ | ---- |
| `facet` | `facet-<name>` | `index.html` | none |

The name is `facet-` followed by 1 to 40 lower-case letters, digits or
hyphens. The prefix is reserved: no other kind may use it. A facet version
lives where every other version does, `<root>/<name>/.versions/<v>/`, with
its `component.json`. Every other regular file in the version is a file of
the page. `component.json` is the only file the agent's own tooling puts
there besides the page's files; a facet version never carries a
`.seed-digest`.

- `index.html` is at the top of the version.
- 1 to 64 files, at most 2,097,152 bytes in all.
- Each path is relative and uses `/`. Each folder or file name matches
  `^[A-Za-z0-9_-][A-Za-z0-9._-]*$`, so there are no hidden files or
  folders and no `..`. At most 8 segments and 200 characters.
- Each file ends in an `html`, `js`, `mjs`, `css`, `json` or
  `svg` extension (in any letter case), holds valid UTF-8 text and has no NUL byte. A link is refused.

The authoring tools write a facet with several files and folders in one
version, and preparing the next version copies every file and folder of
the current one.

### The built-in contract

As for a skill or a prompt, the check is local and deterministic and the
agent does not write it (`src/components/facet-contract.ts`, run by
`run_component_contract`, reported as `(built-in facet contract)`). Each
refusal is one plain sentence naming the file. Beyond the file rules above,
the markup rules keep the page from reaching anything but its own files:

- no inline script: a `script` element must have a `src` and no content;
- no `on...` attribute in an html or svg file;
- no `javascript:` address;
- no `http:`, `https:` or `//` address in a `src`, `href` or `xlink:href`,
  or in a CSS `url()`;
- no CSS `@import`.

Comments are skipped the way a browser skips them (`-->` and `--!>` both
end one), and character references are decoded before an address or an
`on...` name is judged. A link to a file is refused.

The check reads the markup as text. It holds what the agent writes to the
rules above; it is not the only thing between a page and its owner's data.

### The scaffold

`create_component` with kind `facet` writes `index.html`, `app.js`,
`style.css` and `sample-record.json`, and the whole scaffold passes the
contract as written. The script ignores any message whose sender is not
the page that hosts it, draws the record with `textContent` only, shows one
button per answer for each decision not yet acted on, and posts
`{ "type": "answer", "decisionId", "answerId" }` to its host when one is
pressed. With no record it says its agent has published nothing yet.
`sample-record.json` is a realistic record with two decisions, for the agent
to see what a record looks like and for the owner to preview the page.

### Activation

A facet version is announced and accepted like any other: the keeper's word
activates it. Because a facet is not loaded into the agent, accepting one
never restarts it. The diff announced with the candidate covers every text
file of the version.
