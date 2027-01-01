# Host Contract

The agent is designed to be portable. It depends on the host (the process
that spawns it) for three things only:

1. A set of **environment variables** stamped at spawn time.
2. One **HTTP endpoint** the agent can POST usage events to.
3. One **RPC endpoint** the graph-memory adapter calls (§3).
   Optional: without it the agent runs with graph memory unavailable.
   The same API optionally carries chat, component status and
   upstream egress (§3.4–§3.7).

A host that also stores conversations keeps a few message fields as the
agent produced them (§6).

Anything beyond that — DB connections, message buses, deployment topology —
is the host's concern, not the agent's. A host that honors this contract
can run the agent.

This document is the source of truth for that contract. Any host that
wants to manage SIA agents must produce the same env-var shape and accept
the same HTTP requests.

---

## 1. Environment variables (host → agent at spawn)

All variables are read from `process.env` at agent boot via the central
config loader (`src/config/`). The host stamps them on the spawned child
process; there is no out-of-band fetch.

### 1.1 LLM provider (required)

| Variable | Purpose | Required |
|---|---|---|
| `LLM_PROVIDER` | One of `openrouter`, `anthropic`, `openai`, `vllm`, `ollama`, `lmstudio`, `custom`. Defaults to `openrouter` when unset. | No |
| `{PREFIX}_API_KEY` | API key for the chosen provider (e.g. `OPENROUTER_API_KEY`). | Yes (except for keyless local providers like `ollama`) |
| `{PREFIX}_BASE_URL` | Override the provider's default base URL. | No |
| `{PREFIX}_MODEL` | Default model when no role-specific model is set. | No |
| `{PREFIX}_SMALL_FAST_MODEL` | Model tier for routing + memory. | Recommended |
| `{PREFIX}_MIDTIER_MODEL` | Model tier for orchestrator / researcher / answer. | Recommended |
| `{PREFIX}_HEAVY_THINKING_MODEL` | Model tier for the planner. | Recommended |
| `{PREFIX}_{ROLE}_MODEL` | Per-role override (highest precedence). | No |
| `OPENROUTER_VIDEO_MODEL` | The model `watch_video` (the `watch-video` seed) sends videos to. Trimmed; unset or blank means `google/gemini-3.5-flash-lite`. Read only when the provider is OpenRouter. | No |

`{PREFIX}` matches the provider name uppercased: `OPENROUTER_`, `OPENAI_`,
`VLLM_`, etc.

With `LLM_PROVIDER=anthropic` every model the agent builds is a native
Anthropic Messages API client, not an OpenAI-compatible one:

| Variable | Purpose | Required |
|---|---|---|
| `ANTHROPIC_API_KEY` | The API key. The Anthropic SDK sends it as `Authorization: Bearer <key>`; no `x-api-key` header is sent, so a gateway in front of the API sees the Bearer header. | Yes |
| `ANTHROPIC_BASE_URL` | The API root, without `/v1` (the SDK appends `/v1/messages`). Defaults to `https://api.anthropic.com`. | No |
| `ANTHROPIC_WORKSPACE_ID` | Sent as the `anthropic-workspace-id` header on every request, for a key that is not scoped to one workspace. Trimmed; blank means not sent. Read for this provider only. | No |

Every Anthropic model is asked for at most 16,384 output tokens. Image
generation and watching video need OpenRouter, so the `image-generation`
and `watch-video` seeds offer no tools on this provider; reading images and
scanned PDFs still works, and `read_file` on a video file says this agent
can't watch video with its current model provider.

#### Why a run stopped: `cap_exhausted`

When the provider refuses a call because the key cannot spend, the agent
streams a `cap_exhausted` custom event (`streamMode: "custom"`) before the
error ends the run, so a host can tell the person why:

```json
{ "type": "cap_exhausted",
  "data": { "reason": "anthropic_credit", "message": "<provider message>",
            "model": "claude-sonnet-5-5", "timestamp": 1765584000000 } }
```

| `reason` | Provider | Meaning |
|---|---|---|
| `key_limit` | `openrouter` | HTTP 402 or 403 whose error metadata has `limit_source: "openrouter_key_limit"`: the key's own limit is reached, or cannot cover the request. |
| `credits` | `openrouter` | HTTP 402 or 403 with `limit_source: "openrouter_credits"`: the account's balance cannot cover the request. |
| `budget_limit` | `openrouter` | HTTP 402 or 403 with `limit_source: "openrouter_guardrail_budget"` or `"openrouter_workspace_budget"`: a budget an administrator set is reached. |
| `anthropic_credit` | `anthropic` | The organization's credit balance is too low (HTTP 400 or 402). |
| `anthropic_spend_limit` | `anthropic` | A spend limit set on the organization or workspace is reached. |
| `anthropic_key_invalid` | `anthropic` | HTTP 401 `authentication_error` or 403 `permission_error`: the key is wrong, revoked, or not allowed this call. |
| `anthropic_workspace` | `anthropic` | The key needs `ANTHROPIC_WORKSPACE_ID`, or the one given is malformed or unknown. |
| `anthropic_key_missing` | `anthropic` | HTTP 404 with no Anthropic error body: the base URL answered without reaching the API, e.g. a gateway holding no key. |

A rate limit (429) or an overload (529) is not one of these, and neither is
OpenRouter's `openrouter_in_flight_budget`, which clears by itself, or a 402
or 403 that names no limit. They keep their ordinary error handling. A new
reason may be added; a host that does not know one should still say the run
stopped.

`data.finalReply` (optional boolean) is `true` when the run did **not** fail:
the agent got a final reply from the host (§3.10) and the run ended normally,
with that reply as its last message. A host should then show the reason
beside the reply, not as a failure. Without it, the error ends the run.

One run can stream the event more than once: a sub-agent's refused call
reports its own, and the run goes on to the main agent's next call. The last
event of a run is the one that says how it ended.

### 1.2 Identity

The agent currently reads two identity vars from env, plus optional facts
about the model and the machine it runs on:

| Variable | Purpose | Required |
|---|---|---|
| `SIA_WORKSPACE_ID` | Tenant scope. Echoed in usage-event payloads. | Required iff `SIAD_EVENTS_URL` is set |
| `SIA_AGENT_ID` | Stable agent identifier. Echoed in usage-event payloads. Defaults to `"sia-agent"` when unset. | Required iff `SIAD_EVENTS_URL` is set |
| `SIA_MODEL_NAME` | Display name of the orchestrator model the host configured. Stated in the system prompt; omitted when unset. | No |
| `SIA_MODEL_KNOWLEDGE_CUTOFF` | That model's training cutoff, free text (e.g. `January 2025`). Stated in the system prompt; omitted when unset. | No |
| `SIA_NODE_ID` | The machine the agent runs on, as the host names it. Stated in the system prompt's environment block; omitted when unset. | No |
| `SIA_SANDBOX_STATUS` | How strongly the host confines the agent process, in the host's own words (e.g. `enforced`, `partial`, `not_enforced`). Stated in the environment block; omitted when unset. | No |
| `SIA_SANDBOX_MECHANISM` | What does the confining (e.g. `seatbelt`, `landlock+seccomp`). Stated alongside the status; omitted when unset. | No |
| `SIA_AGENT_SOURCE_VERSION` | The version of this source tree the host staged and runs. Stated in the environment block; omitted when unset. Drift from it is reported per request (§3.5). | No |
| `SIA_INBOX_DIR` | Absolute path of the directory where the host stores files a person attached to a message (§1.8). The file tools may read it in addition to the project root; stated in the environment block. Omitted when unset. | No |
| `SIA_GRANTED_DIRS` | JSON array of folders the host granted beyond the project root (§1.9), such as one for the agent's own projects. The file tools may reach each; each is stated in the environment block with its access. Omitted when the host grants none. | No |
| `TMPDIR` (`TEMP` / `TMP` on Windows) | A writable directory for scratch files. The agent states it in the environment block and in its shell tool's description, and its file tools may read and write under it. A host that denies the process the system-wide temp directory must set this to one the process can write, or the agent has nowhere to put scratch files. Falls back to the operating system's default. | No |

The model and machine facts are the host's to supply because the host
chose them. The agent never fills them with a default: a model told the
wrong name, cutoff or sandbox reasons from false premises. All of them are
read once at startup and become part of the cached system prompt, so they
must not change during the process's life — anything that can change while
the agent runs (source drift, the upstreams on offer) is read per request
instead (§3.5, §3.7). `LLM_PROVIDER` (§1.1) is stated in the same block.

For standalone OSS use, both can be left unset — the usage-events
callback no-ops and the agent boots with the default `SIA_AGENT_ID`.

### 1.3 Usage-events callback (optional)

| Variable | Purpose | Required |
|---|---|---|
| `SIAD_EVENTS_URL` | Full URL of the host's usage-events endpoint. When unset, the agent's usage-events middleware no-ops. | No |
| `SIAD_LOCAL_TOKEN` | Bearer token the agent presents on every POST. | Required iff `SIAD_EVENTS_URL` is set |

The agent's middleware skips the POST entirely if either variable is
unset — there is no "send anyway and see what happens" fallback. When a
host wants telemetry, it MUST stamp both. Best-effort: cost tracking
never blocks the agent regardless.

### 1.4 Assembling the environment (for host implementers)

The agent reads only `process.env`. How a host assembles that environment
is the host's choice.

### 1.5 Component roots (optional)

The agent can assemble versioned code components and remote tool servers
from disk. Full spec: [`COMPONENTS.md`](./COMPONENTS.md); the loader and
contract runner live in `src/components/`; remote tool servers are read by
`src/middleware/remote-tools.ts` (`COMPONENTS.md` §7).

| Variable | Purpose | Required |
|---|---|---|
| `SIA_COMPONENTS_DIR` | Root directory of host-managed component versions (`<name>/current/component.json`). Shadows the seed components shipped in the agent source. | No — absent means only the shipped seed components load |
| `SIA_SERVERS_FILE` | Path to the JSON object of remote (HTTP) tool servers, keyed by server name. Defaults to `$SIA_COMPONENTS_DIR/servers.json`. Must resolve inside the components root when one is set. Header values may reference `${VAR}`, expanded from the agent's process env. | No — absent means no remote tools |

A remote tool server MAY send `instructions` in its MCP initialize result. The agent shows that text, trimmed and capped at 4,000 characters per server, on runs where the server is active (`COMPONENTS.md` §7, "Server instructions"). It is shown as a `server`-sourced context message, so it reads as the server operator's guidance for its tools and never as an instruction from the host or a person.

Both paths are read by the agent; the host owns their contents. A host
that stamps `SIA_COMPONENTS_DIR` should expect the agent to write new
version directories under it (never to touch `current` itself — flipping
the pointer is the host's act) and should gate a restart on
`runComponentContract` (exported from `src/graph.ts`) when it does. Once
it has a verdict on a version it should tell the agent through
`recordComponentOutcome` (same module; §3.6), and it should answer
`GET /status` (§3.5) so an agent that was off when the verdict landed can
find it.

### 1.6 Host RPC endpoint (optional)

| Variable | Purpose | Required |
|---|---|---|
| `SIA_DAEMON_URL` | Base URL of the host's API. Defaults to `http://127.0.0.1:7700`. | No |
| `SIA_DAEMON_TOKEN` | The agent's own bearer token for that API. Empty disables graph memory and `deps.host` (calls are refused before they are sent). | Required iff graph memory or host upstreams should work |

The one base URL and token serve every agent → host call: graph memory
(`POST /rpc/call`, §3.1), the optional chat endpoints (§3.4) and egress
to host-configured upstreams (`/egress`, §3.7). The token identifies the
agent to its host; it is not a credential for anything beyond the host.
A host SHOULD accept this token only on the routes listed here.

### 1.7 Own server (optional)

| Variable | Purpose | Required |
|---|---|---|
| `SIA_SERVER_URL` | Base URL of the server the agent runs inside. `start_self_task` opens threads there (`POST /threads`, `POST /threads/{id}/runs/stream`) and the component tools read the current thread's metadata from it. | No — when unset the agent uses the `--port` its server was started with (`--port <n>`, `--port=<n>`, `-p <n>`), else `http://127.0.0.1:2024` |

Threads the agent opens on itself carry `X-SIA-Agent-Id: {SIA_AGENT_ID}`
and `metadata.self_task = true` (plus `agent_id`, `sia_agent_id`,
`parent_thread_id`, `task`, and `channel` / `skill` when known). A host
that attributes threads by that header or by `metadata.agent_id` sees them
as the agent's own. A self-task run lives only as long as the agent
process: the agent reads the run's stream to its end in the background,
and a restart mid-run leaves the thread without a persisted result — which
is why `prepare_component_version` and `create_component` record lineage in
graph memory before anything is edited (`COMPONENTS.md` §6).

### 1.8 Attached files (optional)

A host that lets a person hand the agent a file does two things.

1. It stores the file in one directory and names that directory in
   `SIA_INBOX_DIR`. The agent's file tools may then read under it as well as
   under the project root, and the environment block states it as
   `Attached files (read-only): <dir>`. The agent treats the directory as
   read-only; a host that confines the agent process should grant it read
   access there and nothing more. The directory may be empty or absent at
   startup.
2. It adds one text content block per file to the person's message. The whole
   block is a single self-closing tag:

   ```
   <attached-file name="report.csv" mime="text/csv" size="1234" path="/abs/inbox/3f9a.csv"/>
   ```

   `name` is the person's label for the file, `mime` its media type, `size`
   its length in bytes and `path` the absolute path the agent reads it from.
   Attribute values are XML-escaped (`&amp;`, `&lt;`, `&gt;`, `&quot;`).

The model sees the tag as written. Where message text leaves the
conversation — what the agent stores in memory — the tag is reduced to
`[attached file: <name>]`, so a path on one machine is not recorded
(`src/utils/attached-files.ts`). `attached-file` is a reserved tag: the agent
escapes it inside any context it wraps (§ `src/utils/host-context.ts`), so
retrieved text cannot pose as an attachment. A host that wraps other people's
messages in its own envelope should escape it there too.

With `SIA_INBOX_DIR` unset none of this applies, and the tag is ordinary text.

### 1.9 Granted folders (optional)

A host may grant the agent folders outside its project root and name them in
`SIA_GRANTED_DIRS`, a JSON array:

```json
[{ "path": "/abs/agent-projects/a1", "access": "write", "name": "projects" }]
```

`path` is absolute, `access` is `read` or `write` (write includes read), and
`name` is a short label (letters, digits, space, `.`, `_`, `-`; at most 64
characters, starting with a letter or digit). The agent's file tools may reach
under each path, and the environment block states each as
`Granted folder "<name>" (writable|read-only): <path>`.

The grant is the host's to enforce: the agent does not check `access` before a
write, so a host that confines the agent process should allow exactly what it
granted there and nothing more. The agent reads the list leniently and never
widens it. A value that is not a JSON array grants nothing; an entry with a
missing field, a relative path, a control character, an unknown `access` or
a name outside the rule above is skipped; a path named twice keeps its first
entry; entries past the 32nd are ignored. A folder may be empty at startup.

The variable is read once at startup, so a change takes a restart. A host that
grants one folder for the agent's own work should name it `projects`; an
agent's skills may look for that name.

---

## 2. HTTP endpoint (agent → host at invoke)

The agent's usage-events middleware (`src/middleware/usage-events.ts`)
fires after every LLM completion and POSTs raw token counts to the host.
What the host does with an accepted event is its own concern; the agent
computes no cost.

A component that makes a paid call which is not a chat completion (an image
generation or a watched video, for example) reports it through the same
endpoint with `deps.usage.report` (`src/components/usage.ts`): the same
envelope, with `inputTokens` and `outputTokens` both `0`, a `kind` naming
what was bought, and the cost the provider reported in `reportedCostUsd`.
It is sent once per call, only when the provider reported a cost.

### 2.1 Request

```http
POST {SIAD_EVENTS_URL}
Authorization: Bearer {SIAD_LOCAL_TOKEN}
Content-Type: application/json

{
  "agentId":     "<from SIA_AGENT_ID>",
  "workspaceId": "<from SIA_WORKSPACE_ID>",
  "timestamp":   "<ISO-8601 UTC>",
  "provider":    "openrouter" | "anthropic" | "openai" | "...",
  "model":       "<resolved model name>",
  "inputTokens":  <int>,
  "outputTokens": <int>,
  "threadId":    "<thread_id from runtime.configurable, optional>",
  "runId":       "<UUID generated per LLM call, optional>",
  "cachedTokens": <int, optional>,
  "cacheWriteTokens": <int, optional>,
  "providerMetadata": { "generationId": "...", "model": "...", "cacheWriteTtl": "1h" },
  "kind":        "<what was bought, cost reports only, optional>",
  "reportedCostUsd": <number, cost reports only, optional>
}
```

A cost report from a component looks like this:

```json
{
  "agentId": "agent-abc",
  "workspaceId": "ws-xyz",
  "timestamp": "2026-11-28T12:00:00.000Z",
  "provider": "openrouter",
  "model": "black-forest-labs/flux-3-image-klein",
  "inputTokens": 0,
  "outputTokens": 0,
  "runId": "0b1f3c0e-5f7a-4c8e-9d2a-6e4b1a7c9f10",
  "threadId": "thread-1",
  "kind": "image",
  "reportedCostUsd": 0.009
}
```

### 2.2 Required fields

`agentId`, `workspaceId`, `provider`, `model`, `timestamp`, `inputTokens`,
`outputTokens`. The host MUST reject requests missing any of these with
`400 Bad Request`. Zero tokens are valid: a cost report always sends `0` for
both.

### 2.3 Optional fields

- `threadId` — only included when the agent run was scoped to a thread.
- `runId` — UUIDv4 generated per LLM call. Lets the host dedupe.
- `cachedTokens` — included only when the provider reported cache reads.
  Omitting the field is distinct from sending `0`.
- `cacheWriteTokens` — prompt-cache write tokens, included only when the
  provider reported them (OpenRouter:
  `usage.prompt_tokens_details.cache_write_tokens`). `0` means "reported,
  none written"; an omitted field means "not reported", and a host should
  keep the two apart. Like `cachedTokens`, these are counted inside
  `inputTokens` as the provider reports it, so a host pricing them at their
  own rate carves them out of the prompt count rather than adding them.
- `providerMetadata` — provider-specific extras (OpenRouter generation
  ID, resolved model, etc.). The host may persist or discard. On
  `anthropic` the `generationId` is the Messages API's `msg_…` id, which no
  OpenRouter lookup knows. Its `inputTokens` has the same meaning as
  OpenRouter's: input plus cache reads plus cache writes.
  `cacheWriteTtl` is `"1h"` when the call's cache writes were asked for with
  the one-hour lifetime (`PROMPT_CACHE_TTL=1h`), and absent otherwise. A
  provider bills the two lifetimes at different rates, and its usage may give
  only the number of tokens written.
- `kind` — sent only on a cost report from a component, never on a token
  event. A short lowercase name for what was bought (`image` from the
  `image-generation` seed, `video` from the `watch-video` seed); it
  matches `^[a-z0-9][a-z0-9._-]{0,63}$`.
- `reportedCostUsd` — sent only with `kind`. The cost in US dollars the
  provider reported for the call: a finite number from `0` to `1000`
  inclusive (`0` is a real report, not a missing one). The agent never
  computes it from a rate table; a host records it as the cost instead of
  pricing the zero token counts.

A host that does not know `kind` or `reportedCostUsd` ignores them and sees
an ordinary event with zero tokens. A token event's body is unchanged by
these fields: they are never present on it.

### 2.4 Responses

| Status | Meaning | Agent action |
|---|---|---|
| `202 Accepted` | Host enqueued the event for async processing. | Continue. |
| `400 Bad Request` | Body invalid or a required field missing. | Log + drop. |
| `401 Unauthorized` | Missing or wrong bearer token. | Log + drop. |
| `503 Service Unavailable` | The host could not accept the event. | Log + drop. |

### 2.5 Failure handling

Usage events are **best-effort, never load-bearing**. The agent:

- Never blocks the LLM completion on the POST. The middleware fires after
  `handler(request)` returns and wraps its work in `try/catch`.
- Times out the POST after 2 seconds.
- Catches every error (network, 4xx, 5xx, timeout) and logs at debug.
- Drops the event. No retry, no queue.

If you are implementing a host and want at-least-once delivery, do it on
the host side after `202` — the agent will not redeliver.

---

## 3. Host RPC endpoint (agent → host, graph memory)

The graph-memory tools call the host through one adapter,
`HostGraphMemoryAdapter` (`src/tools/host-graph-memory-adapter.ts`), which
implements the transport-free `IGraphMemoryAdapter` interface. The adapter
is the only place in the agent that knows about this endpoint; the tools,
the search-augmentation middleware, and knowledge formation all go through
the interface. This is the coupling a future `service`-kind component will
replace (see [`COMPONENTS.md`](./COMPONENTS.md) §5) — until then it is part
of the host contract.

### 3.1 Request

```http
POST {SIA_DAEMON_URL}/rpc/call
Authorization: Bearer {SIA_DAEMON_TOKEN}
Content-Type: application/json

{
  "version":        1,
  "id":             "<UUID per call>",
  "workspaceId":    "<from SIA_WORKSPACE_ID>",
  "service":        "graph-memory",
  "serviceVersion": "v1",
  "verb":           "<e.g. entities.store>",
  "schemaHash":     "<pinned hash of the service definition>",
  "verbHash":       "<pinned hash of this verb's definition>",
  "replyTo":        "_INBOX.agent",
  "deadlineUnixMs": <now + 30000>,
  "payload":        { ... }
}
```

`schemaHash` and `verbHash` are compiled into the agent from the vendored
service definition (`src/vendor/svc-rpc/graph-memory/`). A host may
refuse a mismatch.

### 3.2 Response

`200` with a JSON envelope: `{ "ok": true, "payload": … }` or
`{ "ok": false, "error": { "code": "…", "message": "…" } }`.

### 3.3 Error mapping (agent side)

| Condition | Adapter behaviour |
|---|---|
| `SIA_DAEMON_TOKEN` empty | throws before sending |
| network error / timeout | throws `host network error for <verb>` |
| non-`200` status | throws `host returned <status> for <verb>` |
| `200` with non-JSON body | throws |
| `ok: false` | throws `<service>.<serviceVersion>.<verb> failed [<code>]: <message>` |

Every throw surfaces to the tool as a string result; graph-memory
failures never crash a run. The adapter has no retry.

### 3.4 Chat endpoints (agent → host, optional)

`announce_component_version` (see [`COMPONENTS.md`](./COMPONENTS.md) §6,
*Authoring a version*) uses the same base URL and bearer as §3. Both calls
are best-effort: any failure is reported in the tool result, never
thrown, and with `SIA_DAEMON_URL` or `SIA_DAEMON_TOKEN` unset neither is
attempted. The lineage reconciler's abandoned report (below) follows the
same rules, logging instead of reporting in a tool result.

**Room message** — an endpoint the host implements. Sent **only when
`SIA_ANNOUNCE_TO_CHAT` is truthy** (`1`, `true`, `yes`, `on`) **and a room
is known**: the `channel` argument, else the `metadata.channel` of the
thread the work came from. A need raised outside a room posts nowhere in
the room. Off by default, because a message in a shared room reaches every
participant. The candidate event below is sent regardless:

```
POST {SIA_DAEMON_URL}/chat/publish
Authorization: Bearer {SIA_DAEMON_TOKEN}
Content-Type: application/json

{
  "agentId": "<SIA_AGENT_ID>",
  "channel": "<room>",            // the argument, else the thread's channel
  "sender": "<SIA_AGENT_NAME>",
  "isAgent": true,
  "threadId": "<thread id>",       // the self-task thread; lets the host link the sender
  "text": "**<name>@<version>** — <summary>\nNeed: <need> · from <parent>\n\n[Open the thread](/chat?agentId=<id>&threadId=<thread id>)",
  "kind": "announcement",
  "announcement": {
    "component": "<name>",
    "version": "<version>",
    "outcome": "candidate",        // or "failed"
    "parentVersion": "<parent>",   // optional
    "need": "<need>",              // optional, clipped
    "summary": "<summary>",        // clipped
    "threadId": "<thread id>"      // optional
  },
  "timestamp": "<ISO 8601>"
}
```

`text` stands on its own for a host that ignores `kind`; `announcement`
carries the same content as structured fields.

**Candidate version event** — an endpoint the host *may* implement. A
`404` is expected from a host that does not, and is reported as such:

```
POST {SIA_DAEMON_URL}/chat/component-version
Authorization: Bearer {SIA_DAEMON_TOKEN}
Content-Type: application/json

{
  "agentId": "<SIA_AGENT_ID>",
  "name": "execute-code",
  "version": "0.1.1",
  "parentVersion": "execute-code@0.1.0",
  "need": "<lineage.need>",
  "summary": "<what changed and why>",
  "threadId": "<thread id>",
  "diff": "--- a/SKILL.md (skill-x@1.0.0)\n+++ b/SKILL.md (skill-x@1.0.1)\n…",
  "timestamp": "<ISO 8601>"
}
```

The event is sent only for a candidate (a version whose contract passed);
a failed outcome posts the room message alone. Activating the version
remains the host's step (§1.5).

`diff` is present only for a skill or prompt version that differs from its
parent (`COMPONENTS.md` §10). It is a unified diff of the version's text
files against the parent's, at most 32 KiB of UTF-8, cut at a line
boundary and ending `… diff truncated: <n> more lines` when cut. It is for
the person deciding the version; a host that does not show it may ignore
the field, and a host that stores it should keep its own size cap, since
the agent's cap is not a guarantee. Code versions are sent without it.

**Abandoned version report** — an endpoint the host *may* implement. When
a boot pass settles a version `abandoned` because it was **never
announced** (`COMPONENTS.md` §6 — the self-task that staged it ended
before it announced), the agent reports it once, since no announcement
ever named it:

```
POST {SIA_DAEMON_URL}/chat/component-outcome
Authorization: Bearer {SIA_DAEMON_TOKEN}
Content-Type: application/json

{
  "agentId": "<SIA_AGENT_ID>",
  "kind": "abandoned",
  "name": "execute-code",
  "version": "0.1.2",
  "parentVersion": "execute-code@0.1.1",   // optional
  "need": "<lineage.need>",                 // optional
  "threadId": "<thread id>",                // optional, the self-task thread
  "reason": "never announced",              // optional
  "timestamp": "<ISO 8601>"
}
```

`kind` is always `abandoned`. A version displaced by a newer candidate is
**not** reported: it was already announced. The
report is sent only on the boot pass that actually settled the version,
only with both `SIA_DAEMON_URL` and `SIA_DAEMON_TOKEN` set, and is never
retried — a `404` (a host without the endpoint), any other refusal, or a
network failure is logged and dropped, and the version stays settled on
the agent's side either way. The agent does not depend on the answer.

### 3.5 Component status (agent → host, optional)

The agent reads the host's view of its components to learn what became of
the versions it prepared (`COMPONENTS.md` §6, *Lineage*), and of its own
source tree to learn whether it has drifted from what the host staged. The
endpoint is read-only; the agent sends its bearer
(`SIA_DAEMON_TOKEN`) when it has one, and a host may answer it a reduced
view.

```
GET {SIA_DAEMON_URL}/status
```

The agent looks only at `node.components.components[]`, one entry per
component, at `node.agentSource` and at `node.budget`:

```json
{
  "name": "execute-code",
  "active": "0.1.0",
  "previous": "0.0.9",
  "candidate": { "version": "0.1.1", "threadId": "…", "announcedAt": "…" },
  "lastOutcome": { "version": "0.1.1", "result": "activated", "at": "…", "error": "…", "decisionReason": "…" },
  "rejected": { "0.1.2": { "at": "…", "decisionReason": "…" } },
  "versions": ["0.0.9", "0.1.0", "0.1.1"],
  "retired": false
}
```

`decisionReason` (optional, free text) is what the keeper — the person who
accepted, rejected or retired the version — said about the decision.
`rejected` (optional) maps each version the keeper rejected to when and,
if given, why; a version listed there settles `rejected` whatever else the
entry says. The agent records the reason on the version's lineage entity
(`COMPONENTS.md` §6) and treats it as a constraint on the next version.

```json
"agentSource": {
  "version": "0.13.0",
  "checkedAt": "…",
  "baseline": "ok",
  "modified": ["src/graph.ts"],
  "added": [],
  "removed": [],
  "truncated": 0
}
```

`agentSource` (optional) compares the agent's own source tree with the one
the host staged. Only `baseline: "ok"` makes the path lists meaningful; any
other word means the comparison could not be made and drift is unknown.
The agent reports it to the model when it changes, as a `situation` context
message (`COMPONENTS.md` §6), together with the upstream listing of §3.7 —
both are cached for a minute and read at most once at a time. The model call
that needs the next read waits for it, for a second at the longest.

`lastOutcome.result` is `activated`, `reverted`, `failed` or `removed`;
`error` is the reason when it is not `activated`. `removed` means the host
took a version that was live and removed it from the machine — `active`
and `version` read empty on that entry, `retired` (optional boolean) may
be `true`, and neither is an error: `.versions/` and the entry's own
`versions` list stay as they were. Everything else in the response is
ignored, a missing `components` array means the host does not report them
(the agent stops polling), and any transport or non-2xx failure is treated
as "no answer yet". The read runs every 3 s for up to 120 s after the agent
starts and at most once a minute during turns, only while a version of this
agent's is unsettled — plus one extra read at boot to catch a `removed`
verdict for a version that was already settled `converged` (see
`COMPONENTS.md` §6).

```json
"budget": { "usedPercent": 83.4, "resetsAt": "2027-01-01T00:00:00.000Z" }
```

`budget` (optional) is how much of the spending limit for the agent's model
calls is used. `usedPercent` is a number from 0 to 100. `resetsAt` (optional,
ISO 8601 with a time zone) is when the limit resets; leave it out when it
never does. A missing or malformed `budget` means "not known", and the agent
says nothing. From 80 the agent tells the model, in a `budget` context
message, that about 80% is used, and from 95 that about 95% is used and model
calls will stop soon, each with the reset date (UTC) when there is one. The
text depends only on the mark crossed. If the figure falls back under 80 in a
conversation that was told, the agent says once that the limit has room
again. It is read with `agentSource`, on the same request and schedule, but
is never reused past its minute: when the next read fails, is late or reports
none, the figure is not known. So report a figure that is current, and leave
it out rather than send an old one: the agent cannot tell its age.

### 3.6 Component outcome (host → agent, optional)

When the host decides a version — the swap converged, was reverted, failed,
or the person rejected it — it tells the agent's own server, and the agent
settles the version's lineage entity at once. This is the same seam as the
contract gate: the graph module exports `recordComponentOutcome(frame)`,
and the server the agent runs inside serves it.

```
POST {SIA_SERVER_URL}/components/outcome
Authorization: Bearer <token agreed between the host and the agent's server>
Content-Type: application/json

{
  "kind": "converged" | "reverted" | "failed" | "rejected" | "removed",
  "agentId": "<SIA_AGENT_ID>",
  "component": "execute-code",
  "version": "0.1.1",
  "reason": "<why, when not converged>",
  "at": "<ISO 8601>",
  "threadId": "<thread id>",
  "parentVersion": "execute-code@0.1.0",
  "decisionReason": "<what the keeper said, when they said anything>"
}
```

`decisionReason` is optional on every kind. When it arrives for a version
whose entity is already settled, the agent adds the reason to the entity
without changing its outcome; at boot it also back-fills reasons from §3.5
onto settled entities that lack one.

`agentId` must equal the agent's own `SIA_AGENT_ID`; a frame for anyone
else is ignored, never applied. The push is best-effort on the host's side:
the agent may be off (a swap restarts it), and §3.5 exists so the verdict is
found anyway. A push and a poll that both carry the verdict settle the
entity once — the second finds it already settled.

`removed` is the one kind that can arrive for a version whose lineage
entity is already settled `converged` — it was live, then the host removed
it. It is not a judgment on the change: a later version may still build on
it. Because it targets a settled entity rather than a pending one, a push
that lands while the agent is down has no pending record to poll for; the
boot-time read of `/status` (§3.5) checks for exactly this case as well as
the ordinary pending one.

### 3.7 Upstream egress (agent → host, optional)

A host may hold credentials for APIs the agent's components call, and
make those calls on the agent's behalf. Each such API is an **upstream**:
a name (`^[a-z][a-z0-9-]*$`), a base URL the host pins, and a credential
only the host can read. Components reach them through `deps.host`
(`COMPONENTS.md` §5); remote tool servers (`COMPONENTS.md` §7) can be
pointed at the same route.

```
GET {SIA_DAEMON_URL}/egress
Authorization: Bearer {SIA_DAEMON_TOKEN}

200 { "upstreams": [ { "name": "github", "host": "api.github.com" } ] }
```

Lists every upstream the host will call **for this agent** — names and the
pinned `host[:port]`, never a credential or anything derived from one. A
host that does not implement the listing answers 404 or 405, and the agent
treats the list as unknown rather than empty.

```
<METHOD> {SIA_DAEMON_URL}/egress/<name>/<path>?<query>
Authorization: Bearer {SIA_DAEMON_TOKEN}
```

The host:

- authenticates the agent's bearer, then **drops the caller's
  `Authorization`** and injects the upstream's stored credential;
- resolves `<path>` against the pinned base URL and refuses anything that
  would leave it (the agent rejects `.` / `..` segments before sending, but
  the host must not rely on that);
- forwards the method, query, body and remaining headers, and does not
  follow redirects;
- **scrubs the response** — any occurrence of the stored credential in the
  headers or body is replaced before it reaches the agent, so an upstream
  that echoes its request headers cannot hand the credential back;
- answers an **identical 404** for every name it does not know for this
  agent, so the route is not an oracle for what other agents or hosts have
  configured.

Credentials are configured on the host by its owner, out of band; there is
no agent-facing route that accepts, returns or reports one. When a
component names an upstream the listing does not contain, the agent throws
`upstream "<name>" is not configured on this host (available: …) — ask the
host's owner to configure it` before sending anything.

### 3.8 Knowledge reads (agent → host, optional)

Two read-only calls over the same RPC endpoint as §3 (service `db`,
version `v1`), each sent through `callHostRpc` (`src/utils/host-rpc.ts`)
with a 2.5 s deadline. Their verb hashes are pinned in
`src/vendor/svc-rpc/db/knowledge-hashes.ts`; a host may refuse a stale hash.

| Verb | Payload | Answer |
|---|---|---|
| `knowledge.refusal-record` | `{}` | `{ "version": 1, "markdown": "…" }` — the host's account of every refusal code and outcome a keeper decision can meet, who says it and what to do about it. |
| `knowledge.failure-modes.get` | `{}` | `{ "body": "…" \| null, "updatedAt": "…" \| null }` — what the agent's keeper wrote about how this agent tends to fail; `null` when nothing has been written. |

The failure-modes payload is empty on purpose: the host **must** fill in
the caller from the bearer token and ignore anything the request says, so
an agent can only ever read its own catalogue. Nothing the agent can call
writes either one.

Both feed the briefing a self-task thread opens with (`COMPONENTS.md` §6).
A failure of either is never an error to the agent: the part is left out of
the briefing, and the refusal record falls back to the last copy read in
this process.

### 3.9 Log reading (agent → host, optional)

Four read-only calls over the same RPC endpoint as §3 (service `logs`,
version `v1`), one per tool in `src/tools/log-tools.ts`. The agent sends the
tool's arguments untouched as the payload (only keys the model left out are
dropped) and a deadline of 30 s. It sends a fixed placeholder `schemaHash`
and no `verbHash`.

| Verb | Tool | Payload (the tool's arguments) |
|---|---|---|
| `search` | `search_logs` | `since`, `until`, `node_ids`, `agent_ids`, `level`, `sources`, `thread_id`, `run_id`, `event_name`, `text`, `attrs`, `query`, `limit`, `order`, `cursor` |
| `tail` | `tail_logs` | `after`, the same filters, `limit` |
| `context` | `get_log_context` | `id`, `ts`, `before`, `after` |
| `summarize` | `summarize_log_errors` | `since`, `until`, the same filters, `limit`, `cursor` |

The reply payload is `{ "text": "…", "isError": false }`. `text` is the
tool result (JSON text); the agent returns it unchanged whether or not
`isError` is set, because the text already says what was wrong.

The agent's tool schemas apply these limits: search and tail return at
most 200 records (default 100); context at most 100 lines each side
(default 20); summarize at most 200 groups (default 20). The host applies its
own limits and read scope; the agent cannot name a scope.

A host that does not offer the service answers HTTP 403 ("service not
allowed"). The agent turns that into a sentence saying the host does not
offer log reading yet and needs an update. Any other failure, a missing
host token or workspace id included, also comes back to the model as a
plain sentence and never as an exception.

### 3.10 Final reply (agent → host, optional)

When a model call of the main agent is refused for money (`cap_exhausted`
reason `key_limit`, `credits`, `budget_limit`, `anthropic_credit` or
`anthropic_spend_limit`) and the run has already produced at least one reply
since the newest message from a person, the agent cannot call its model to
say where it got to. It asks the host for that one message, over the same RPC
endpoint as §3: service `final-reply`, version `v1`, verb `create`, a deadline
90 s ahead, a fixed placeholder `schemaHash` and no `verbHash`.

```json
{ "reason": "key_limit",
  "messages": [
    { "role": "system", "content": "…" },
    { "role": "user", "content": "…" },
    { "role": "assistant", "content": "…" },
    { "role": "user", "content": "…" }
  ] }
```

`messages` is a plain-text copy of the conversation. It starts with one
`system` message, written for this purpose, that asks for the assistant's last
message; neither the agent's own system prompt nor any tool definition is in
it. Tool calls appear as short lines in `assistant` messages (arguments cut to
about 500 characters), tool results as text in `user` messages (cut to about
2,000), and anything that is not text as a placeholder such as `[image]`.
Neighbouring messages of one role are merged, and the list ends with a `user`
message asking for the reply. The agent sends at most 400 messages and 180,000
characters of content, dropping the oldest first; a host may refuse more.

The reply payload is:

```json
{ "text": "<the final message>" }
```

The agent then ends the run with `text` as an assistant message with no tool
calls, and streams `cap_exhausted` with `data.finalReply: true`. Anything else
means there is no final reply: an error envelope, a non-200 status (a host
that does not offer the service answers 403, "service not allowed"), the
deadline, or a `text` that is missing, not a string or blank. The agent also
asks nothing without a host token or workspace id. It then streams
`cap_exhausted` and ends the run with the provider's error. It asks at most
once per run.

A sub-agent never asks. When a sub-agent's call is refused for money, the
`task` call returns an error result saying so, and the main agent's next model
call follows the rules above.

---

## 4. Security

- A host SHOULD expose these endpoints only to the agent process.
- Treat `SIAD_LOCAL_TOKEN` and `SIA_DAEMON_TOKEN` as secrets scoped to this
  agent process.
- **Credentials stay with the host.** Upstream credentials (§3.7) are
  injected by the host on the way out and scrubbed from what comes back;
  the agent can use an upstream but never holds its credential, and none
  is ever placed in the agent's env.

The agent sends payloads unsigned over whatever scheme the URL names and
stores no credentials.

---

## 5. What the agent does NOT depend on

Explicitly out of scope of this contract:

- **No DB connection.** The agent never reads or writes to any database.
  Configuration (LLM keys, model selections) reaches the agent via env;
  if the host stores those in a DB, the host fetches and stamps them.
- **No message bus client.** The agent does not connect to any message
  broker. Telemetry leaves the agent only via the usage-events POST.
- **No service discovery.** The agent does not look up the host by DNS,
  IP, or registry. The host gives it a URL or it stays silent.
- **No file-system handshake.** No shared sockets, no PID files, no
  host state directory. The one on-disk surface is the component roots
  of §1.5, and only when the host chooses to stamp them.

A host that satisfies §1 + §2 above is sufficient; §3 adds graph memory
and, with §3.4, the announcements of authored component versions.
Anything more is implementation detail.

---

## 6. A conversation the host stores

A host that only runs the agent has nothing to do here. A host that stores
a conversation outside the agent's process and gives it back later (after a
restart, or on another machine) MUST give each assistant message back with
these fields as the agent produced them:

| Field | What it is |
|---|---|
| `additional_kwargs.reasoning_details` | The model's reasoning for that reply: a list of items, some encrypted or signed. |
| `additional_kwargs.reasoning_content` | The same reasoning as plain text, when the provider gave one. |
| `response_metadata.model_name` (or `model`) | The id of the model that wrote the reply. |

The agent sends a reply's reasoning back to the model that wrote it on every
later request (`ARCHITECTURE.md`, *Earlier reasoning*). The rules for the
host follow from that:

- **Keep the list whole and in order.** Do not reorder, trim, re-encode or
  re-serialise the items in a way that changes a value: a provider checks a
  signed item against the bytes it issued and may refuse the request.
- **Keep the model id with it.** Without it the agent cannot tell whose
  reasoning it holds and sends none.
- **A conversation stored without them still works.** The model then starts
  from the visible messages alone, as it did before reasoning was kept.
- **Never show it as conversation.** Reasoning is not part of a message's
  `content`. A host that renders, searches or exports messages SHOULD leave
  these fields out of what a person sees, and MUST NOT put them where another
  reader takes them for something the agent said.
- **Size.** An item is a few kilobytes for each reply that reasoned, and a
  long tool run has one per step.

---

## 7. Turning tools off for one run (optional)

A host that lets different people talk to the same agent may allow some of
them less. It names the tools one run may not use in the run's
configuration:

```json
{ "config": { "configurable": { "thread_id": "…", "excluded_tools": ["bash", "mcp__docs"] } } }
```

An entry is a tool name, or `mcp__<server>` (also `mcp__<server>__*`) for
every tool of a remote server. For that run the agent:

- leaves the named tools out of every model request, whichever part of the
  agent added them, and refuses a call to one without running it;
- does the same in every sub-agent the run starts;
- tells the model which tools are off, in a `tools` note in the conversation
  (`ARCHITECTURE.md`, *Host context*), and tells it again when a later run on
  the same thread has them back.

A missing key, an empty list or a value that is not a list turns nothing off.
What the host has to know:

- **Set it yourself.** A request that starts a run should not be able to set
  or clear the list; strip the key from anything a client sends.
- **Code can stand in for other tools.** `bash`, `execute_code` and `eval` can
  read and write files and reach the network, so turning off only
  `write_file` or `web_search` stops the direct way and no more.
- **Name `bash_output` and `bash_kill` along with `bash`.** A command an
  earlier run left in the background keeps running, and those two read and
  stop it.
- **Threads the run opens are runs of their own.** `start_self_task` opens a
  thread with `metadata.parent_thread_id`; a host that wants the limit to hold
  there passes the same list to that thread's runs.
- **It is a guardrail, not a sandbox.** The agent process enforces it on
  itself, and an agent may change its own source.

---

## 8. Stopping a run (optional)

A host that lets a person stop a run aborts the `signal` it runs the graph
with:

```ts
const stop = new AbortController();
const stream = await graph.stream(input, { ...config, signal: stop.signal });
// later, when the person presses stop:
stop.abort();
```

The graph starts no further step after that, and the agent ends what the
run had in progress:

- **A `bash` command in the foreground** is ended with every process it
  started, and the tool returns the output up to that point.
- **Code that `execute_code` is running** is ended the same way. It runs in
  a process group of its own, under a watchdog that also ends it when the
  agent process dies.
- **A sub-agent** (`task`) gets the same signal and stops with the run.
- **A tool the code called** (through the tools API) gets the signal too.

What a stop does not reach:

- **A command the agent put in the background** (`bash` with
  `run_in_background`) keeps running. `bash_output` and `bash_kill` still
  read and stop it from a later run.
- **A thread the run opened** (`start_self_task`) is a run of its own. A host
  that wants it stopped stops that run too.
- **A tool that does not watch the signal**, such as a request already sent
  to a remote server, finishes by itself. The graph takes no further step
  with its result.
- **Windows.** A stop ends the command's or the code's own process, as a
  timeout does there. A process it started can outlive it.

What the host finds afterwards, and has to do:

- **Close the tool calls left open.** A stop can land after the model asked
  for tools and before every one returned. A model API refuses a
  conversation where a tool call has no result, so before the next run the
  host writes a tool message for each open call, straight after the AI
  message that asked for it. Say in it that the call was stopped and may
  still have taken effect: a command that had already changed something
  stays changed.
- **Keep what finished.** A tool call that returned before the stop keeps
  its real result.
- **Expect no cut-off reply.** Text the model was still writing never
  reached the graph's state, so there is nothing to keep or remove.

Without a `signal` nothing changes: a run goes on to its end.

---

## 9. Agent-side pointers

- The run's stop signal, as tools read it: `src/utils/run-signal.ts`; the
  watchdog a running script is started under: `watchedProgramArgs` in
  `src/tools/bash-jobs.ts`.
- Per-run tool exclusion: `src/middleware/run-tool-exclusion.ts`.
- Spend refusals and the final reply: `src/middleware/cap-exhaustion.ts`,
  `src/middleware/final-reply.ts`; the classifier is in
  `src/utils/provider-errors.ts`.

- Middleware: `src/middleware/usage-events.ts` —
  `createUsageEventsMiddleware`.
- Wired into the model pipeline at: `src/agent.ts`.
- Envelope builder and sender: `src/middleware/usage-emit.ts` —
  `emitUsageEnvelope` (one body for token events and cost reports).
- Cost reports from components: `src/components/usage.ts` —
  `createComponentUsage`, `checkUsageReport`; handed to every component as
  `deps.usage`.
