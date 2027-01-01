# Environment

Every env var the agent reads. Sourced from `src/config/loader.ts`
(the singleton config loader — most config flows through this) and
direct grep across `src/middleware/` for vars middleware reads on its
own.

For the *host-contract* perspective on the env-stamping side of this —
which vars a host is expected to set — see
[`HOST_CONTRACT.md`](./HOST_CONTRACT.md).

---

## LLM provider

The agent is provider-agnostic. `LLM_PROVIDER` picks the family; the
rest of the keys are namespaced by a provider-specific prefix derived
from the provider name (e.g. `openrouter` → `OPENROUTER_`, `openai` →
`OPENAI_`).

| Variable | Default | Purpose |
|---|---|---|
| `LLM_PROVIDER` | `openrouter` | One of `openrouter`, `anthropic`, `openai`, `vllm`, `ollama`, `lmstudio`, `custom`. Unknown values fail at boot. |
| `{PREFIX}_API_KEY` | `""` | Provider API key. Empty is allowed (some providers like `vllm` / `ollama` are keyless). |
| `{PREFIX}_BASE_URL` | provider preset | Override the provider's base URL. Presets: openrouter → `https://openrouter.ai/api/v1`, anthropic → `https://api.anthropic.com` (no `/v1`), openai → `https://api.openai.com/v1`, vllm → `http://localhost:8000/v1`, ollama → `http://localhost:11434/v1`, lmstudio → `http://localhost:1234/v1`, custom → empty. |
| `{PREFIX}_MODEL` | provider preset | Default model for any role/tier that doesn't have an override. Presets: openrouter → `openai/gpt-4o-mini`, anthropic → `claude-sonnet-5-5`, openai → `gpt-4o-mini`, others → empty. |
| `ANTHROPIC_WORKSPACE_ID` | unset | `anthropic` only. Sent as the `anthropic-workspace-id` header, for a key not scoped to one workspace. |

### Model tiers (recommended)

Tier vars let you point the agent at different models per
capability-class. Resolution looks at the tier first, then falls back
to `{PREFIX}_MODEL`.

| Variable | Used by |
|---|---|
| `{PREFIX}_SMALL_FAST_MODEL` | Comparing what was learned with stored notes. |
| `{PREFIX}_MIDTIER_MODEL` | Orchestrator (main agent), researcher, answer. |
| `{PREFIX}_HEAVY_THINKING_MODEL` | Planner. |

### Per-role overrides (highest precedence)

For finer control, role-specific overrides win over tier and provider
defaults.

| Variable | Used by |
|---|---|
| `{PREFIX}_ORCHESTRATOR_MODEL` / `_API_KEY` | Main agent. |
| `{PREFIX}_PLANNER_MODEL` / `_API_KEY` | Plan sub-agent. |
| `{PREFIX}_RESEARCHER_MODEL` / `_API_KEY` | Research sub-agent. |
| `{PREFIX}_ANSWER_MODEL` / `_API_KEY` | Answer sub-agent. |
| `{PREFIX}_MEMORY_MODEL` / `_API_KEY` | The comparison of learnings with stored notes. |
| `{PREFIX}_TOOL_USE_MODEL` / `_API_KEY` | Reserved for future tool-execution role. |

## Identity

| Variable | Default | Purpose |
|---|---|---|
| `SIA_AGENT_ID` | `sia-agent` | Echoed in usage-event payloads. |
| `SIA_AGENT_NAME` | `Self-Improving Agent` | Display name. Currently informational only. |
| `SIA_WORKSPACE_ID` | unset | Tenant scope. Echoed in usage-event payloads. Only read by `usage-events` middleware — without `SIAD_EVENTS_URL` set, ignored. |
| `SIA_MODEL_NAME` | unset | Display name of the orchestrator model, stated in the system prompt's environment block ("You are powered by the model named …"). Unset: the line names only the model id. |
| `SIA_MODEL_KNOWLEDGE_CUTOFF` | unset | The orchestrator model's training cutoff, free text (e.g. `January 2025`). Unset: the cutoff line is omitted. |
| `SIA_NODE_ID` | unset | The machine the agent runs on, as the host names it. Stated in the environment block; unset: omitted. |
| `SIA_SANDBOX_STATUS` | unset | How strongly the host confines the agent process (e.g. `enforced`, `partial`, `not_enforced`). Stated in the environment block; unset: omitted. |
| `SIA_SANDBOX_MECHANISM` | unset | What does the confining (e.g. `seatbelt`, `landlock+seccomp`). Stated with the status; unset: omitted. |
| `SIA_AGENT_SOURCE_VERSION` | unset | The version of this source tree the host staged. Stated in the environment block; unset: omitted. Drift from it is reported per request ([`HOST_CONTRACT.md`](./HOST_CONTRACT.md) §3.5). |
| `SIA_INBOX_DIR` | unset | Directory where the host stores files a person attached to a message. The file tools may read it besides the project root; stated in the environment block. Unset: no such directory ([`HOST_CONTRACT.md`](./HOST_CONTRACT.md) §1.8). |
| `SIA_GRANTED_DIRS` | unset | JSON array of folders the host granted beyond the project root (`path`, `access` `read` or `write`, `name`). The file tools may reach each; each is stated in the environment block with its access. Unset or malformed: none ([`HOST_CONTRACT.md`](./HOST_CONTRACT.md) §1.9). |
| `TMPDIR` (`TEMP` / `TMP` on Windows) | the operating system's default | Writable directory for scratch files. Stated in the environment block and in the `bash` tool's description, and where background jobs keep their log files (`sia-bash-jobs/`); the file tools may read and write under it besides the project root. A host that confines the process should point it at a directory the process can write. |

All of these are read once at startup and are part of the cached system prompt
([`HOST_CONTRACT.md`](./HOST_CONTRACT.md) §1.2).

## Host callback (usage events)

These power the POST to the host's usage-events endpoint (`SIAD_EVENTS_URL`). When either is unset, the `usage-events` middleware no-ops
silently — the agent runs normally without telemetry. Full contract:
[`HOST_CONTRACT.md`](./HOST_CONTRACT.md).

| Variable | Purpose |
|---|---|
| `SIAD_EVENTS_URL` | Full URL of the host's usage-events endpoint. |
| `SIAD_LOCAL_TOKEN` | Bearer token for `SIAD_EVENTS_URL`. |

## Services

### Graph memory

Graph memory is reached through the host RPC adapter (`HostGraphMemoryAdapter`), which reads its endpoint from `process.env` and carries the agent's workspace scope. Full endpoint contract: [`HOST_CONTRACT.md`](./HOST_CONTRACT.md) §3.

| Variable | Default | Purpose |
|---|---|---|
| `SIA_DAEMON_URL` | `http://127.0.0.1:7700` | Base URL of the host RPC endpoint (`POST /rpc/call`). |
| `SIA_DAEMON_TOKEN` | `""` | Bearer token for that endpoint. Empty → the adapter refuses every graph-memory call before sending. |

### Components

Versioned code components and remote tool servers loaded from disk. Full
spec: [`COMPONENTS.md`](./COMPONENTS.md).

| Variable | Default | Purpose |
|---|---|---|
| `SIA_COMPONENTS_DIR` | unset | Host-managed component root (`<name>/current/component.json`). Shadows the seed components in `<projectRoot>/components`. Unset → seed components only. Read once at assembly by `src/components/assemble.ts` (`getConfig().runtime.componentsDir`); see [`COMPONENTS.md`](./COMPONENTS.md). |
| `SIA_SERVERS_FILE` | `$SIA_COMPONENTS_DIR/servers.json` | JSON object of remote (HTTP) tool servers keyed by server name, with optional scope tags. Missing → no remote tools. Re-read on every model call by `src/middleware/remote-tools.ts`; see [`COMPONENTS.md`](./COMPONENTS.md) §7. |

New component versions (`prepare_component_version`) and new components
(`create_component`) are written under `SIA_COMPONENTS_DIR` only; with it
unset both tools refuse. The
`announce_component_version` tool posts to
`{SIA_DAEMON_URL}/chat/component-version` and, when enabled, to
`{SIA_DAEMON_URL}/chat/publish` with `SIA_DAEMON_TOKEN` (see
[`HOST_CONTRACT.md`](./HOST_CONTRACT.md) §3.4); with either unset the
summary stays in the thread.

| Variable | Default | Purpose |
|---|---|---|
| `SIA_ANNOUNCE_TO_CHAT` | unset (off) | Truthy (`1`/`true`/`yes`/`on`) lets `announce_component_version` also post one announcement to the room the need was raised in (none when it was not raised in a room). Off keeps announcements to the host event and the thread. |

### Own server

| Variable | Default | Purpose |
|---|---|---|
| `SIA_SERVER_URL` | derived from `--port`, else `http://127.0.0.1:2024` | Base URL of the server the agent runs inside. `start_self_task` opens threads on it. Read by `src/tools/self-task-tool.ts` (`resolveOwnServerUrl`); also `getConfig().runtime.serverUrl`. |

### Web search

| Variable | Default | Purpose |
|---|---|---|
| `TAVILY_API_KEY` | `""` | Tavily API key for the `web_search` tool. Empty disables web search. |
| `TAVILY_BASE_URL` | (unset) | Optional override base URL for the Tavily API (self-hosted/proxy deployments). Uses Tavily's default endpoint when unset. |

### Video

| Variable | Default | Purpose |
|---|---|---|
| `OPENROUTER_VIDEO_MODEL` | `google/gemini-3.5-flash-lite` | Model the `watch_video` tool (the `watch-video` seed component) sends videos to. Read on every call; blank means the default, and a value that is not a model id makes the call return an error. The tool exists only when the provider is OpenRouter and `OPENROUTER_API_KEY` is set. |

## Middleware tuning

### Summarization

| Variable | Default | Purpose |
|---|---|---|
| `SUMMARIZATION_TRIGGER_TOKENS` | `170000` | Shorten the conversation once it is this long, in tokens as the provider counts them, system prompt and tool definitions included. Keep it below the model's context window. |
| `SUMMARIZATION_KEEP_MESSAGES` | `20` | How many of the newest messages stay as they are. Older messages a person wrote stay too, up to a limit; a summary replaces the rest. See [`ARCHITECTURE.md`](./ARCHITECTURE.md#shortening-a-long-conversation). |

### Prompt caching

| Variable | Default | Purpose |
|---|---|---|
| `PROMPT_CACHE_TTL` | `5m` | How long an Anthropic model's prompt cache entry lives after its last use: `5m` or `1h`. Any other value is `5m`. It applies to every request the agent sends, the main agent's and its sub-agents'. One hour helps when pauses between requests are longer than five minutes; the provider charges more for writing a one-hour entry than a five-minute one, and the same for reading either. Other providers' models are unaffected. Read at startup. |

### Cost tracking

| Variable | Default | Purpose |
|---|---|---|
| `COST_TRACKING_CACHE_TTL_MS` | unset | TTL for cached cost lookups; defaults to the cost-tracking module's internal default when unset. |

### Knowledge formation

Knowledge formation auto-extracts learnings from completed tasks and
stores them in graph memory.

| Variable | Default | Purpose |
|---|---|---|
| `KNOWLEDGE_FORMATION_ENABLED` | `true` | Set to `false` to disable extraction entirely. |
| `KNOWLEDGE_FORMATION_SENSITIVITY` | `balanced` | One of `conservative` / `balanced` / `aggressive`. Picks a preset for confidence + dedup + max-per-task knobs below. |
| `KNOWLEDGE_FORMATION_MIN_CONFIDENCE` | preset | Override the minimum confidence to store a learning. |
| `KNOWLEDGE_FORMATION_MAX_LEARNINGS` | preset | Override the max learnings stored per task. |
| `KNOWLEDGE_FORMATION_DEDUP_THRESHOLD` | preset | Override the similarity threshold for dedup against existing entities. |
| `KNOWLEDGE_FORMATION_EXCLUDE_AGENTS` | `""` | Comma-separated agent types to exclude from extraction. |
| `KNOWLEDGE_FORMATION_DEBUG` | `false` | Verbose logging. |

### Outcome tracking

Outcome tracking ranks memory results by historical success rate.

| Variable | Default | Purpose |
|---|---|---|
| `OUTCOME_TRACKING_ENABLED` | `true` | Set to `false` to disable outcome tracking. |
| `OUTCOME_TRACKING_CRITIC_ENABLED` | `true` | Set to `false` to disable the LLM-based outcome critic (used by knowledge formation). |
| `OUTCOME_TRACKING_SIMILARITY_WEIGHT` | module default | Reranking weight on semantic similarity. |
| `OUTCOME_TRACKING_SUCCESS_WEIGHT` | module default | Reranking weight on historical success rate. |
| `OUTCOME_TRACKING_RECENCY_WEIGHT` | module default | Reranking weight on recency. |
| `OUTCOME_TRACKING_MAX_HISTORY` | module default | Max past applications to consider when scoring. |
| `OUTCOME_TRACKING_MIN_APPLICATIONS` | module default | Minimum past applications before success-rate weighting kicks in. |

### Code interpreter

| Variable | Default | Purpose |
|---|---|---|
| `ENABLE_CODE_INTERPRETER` | `false` | Set to `true` to enable the opt-in QuickJS-sandboxed `eval` tool (parallel subagent fan-out + programmatic tool calling). The default tsx `execute_code` tool is unaffected. See [`ARCHITECTURE.md`](./ARCHITECTURE.md#code-interpreter-quickjs). |
| `MEMORY_AUGMENTATION_ENABLED` | `true` | Set to `false` to stop attaching related graph-memory entries to `grep` / `glob` / `search` / `bash` search results. On by default; silently inactive when graph memory is unavailable (no `SIA_WORKSPACE_ID` / host RPC endpoint). |
| `MEMORY_AUGMENTATION_BUDGET_MS` | `500` | Hard ceiling on the per-search memory lookup; a slow lookup yields no context, never a slow tool. |
| `SOURCE_EDIT_NOTE_ENABLED` | `true` | Set to `false` to stop appending the installed-source note to successful `write_file` / `edit_file` results inside the project root. The note never appears when the project root is a version-controlled working tree (it holds `.git`). |

## Runtime

| Variable | Default | Purpose |
|---|---|---|
| `LOG_LEVEL` | `info` | One of `trace` / `debug` / `info` / `warn` / `error`. |
| `NODE_ENV` | `development` | Standard Node environment marker. |
| `SIA_PROJECT_ROOT` | unset | Override the project root. When unset, resolved automatically via `getProjectRoot()` (walks up from module location looking for marker files). |
| `SIA_CLI_SOCKET_PATH` | unset | Reserved for CLI socket integration. |
| `HARNESS_PROFILE` | unset | Harness-profile override. `off` disables profiles; a built-in name (e.g. `anthropic-claude`) forces that profile; unset resolves by model string. See [`ARCHITECTURE.md`](./ARCHITECTURE.md#harness-profiles). |

## Notes on hidden config flow

`src/config/loader.ts` declares it's the only place that reads
`process.env`. That's almost true — the host-contract middleware
(`src/middleware/usage-events.ts`) reads `SIA_WORKSPACE_ID`,
`SIA_AGENT_ID`, `SIAD_EVENTS_URL`, and `SIAD_LOCAL_TOKEN` directly so
that the callback is fully self-contained. Other middleware go through
`getConfig()`.
