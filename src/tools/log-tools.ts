/**
 * The log tools: `search_logs`, `tail_logs`, `get_log_context` and
 * `summarize_log_errors`, the same four, with the same names and parameters,
 * that an operator has. They mirror `memory-tools.ts` in spirit: thin
 * pass-throughs.
 *
 * The agent parses nothing. It sends the arguments exactly as the model gave
 * them to the host's service-call endpoint (`docs/HOST_CONTRACT.md` §3.9) and
 * returns the text the host answers with. The host reads spans, levels and
 * lists, applies the limits and decides what may be read: the logs of the
 * machine this agent runs on and no other machine's. The agent cannot name a
 * scope.
 *
 * A tool never throws. No host token, no workspace, a refusal, a network
 * failure or a deadline each come back as one plain sentence.
 */

import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";

import { getConfig } from "../config/index.js";
import { resolveHostEndpoint } from "../utils/host-fetch.js";
import { callHostRpc } from "../utils/host-rpc.js";

export const LOGS_SERVICE = "logs";
export const LOGS_SERVICE_VERSION = "v1";

/**
 * `callHostRpc` requires a schema hash. The host does not check one for the
 * logs service, so this is a fixed, named placeholder and not a digest of
 * anything.
 */
export const LOGS_SCHEMA_HASH_UNCHECKED = "unchecked";

/** Longest one log call may take. A search reads from storage, so not short. */
export const LOG_CALL_DEADLINE_MS = 30_000;

export interface LogToolOptions {
  /** Overrides `SIA_DAEMON_URL` / `SIA_DAEMON_TOKEN`. */
  env?: NodeJS.ProcessEnv;
  /** Overrides the configured workspace id. */
  workspaceId?: string;
  /** Overrides the configured agent id shown in the descriptions. */
  agentId?: string;
  deadlineMs?: number;
  fetchImpl?: typeof fetch;
}

type LogVerb = "search" | "tail" | "context" | "summarize";

// Schemas stay lenient on purpose: a list may arrive as one string and a
// number as digits, and the host accepts both. No transform and no default.
const list = z.union([z.array(z.string()), z.string()]);
const count = z.union([z.number(), z.string()]);
const moment = z.union([z.string(), z.number()]);
const attrs = z.union([
  z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  z.string(),
]);

function filterShape(agentHint: string) {
  return {
    node_ids: list.optional().describe("Machine ids. Omit for yours."),
    agent_ids: list.optional().describe(agentHint),
    level: z.string().optional().describe("Lowest level: debug to fatal."),
    sources: list.optional().describe("siad, sia, agent or process."),
    thread_id: z.string().optional(),
    run_id: z.string().optional(),
    event_name: z.string().optional().describe('Event, e.g. "run.end".'),
    text: z.string().optional().describe("Body contains this."),
    attrs: attrs.optional().describe("Attributes that must all match."),
    query: z.string().optional(),
  };
}

const windowShape = {
  since: moment
    .optional()
    .describe('A span back ("15m") or an ISO time. Default: 1h before until.'),
  until: moment.optional().describe("Same forms. Default: now."),
};

const SCOPE =
  "Reads this machine's logs only (node daemon, agent server, every agent on it; secrets redacted).";

function agentHint(agentId: string | undefined): string {
  const own = agentId ? `You are "${agentId}". ` : "";
  return `${own}Agent ids; "_node" is the node daemon.`;
}

function resolveWorkspaceId(opts: LogToolOptions): string {
  if (opts.workspaceId !== undefined) return opts.workspaceId;
  try {
    return getConfig().runtime.workspaceId ?? "";
  } catch {
    return "";
  }
}

function resolveAgentId(opts: LogToolOptions): string | undefined {
  if (opts.agentId !== undefined) return opts.agentId || undefined;
  try {
    return getConfig().runtime.agentId || undefined;
  } catch {
    return undefined;
  }
}

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function dropUndefined(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined),
  );
}

/** A plain sentence for a failed call. Never a raw status. */
function sentenceFor(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/returned 403\b/.test(message)) {
    return "This host does not offer log reading yet. It needs an update before the log tools can work.";
  }
  return `Logs could not be read right now: ${message}`;
}

async function callLogs(
  verb: LogVerb,
  args: Record<string, unknown>,
  opts: LogToolOptions,
): Promise<string> {
  try {
    const endpoint = resolveHostEndpoint({ env: opts.env });
    if (!endpoint) {
      return "Logs cannot be read here: this agent has no host token, so it is not running under a host.";
    }
    const workspaceId = resolveWorkspaceId(opts);
    if (!workspaceId) {
      return "Logs cannot be read here: this agent has no workspace id.";
    }
    const deadlineMs = opts.deadlineMs ?? LOG_CALL_DEADLINE_MS;
    const reply = await withDeadline(
      callHostRpc<Record<string, unknown>, { text?: unknown; isError?: unknown }>({
        url: endpoint.url,
        token: endpoint.token,
        workspaceId,
        service: LOGS_SERVICE,
        serviceVersion: LOGS_SERVICE_VERSION,
        verb,
        schemaHash: LOGS_SCHEMA_HASH_UNCHECKED,
        payload: dropUndefined(args),
        deadlineMs,
        errorPrefix: "logs",
        fetchImpl: opts.fetchImpl,
      }),
      deadlineMs,
    );
    // The text already says what was wrong when isError is set.
    if (reply && typeof reply.text === "string") return reply.text;
    return "Logs could not be read right now: the host answered in a shape this agent does not know.";
  } catch (error) {
    return sentenceFor(error);
  }
}

export function createLogTools(opts: LogToolOptions = {}): DynamicStructuredTool[] {
  const filters = filterShape(agentHint(resolveAgentId(opts)));

  const searchLogs = new DynamicStructuredTool({
    name: "search_logs",
    description: `Search logs, newest first. ${SCOPE} All optional; default is the last hour.
Reply: "records" (id, ts, agentId, severityText, body, ...), "partial", "cursor", "query" (as read). "partial": true means it hit its budget: pass "cursor" back. Empty and not partial: no match. Max 200 records.
Then: get_log_context (a record's id, ts), summarize_log_errors, tail_logs.`,
    schema: z.object({
      ...windowShape,
      ...filters,
      limit: count.optional().describe("Default 100, max 200."),
      order: z.string().optional().describe("desc (default) or asc."),
      cursor: z.string().optional().describe("Cursor of a partial reply."),
    }),
    func: async (input) => callLogs("search", input, opts),
  });

  const tailLogs = new DynamicStructuredTool({
    name: "tail_logs",
    description: `Follow logs: what arrived since your last call, oldest first. ${SCOPE}
Omit "after" to start from now, then pass each reply's "cursor" as the next "after". A poll: call again for more. Filters as search_logs, no window. Reply: "records", "partial" (more waiting), "cursor", "query". Max 200 records.`,
    schema: z.object({
      after: z.string().optional().describe("Cursor of your previous tail_logs reply."),
      ...filters,
      limit: count.optional().describe("Default 100, max 200."),
    }),
    func: async (input) => callLogs("tail", input, opts),
  });

  const getLogContext = new DynamicStructuredTool({
    name: "get_log_context",
    description: `The lines before and after one log record, oldest first, from the same process. ${SCOPE}
Pass the id and the ts of a record from search_logs or summarize_log_errors (without ts it is slow). "found": false: not read (expired, or not on this machine). Max 100 lines each side, default 20.`,
    schema: z.object({
      id: z.string().describe("The record's id, exactly as returned."),
      ts: z.string().optional().describe("The record's ts, exactly as returned."),
      before: count.optional().describe("Default 20, max 100."),
      after: count.optional().describe("Default 20, max 100."),
    }),
    func: async (input) => callLogs("context", input, opts),
  });

  const summarizeLogErrors = new DynamicStructuredTool({
    name: "summarize_log_errors",
    description: `Group matching log lines by message template and count them: which errors happen, how often, since when. ${SCOPE}
Errors and worse unless level is given. Window and filters as search_logs. Reply: "groups" largest first (template, count, firstTs, lastTs, "sample"), "matched", "partial", "cursor", "query". Max 200 groups, default 20.`,
    schema: z.object({
      ...windowShape,
      ...filters,
      limit: count.optional().describe("Default 20, max 200."),
      cursor: z.string().optional().describe("Cursor of a partial reply."),
    }),
    func: async (input) => callLogs("summarize", input, opts),
  });

  return [searchLogs, tailLogs, getLogContext, summarizeLogErrors];
}
