# CLAUDE.md

Codebase documentation for software engineering agents working on this
repo — human contributors using Claude Code, the SIA agent itself when
self-modifying, or any other coding agent. Keep this file accurate; it
is the entry point every agent reads first.

For deeper detail, see the files under `docs/` linked throughout.

## What this repo is

`@sia-web/agent` — the SIA agent runtime, built for
standalone use and open-source contribution. The agent is a
LangGraph-based deep agent: a single LLM orchestrator that composes
behavior through stacked middleware and delegates structured sub-tasks
to specialized sub-agents.

**Scope:** just the agent. No HTTP server, no daemon, no database, no
web frontend. The agent consumes a small host contract (env vars at
spawn + one optional HTTP endpoint for usage events) and can
run anywhere a LangGraph agent can run. The host contract is documented
in [`docs/HOST_CONTRACT.md`](docs/HOST_CONTRACT.md).

**Self-modification is a first-class use case.** The prompts in
`prompts/` and skills in `skills/` are designed to be edited — by
humans and by the agent itself. Changes to those files are behavioral
changes to the agent, not just documentation updates.

## Quick start commands

```bash
yarn install
yarn build              # tsc → dist/
yarn dev                # tsx watch src/index.ts
yarn test               # unit + debugging suites (integration is gated)
yarn test:integration   # RUN_INTEGRATION=true jest tests/integration
yarn lint               # eslint src
yarn typecheck          # tsc --noEmit
```

Standalone run requires only an LLM API key — copy `.env.example` to
`.env` and fill in `OPENROUTER_API_KEY` plus at least one model tier.

## Layout

```
src/                     # agent source
├── graph.ts             # LangGraph entry — exports `graph`
├── agent.ts             # createDeepAgent — middleware composition
├── deep-agent-setup.ts  # createDeepAgentWithDefaults — standard wiring
├── sub-agents.ts        # plan / research / answer sub-agent specs
├── system-prompts.ts    # loads prompts from /prompts
├── backend-config.ts    # default filesystem backend factory
├── backends/            # filesystem backend implementations
├── code-execution/      # TS/JS execution via tsx (plain child process, not sandboxed)
├── code-interpreter/    # opt-in QuickJS WASM REPL (`eval`), vendored from @langchain/quickjs
├── components/          # on-disk component loader, SDK, contract runner
├── config/              # env-driven config loader + model factories
├── middleware/          # all middleware
├── permissions/         # first-match-wins path rules for the file tools
├── profiles/            # harness profiles
├── schemas/             # zod schemas
├── subagents/           # sub-agent runtime infra
├── tools/               # tool definitions
├── types/               # shared types
├── utils/               # shared utilities
├── vendor/              # vendored code
└── web-search/          # Tavily backend
components/              # seed component versions (execute-code, image-generation, watch-video, publish-facet-state)
prompts/                 # system prompts: manager, planner, researcher, answer, plus shared and no-web-search
skills/                  # extended capabilities loaded on demand
scripts/                 # maintenance scripts (prompt budget, seed sync)
tests/                   # unit, integration, debugging
docs/                    # reference documentation
```

## Core documentation

| File | Purpose |
|---|---|
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Runtime, middleware composition order, sub-agent stack |
| [`docs/HOST_CONTRACT.md`](docs/HOST_CONTRACT.md) | Env-var schema + the usage-events endpoint (`SIAD_EVENTS_URL`) + the `/rpc/call` graph-memory endpoint + `/egress` to host-held upstream credentials |
| [`docs/COMPONENTS.md`](docs/COMPONENTS.md) | Versioned on-disk components: manifest, dependency-injected entry, contract runner, remote tool servers + scopes |
| [`docs/ENVIRONMENT.md`](docs/ENVIRONMENT.md) | Every env var the agent reads, grounded in `src/config/loader.ts` |
| [`docs/GRAPH_MEMORY.md`](docs/GRAPH_MEMORY.md) | Memory tool surface |
| [`docs/UPDATE_WORKFLOW.md`](docs/UPDATE_WORKFLOW.md) | Playbook for pulling DeepAgents upstream updates |
| [`docs/AGENT_ARCHITECTURE_SEARCH.md`](docs/AGENT_ARCHITECTURE_SEARCH.md) | Survey of agent design patterns — reference when considering architectural changes |
| [`docs/DEPENDENCY_UPDATES.md`](docs/DEPENDENCY_UPDATES.md) | Dependabot merge policy — what auto-merges vs what needs manual review |

## Agent runtime

Built on LangChain Deep Agents (`createDeepAgent`) on top of LangGraph.

- Entry: `src/graph.ts` exports `graph`, referenced by `langgraph.json`.
- Standard factory: `createDeepAgentWithDefaults` in
  `src/deep-agent-setup.ts` resolves the project root, builds the
  orchestrator LLM, assembles tools and middleware, and lazy-loads
  sub-agents.
- State: `MessagesAnnotation` — messages with a built-in reducer that
  deduplicates and overwrites by message ID. Prevents duplicates during
  streaming.

## Sub-agents

Three default specialists, plus an auto-added `general-purpose`:

| Sub-agent | Defined in | Role |
|---|---|---|
| `plan` | `src/sub-agents.ts:getPlanSubAgent` | High-level planning, complex task decomposition |
| `research` | `src/sub-agents.ts:getResearchSubAgent` | Codebase exploration, analysis |
| `answer` | `src/sub-agents.ts:getAnswerSubAgent` | Synthesis and final responses |
| `general-purpose` | auto-added | Default fallback for tasks that don't match a specialist |

Sub-agents are lazy-loaded. The `task` tool delegates work to them with
context isolation; multiple `task` calls in one LLM response run as
concurrent Pregel supersteps. Restricted tool sets per role live in
`src/tools/tool-sets.ts`.

## Available tools

Middleware-based architecture in `src/middleware/`. Tools surfaced to
the orchestrator:

- **Filesystem** (`fs.ts`): `ls`, `read_file`, `write_file`, `edit_file`,
  `glob`, `grep`. `createFilesystemMiddleware`/`createFilesystemTools`
  accept a `permissions` policy (first-match-wins `FilesystemPermission`
  rules, allow-all default; see `src/permissions/`) and an `enabledTools`
  allowlist (`read_file` always included). Backends implement protocol
  **v2** — every read-style method returns a structured `{ ..., error? }`
  Result (see [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#protocol-v2-structured-result-returns)).
  `read_file` returns a PDF's text; an image or a scanned PDF is shown to
  the model for that turn by `file-view.ts`, never stored in the
  conversation (see [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#files-the-model-looks-at)).
- **Search** (`custom-tools.ts`): `search` — ripgrep-based codebase
  search
- **Bash** (`tools/bash-tool.ts`, `tools/bash-jobs.ts`): `bash` — shell
  command execution; output over 30,000 characters keeps its start and end,
  and a timed-out command returns the output it had. `run_in_background`
  starts a command detached in its own process group with its output in a
  log file under the temp directory and its exit code in a file beside it;
  `bash_output` reads a job's status and new output (optionally waiting),
  `bash_kill` stops its whole process group. A job belongs to the thread
  that started it (a call with no thread id cannot start one), at most four
  per thread run at once, and each is stopped after six hours. On POSIX each
  job's shell carries a watchdog that checks every 2 seconds that the agent
  still exists and, once it does not, ends the job's process group (TERM,
  then KILL about 5 seconds later), so a job ends within a few seconds after
  the agent stops, however it stops. Windows has no process groups: the
  host's job object ends the agent's descendants there. An exit hook is a
  second line of defence.
- **Web** (`tools/web-search-tool.ts`): `web_search`, `web_extract`,
  `web_crawl`, `web_map` over Tavily. Registered all-or-nothing: with no
  `TAVILY_API_KEY` none of the four is advertised, and the
  `no-web-search` prompt says so.
- **Task Delegation** (`subagents.ts`): `task` — delegate to sub-agents
  with context isolation
- **Skills** (`skills.ts`): `load_skill` — dynamically load a skill by
  name (progressive disclosure)
- **Checklists** (`tools/checklist-tools.ts`): `create_checklist`,
  `check_item`, `get_checklist`, and others (a deferred group, below)
- **Self-task** (`tools/self-task-tool.ts`): `start_self_task` — open a
  thread on the agent's own server and start a run in it (background
  work; one per conversation, no nesting). The server URL comes from
  `SIA_SERVER_URL`, else the agent's own `--port`, else `:2024`.
- **Component authoring** (`tools/component-tools.ts`, pure part in
  `components/authoring.ts`): `describe_component`, `create_component`
  (a new component's first version, or a new skill with kind `skill`),
  `prepare_component_version`, `run_component_contract`,
  `announce_component_version` — iterate a component version under
  `SIA_COMPONENTS_DIR` (never the seed root, never `current`); the
  `iterate-component` skill is the procedure. See
  [`docs/COMPONENTS.md`](docs/COMPONENTS.md) §6 *Authoring a version*.
- **Code Execution** (`components/execute-code`, the seed component;
  `code-execution.ts` is its bundled twin): `execute_code` —
  TypeScript/JavaScript via `tsx` (the default surface)
- **Images** (`components/image-generation`, a seed component of kind
  `tools`): `generate_image` — one image from a text prompt (and optional
  reference images) through OpenRouter's image API, saved under
  `.code-workspace/<thread>/images/`; `list_image_models` — the models
  and what each accepts and costs. Both exist only when the provider is
  OpenRouter and a key is set, and are advertised only after
  `load_skill("image")` (a deferred tool group). Looking at an image is
  `read_file`; editing a PNG is the `image` skill's `kit.ts`, run in
  `execute_code`. When the response carries a cost, the tool reports it
  to the host once through `deps.usage` (best-effort, never changing the
  result), so image spend is recorded with the agent's other usage.
- **Video** (`components/watch-video`, a seed component of kind `tools`):
  `watch_video` — asks a model that watches video (`OPENROUTER_VIDEO_MODEL`)
  a question and returns its answer in text. A link is sent as a link, a
  local video file inline (at most 50 MiB), still frames from one video
  as images. Video only: no audio. It exists only when the provider is
  OpenRouter and a key is set, and is advertised on every call then. The
  result starts with header lines (`Watched …`, `Mode:`, `Model:`,
  `Cost:`) that a reader may parse; `docs/COMPONENTS.md` §2 has the exact
  format. The cost is reported to the host once through `deps.usage`.
  `read_file` on a video file points at it, or says the provider can't
  watch video when it is absent.
- **Facet record** (`components/publish-facet-state`, a seed component of kind
  `tools`): `publish_facet_state` — `{ facet, record }`. Publishes the small
  JSON record a Facet page shows its owner (mainly `decisions`: questions the
  owner answers with a click). Offered to every agent, with no provider or
  key gate. It writes nothing: the record is the call's own arguments. A
  record the page would refuse (name, size over 48 KB, more than 20
  decisions, duplicate ids, control characters, bad answers) comes back as a
  `Not published: <reason>` line, and so does a call made inside a task.
  The result is one line, `Published to <facet> (<n> decisions, <k> KB)`.
- **Code Interpreter** (`src/code-interpreter/`, opt-in via
  `ENABLE_CODE_INTERPRETER=true`): `eval` — JavaScript in a sandboxed
  QuickJS WASM REPL with an in-REPL `task()` for parallel subagent
  fan-out. Vendored from `@langchain/quickjs`; see
  [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#code-interpreter-quickjs)
- **Memory** (`tools/memory-tools.ts`): graph-memory entity storage,
  search, retrieval, traversal, promotion. Eight tools wired in the
  default surface (`store_entity`, `retrieve_entity`, `search_entities`,
  `list_entities`, `update_entity_status`, `update_entity`,
  `promote_entities`, `traverse_graph`); see
  [`docs/GRAPH_MEMORY.md`](docs/GRAPH_MEMORY.md) for the full picture.
  Calls dispatch through `HostGraphMemoryAdapter`
  (`tools/host-graph-memory-adapter.ts`) to the host process at
  `SIA_DAEMON_URL`; workspace binding comes from
  `getConfig().runtime.workspaceId` (sourced from `SIA_WORKSPACE_ID`),
  the LLM never sees it as a parameter.
- **Logs** (`tools/log-tools.ts`): `search_logs`, `tail_logs`,
  `get_log_context`, `summarize_log_errors`. Thin pass-throughs to the host's `logs` service over `/rpc/call`
  (`docs/HOST_CONTRACT.md` §3.9): the agent parses nothing, the host
  applies the limits and returns text. The host decides what they may read.
  A tool never throws; a host without log
  reading (HTTP 403) gets a plain "needs an update" sentence. Orchestrator
  only.
- **Remote tools** (`remote-tools.ts`): tools from the HTTP tool servers
  the host lists in `SIA_SERVERS_FILE`, named `mcp__<server>__<tool>`. A
  server tagged with a scope is active only on runs the host marks with
  that scope. See [`docs/COMPONENTS.md`](docs/COMPONENTS.md) §7.

**Deferred tools** (`deferred-tools.ts`): some groups stay out of the
advertised list until their skill is loaded, and one line in the system
message names each group and its skill. The checklist tools follow
`load_skill("checklist")`, the image tools `load_skill("image")`, and the
component-building tools (`create_component`, `prepare_component_version`,
`run_component_contract`, `announce_component_version`)
`load_skill("iterate-component")`, in a self-task only.

## Middleware

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the full
composition order and per-middleware purpose. To add a middleware:
implement the `AgentMiddleware` interface and register it in
`src/agent.ts`.

Non-tool middleware worth knowing about:

- `knowledgeFormationMiddleware` — auto-extracts and stores learnings
  after tasks, and corrects a stored note in place when the run saw
  evidence that contradicts it (`docs/GRAPH_MEMORY.md`, "Correcting a
  stored note")
- `autoContinueMiddleware` — handles continuation when the model stops
  short
- `patchToolCallsMiddleware` — fixes dangling tool calls, ensures
  message history consistency
- `usageEventsMiddleware` — emits raw token usage to the host's
  usage-events endpoint (see [`HOST_CONTRACT.md`](docs/HOST_CONTRACT.md)).
  A component reports a paid call that is not a chat completion through
  `deps.usage.report`, which sends the same envelope with zero tokens, a
  `kind` and a `reportedCostUsd`
- `capExhaustionMiddleware` — reports a key that cannot spend as
  `cap_exhausted`; when a main-agent run is cut off that way part-way
  through, asks the host for one final reply (`final-reply.ts`)
- `SummarizationMiddleware` — replaces the older part of a long conversation
  with a summary the working model writes from all of it; what a person wrote
  stays word for word (`docs/ARCHITECTURE.md` §Shortening a long conversation)
- `hostContextMiddleware` / `systemPromptCacheMiddleware` — keep the
  system prompt byte-stable (date and in-history context go in tagged
  messages, never in the stored conversation, and each request starts with
  the whole of the one before it) and mark it, and on `ChatAnthropic` and
  `ChatOpenRouter` the end of the conversation, as a cache breakpoint for
  Anthropic models; see `docs/ARCHITECTURE.md` §System prompt stability. A
  middleware that appends to the system prompt must append only text that
  is fixed for the life of the process.
- `stripMessageNamesMiddleware` — sends no speaker `name` on a user,
  assistant or system message (request-only; a tool message keeps its
  name, and state keeps every name). OpenRouter prepends a message's
  name to its content for non-OpenAI models, so the model read its own
  past turns as `model: …` and began its replies that way. Who said what
  belongs in the content
- `sourceEditNoteMiddleware` — appends a note to a successful
  `write_file` / `edit_file` of the installed source tree (the next
  install replaces the edit; it runs unreviewed until then). Silent in a
  version-controlled working tree; opt-out `SOURCE_EDIT_NOTE_ENABLED=false`

## Behavioral DNA

The agent's runtime behavior is defined by:

- **Prompts** (`prompts/`) — `manager.md` (orchestrator),
  `planner.md`, `researcher.md`, `answer.md`. Loaded at runtime via
  `src/system-prompts.ts`.
- **Skills** (`skills/`) — extended capabilities loaded on demand by
  the agent via the `load_skill` tool.
- **Harness profiles** (`src/profiles/`) — JSON-serializable behavior
  configuration ("proto-genomes"): prompt suffix/base, tool
  visibility/descriptions, middleware exclusions. Resolved from the
  model string (override with `HARNESS_PROFILE=off|<name>`). The
  middleware stack is name-addressable via
  `mergeMiddlewareStack` — same-name custom middleware replaces a
  default in place; novel names insert between the core and tail
  segments. See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#harness-profiles).
- **Components** (`src/components/`) — versioned units of agent code
  loaded from disk at assembly, from `SIA_COMPONENTS_DIR` and then
  `<projectRoot>/components`. Each version ships a strict `component.json`
  manifest, a dependency-injected `entry.ts` factory (it imports nothing
  at runtime; everything arrives on `ComponentDeps`,
  `SDK_VERSION = "1.3.0"`) and a `contract.ts` the agent runs in-process
  (`runComponentContract`, exported from `src/graph.ts` beside `graph`).
  A `kind: middleware` component with `replaces` swaps a bundled
  middleware by name at both the main and the sub-agent site;
  `kind: tools` appends tools after the built-ins; `kind: service`
  publishes a value for other components; `kind: facet` is a page for its
  owner (see the `iterate-component` skill, *A Facet*). A bad component is skipped
  with a warning, never fatal; with no component root present the stack
  assembles exactly as before. The first component ships as the **seed**
  `components/execute-code` (the `execute_code` wrapper, with a six-case
  black-box contract); its bundled registration
  (`src/middleware/code-execution.ts`) evaluates a byte-identical in-tree
  twin (`src/components/seed/`, refreshed by `yarn sync:seed`, pinned by
  `tests/unit/components/seed-parity.test.ts`) so a broken seed can never
  remove the tool. A second seed, `components/image-generation` (kind
  `tools`), carries `generate_image` and `list_image_models`; it has a
  twin for type checking and tests but no bundled fallback, so when it
  fails to load the tools are absent. A third, `components/watch-video`
  (kind `tools`), carries `watch_video` on the same terms, and a fourth,
  `components/publish-facet-state` (kind `tools`), carries
  `publish_facet_state` the same way. A `kind: facet` component is a small
  page its owner opens and nobody else sees. See
  [`docs/COMPONENTS.md`](docs/COMPONENTS.md).

Both are first-class self-modification surfaces. When the agent is
asked to improve itself or repurpose for a new role, it modifies these
files. Treat changes to them as **behavioral changes**, with the same
care as code changes.

## Path resolution & filesystem confinement

All filesystem tool ops (`read_file`, `write_file`, `edit_file`, `ls`,
`grep`, `glob`) flow through `FilesystemBackend.resolvePath` in
`src/backends/filesystem.ts:73-96`, which calls
`validatePathInProject(resolved)`. The guard prevents the agent from
accessing files outside its project root.

This boundary covers only the filesystem tools above. `bash` (and its
background jobs) and `execute_code` are not covered by it — they run as ordinary child
processes with the agent's own OS-level privileges and environment, with
no path confinement of their own.

Project root is resolved by `getProjectRoot()` in
`src/utils/path-utils.ts` using a 6-strategy hybrid:

0. `SIA_PROJECT_ROOT` env var — host override
1. Module location — walk up from the source file
2. Yarn workspaces marker — `package.json` with `workspaces`
3. Git repository root — `.git` directory
4. Project markers — `langgraph.json` or `CLAUDE.md`
5. Fall back to `process.cwd()`

Always use `getProjectRoot()` for the project root. Never hardcode
paths or use relative paths in tool/middleware code. Attempts to read
`/etc`, `/tmp`, parent directories, or anywhere outside the project
root are rejected with `Security Error: Path access denied`.

## Skills system

Skills live in `skills/` (flat structure). Each skill is a `SKILL.md`
file with YAML frontmatter for discoverability. Loaded on demand by
the agent via the `load_skill` tool — the progressive-disclosure
pattern keeps token usage bounded while exposing a wide capability
surface.

Current skills (20): `bash-usage`, `checklist`, `code-execution`,
`codebase-navigation`, `find-replace`, `image`, `iterate-component`,
`memory-management`, `meta-awareness`, `planning`, `prompt-engineering`,
`rapids-research`, `repo-work`, `research`, `solid`, `system-prompt-review`,
`task-delegation`, `task-management`, `video`, `web-search`. Plus
`skills/README.md` for orientation.

A skill may carry supporting files beside its `SKILL.md`. The `image`
skill ships `kit.ts`, a PNG reader, writer and editor on Node built-ins
that the agent imports in `execute_code`; it is unit-tested in
`tests/unit/skills/image-kit.test.ts`. The `video` skill's `kit.ts`
saves snapshots and clips from a granted device and reads frames from
an MJPEG stream, closing it once it has them; it is unit-tested in
`tests/unit/skills/video-kit.test.ts`.

To add a skill: create `skills/<name>/SKILL.md` with the required
frontmatter (see existing skills for the schema). Skills are read once
per process (the list is part of the cached request prefix), so the agent
picks up a new or edited skill on its next restart. The frontmatter reader
is lenient: plain, quoted and block-scalar (`|`, `>`) values all work.

## Host contract

The agent has no runtime dependency on any specific host. To run it
inside one (your own process supervisor, a container runtime, etc.):

- Stamp the env vars listed in [`docs/HOST_CONTRACT.md`](docs/HOST_CONTRACT.md)
  at spawn time.
- Optionally expose a usage-events endpoint and pass its URL in
  `SIAD_EVENTS_URL` so the agent can report token-usage telemetry. Best-effort; the agent
  works without it.

Standalone use needs neither — only an LLM API key.

## Code execution

The `execute_code` tool runs TypeScript/JavaScript via `tsx`.
TypeScript only — Python will fail. Default timeout 60s, max 5 min; a
timed-out run returns `Execution timed out after <n> ms`. Sessions are
thread-isolated at `.code-workspace/{thread_id}/`. See
`skills/code-execution/SKILL.md` for the full guide.

The tool's wrapper is the seed component
`components/execute-code/.versions/<version>/entry.ts`; the heavy
internals (session manager, IPC bridge, tool-API generator) stay in
`src/code-execution/` and reach it through `deps.internals.codeExecution`.
Change the wrapper by adding a new version directory and running its
contract, not by editing `src/middleware/code-execution.ts` — that file
only evaluates the in-tree twin. After editing the seed's current entry,
run `yarn sync:seed`.

## Implementation patterns

- **Tool definition**: `DynamicStructuredTool` with `name`,
  `description`, Zod `schema`, and `func`. See `src/tools/` for
  examples.
- **Streaming events**: Use `dispatchCustomEvent` from
  `@langchain/core/callbacks/dispatch`. Middleware emitting
  `streamMode: "custom"` chunks must use `request.runtime.writer`, not
  the global `writer()` from `@langchain/langgraph` (the latter
  silently no-ops).
- **File paths**: Absolute paths only. Use `getProjectRoot()` from
  `src/utils/path-utils.ts`.
- **Error handling**: Tool errors are returned as strings in the
  result, not thrown as exceptions. Throws bubble up to the runtime
  and crash the turn.

## System prompt guidelines

When editing files in `prompts/`:

- **Right altitude**: principles over prescriptions. The agent should
  handle unexpected scenarios, not follow a script.
- **RFC 2119 keywords**: `MUST` (hard), `SHOULD` (strong), `MAY`
  (optional).
- **Avoid**: conflicting constraints, hardcoded step sequences,
  implicit assumptions ("use best practices"), mixing abstraction
  levels.
- **For reasoning models (Claude)**: high-level guidance works better
  than prescriptive steps. Trust the model to fill in the how.

Before saving: Is it flexible? Is the intent clear? Can anything be
removed? Does it hold up with diverse phrasings?

## Technologies

- **Runtime**: LangChain Deep Agents + LangGraph (graph execution),
  TypeScript throughout, Zod (schema validation), `tsx` (TypeScript
  execution)
- **LLM providers**: OpenRouter (default), OpenAI, vLLM, Ollama, LM
  Studio, custom. Provider-agnostic via `LLM_PROVIDER` env var. See
  [`docs/ENVIRONMENT.md`](docs/ENVIRONMENT.md).
- **Testing**: Jest with `ts-jest`
- **Tooling**: Yarn 1, ESLint flat config, `@vscode/ripgrep` (with
  system ripgrep fallback — `brew install ripgrep` if needed)

## Testing

Three test surfaces under `tests/`:

| Dir | Run with | Purpose |
|---|---|---|
| `tests/unit/` | `yarn test` | Pure unit tests — no network, no LLM calls |
| `tests/integration/` | `yarn test:integration` | Cross-module tests — gated on `RUN_INTEGRATION=true` |
| `tests/debugging/` | `yarn test` | Smoke / ad-hoc debugging tests included in the default run |

`yarn test` runs the unit + debugging suites by default and skips the
integration suite. Full suite is ~9 seconds at present (~955 tests).

## Updating from upstream DeepAgents

The runtime tracks `langchain-ai/deepagentsjs`. Current pin is roughly
v1.3.1 (commit `08ed740`) plus an additional middleware port from
2026-01-30. See [`docs/UPDATE_WORKFLOW.md`](docs/UPDATE_WORKFLOW.md)
for the upstream-sync playbook.

## Git workflow

- **`main`** is the default branch and protected by a GitHub ruleset:
  PRs required (direct pushes rejected), non-fast-forward blocked,
  deletion blocked. 0 required approvals — solo maintainer can
  self-merge their own PRs.
- Branch names: descriptive, kebab-case. Don't carry internal ticket
  IDs into this repo (use the PR body if you need to reference one).
- Commit messages: imperative, lowercase first word, reference files
  by path. Don't include AI co-author trailers (we don't credit the
  tool in this repo).
- **Releases:** a push to `main` cuts the tag `v<version>` and a release
  only when the `version` in `package.json` has no tag yet
  (`.github/workflows/release.yml`); otherwise it does nothing and stays
  green. So a PR that changes anything a release runs must carry a new
  version, and CI fails it when it doesn't
  (`.github/scripts/check-version-bump.mjs`, which lists the paths that
  don't count: CI, docs, tests, the top-level README, SECURITY and
  CLAUDE.md, and the lint and test configuration). Prompts and skills
  count. Dependabot's PRs are exempt; their updates ride the next
  release.

## Graph-memory service spec stubs (`src/vendor/svc-rpc/graph-memory/`)

The graph-memory tools target a service that the host process owns.
The files under `src/vendor/svc-rpc/graph-memory/` are the spec
stubs — pure types, codec, and handlers — that the agent compiles
against:

- `adapter-interface.ts` — `IGraphMemoryAdapter`: verb-level contract
- `entity-shape.ts` — LLM-facing ↔ service-wire codec
- `tool-handlers.ts` — per-tool logic (pre-search, edge wiring, response shaping)
- `ir-types.ts` — request/response TypeScript types
- `schema-hash.ts` — pinned schema identifier (generated; a host may validate it)

Vendored from the graph-memory service definition; read-only here (only
`schema-hash.ts` is generated, the others are copied).
`src/vendor/svc-rpc/VENDOR_SHA` records the definition revision; refresh
all files together (do NOT edit one in isolation) and bump it at the same
time.

The agent ships its own concrete adapter
(`src/tools/host-graph-memory-adapter.ts`) that satisfies
`IGraphMemoryAdapter` by calling the host at `SIA_DAEMON_URL`. Any
host that accepts the documented contract works; standalone hosts
can plug in their own adapter implementation.

## Reference documentation

- **LangGraph / LangChain (JS/TS)**: when available, use the
  `mcp__docs-langchain__search_docs_by_lang_chain` MCP tool.
- **Other libraries and APIs**: when available, use the `Ref` MCP tool
  (`mcp__Ref__ref_search_documentation`, `mcp__Ref__ref_read_url`).

Both MCP servers are optional — the repo doesn't require them. They
just speed up doc lookups when present.

## Rules

- **No git operations unless explicitly requested.** Don't stage,
  commit, push, or revert without the user asking.
- **No `yarn test:integration` unless explicitly requested.**
  Integration tests are gated for a reason — they're slower and may
  hit external services.
- **Don't claim work is done without fresh verification.** Run the
  build / typecheck / tests against your current change and read the
  output before reporting status.
