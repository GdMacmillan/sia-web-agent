/**
 * One final reply when a model call is refused for money part-way through a
 * run (`docs/HOST_CONTRACT.md` §3.10).
 *
 * The agent cannot call its model any more, so it asks its host to write the
 * last message: it sends a plain-text copy of the conversation and gets one
 * text back. The copy is built here. It holds neither the agent's system
 * prompt nor any tool definition.
 *
 * Nothing here logs a message or the reply, and `requestFinalReply` never
 * throws: no answer means the agent stops as it would without this.
 */

import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { getConfig } from "../config/index.js";
import { resolveHostEndpoint } from "../utils/host-fetch.js";
import { callHostRpc } from "../utils/host-rpc.js";
import { HOST_CONTEXT_TAG, wrapHostContext } from "../utils/host-context.js";
import { logger } from "../utils/logger.js";

export const FINAL_REPLY_SERVICE = "final-reply";
export const FINAL_REPLY_SERVICE_VERSION = "v1";
export const FINAL_REPLY_VERB = "create";
/** `callHostRpc` requires a schema hash; this service takes none. */
export const FINAL_REPLY_SCHEMA_HASH_UNCHECKED = "unchecked";
export const FINAL_REPLY_DEADLINE_MS = 90_000;

/** The most messages and characters of content the agent sends. */
export const FINAL_REPLY_MAX_MESSAGES = 400;
export const FINAL_REPLY_MAX_CHARS = 180_000;

const MAX_TOOL_ARGS_CHARS = 500;
const MAX_TOOL_RESULT_CHARS = 2_000;
/** Any one message, so that a single huge one cannot crowd out the rest. */
const MAX_MESSAGE_CHARS = 40_000;
const SEPARATOR = "\n\n";

export const FINAL_REPLY_SYSTEM_PROMPT =
  "An assistant's model calls have stopped because the spending limit was reached. " +
  "Below is a plain-text copy of its recent conversation. " +
  "Your next message must be the assistant's last one for now, written as the assistant: " +
  "say what is finished, what is not, where things stand, and that it stopped because of the spending limit. " +
  "Use plain text. No tools are available, so do not attempt or promise further actions.";

export const FINAL_REPLY_REQUEST = "Write your final message now.";

export interface FinalReplyMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** `response_metadata` key that marks a reply obtained this way. */
const FINAL_REPLY_MARK = "final_reply";

/** The message that ends a run with the host's final reply. */
export function finalReplyMessage(text: string): AIMessage {
  return new AIMessage({
    content: text,
    response_metadata: { [FINAL_REPLY_MARK]: true },
  });
}

export function isFinalReplyMessage(message: BaseMessage | undefined): boolean {
  return (
    !!message &&
    AIMessage.isInstance(message) &&
    message.response_metadata?.[FINAL_REPLY_MARK] === true
  );
}

/**
 * Whether a message was written by someone, as opposed to context or a
 * summary that travels in a user-role message.
 */
export function isPersonMessage(message: BaseMessage): boolean {
  return (
    message.type === "human" &&
    message.additional_kwargs?.lc_source !== "summarization" &&
    !message.text.startsWith(`<${HOST_CONTEXT_TAG}`)
  );
}

function cut(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = " [cut]";
  return `${text.slice(0, limit - marker.length)}${marker}`;
}

/** The text of a message's content, other parts named by a placeholder. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    const { type, text } = (block ?? {}) as { type?: unknown; text?: unknown };
    if (type === "text") {
      if (typeof text === "string") parts.push(text);
    } else if (type === "image" || type === "image_url") {
      parts.push("[image]");
    } else if (
      // A model's reasoning is not conversation, and its tool calls are
      // rendered from `tool_calls`.
      typeof type === "string" &&
      !/thinking|reasoning|tool_use|tool_call|input_json/.test(type)
    ) {
      parts.push(`[${type}]`);
    }
  }
  return parts.join("\n");
}

function render(message: BaseMessage): FinalReplyMessage | undefined {
  let role: FinalReplyMessage["role"] = "user";
  let content = textOf(message.content);

  if (AIMessage.isInstance(message)) {
    role = "assistant";
    const calls = (message.tool_calls ?? []).map(
      (call) =>
        `[Called ${call.name} with ${cut(JSON.stringify(call.args ?? {}), MAX_TOOL_ARGS_CHARS)}]`,
    );
    content = [content, ...calls].filter(Boolean).join("\n");
  } else if (message.type === "tool") {
    const name = message.name ? ` of ${message.name}` : "";
    content = `[Result${name}]\n${cut(content, MAX_TOOL_RESULT_CHARS)}`;
  } else if (message.type === "system" && content) {
    // The same envelope the model saw it in.
    content = wrapHostContext({ source: "host", kind: "briefing" }, content);
  }

  content = cut(content.trim(), MAX_MESSAGE_CHARS);
  return content ? { role, content } : undefined;
}

/**
 * The messages sent for a final reply: a system message, the conversation as
 * text, and a user message asking for the reply. Neighbours of one role are
 * merged. When it does not all fit, the newest message from a person and the
 * most recent messages are kept and the oldest go first.
 */
export function buildFinalReplyMessages(
  messages: BaseMessage[],
): FinalReplyMessage[] {
  const entries: FinalReplyMessage[] = [];
  let anchor = -1;
  for (const message of messages) {
    const entry = render(message);
    if (!entry) continue;
    if (isPersonMessage(message)) anchor = entries.length;
    entries.push(entry);
  }

  // Counted as if nothing merged, which can only overstate both limits.
  const cost = (entry: FinalReplyMessage): number =>
    entry.content.length + SEPARATOR.length;
  let chars =
    FINAL_REPLY_MAX_CHARS -
    FINAL_REPLY_SYSTEM_PROMPT.length -
    FINAL_REPLY_REQUEST.length -
    SEPARATOR.length;
  let count = FINAL_REPLY_MAX_MESSAGES - 2;
  const kept = new Set<number>();
  if (anchor >= 0) {
    kept.add(anchor);
    chars -= cost(entries[anchor]);
    count -= 1;
  }
  for (let i = entries.length - 1; i >= 0 && count > 0; i--) {
    if (i === anchor) continue;
    if (cost(entries[i]) > chars) break;
    kept.add(i);
    chars -= cost(entries[i]);
    count -= 1;
  }

  const out: FinalReplyMessage[] = [
    { role: "system", content: FINAL_REPLY_SYSTEM_PROMPT },
  ];
  const push = ({ role, content }: FinalReplyMessage): void => {
    const previous = out[out.length - 1];
    if (previous.role === role) previous.content += `${SEPARATOR}${content}`;
    else out.push({ role, content });
  };
  entries.forEach((entry, i) => {
    if (kept.has(i)) push(entry);
  });
  push({ role: "user", content: FINAL_REPLY_REQUEST });
  return out;
}

export interface FinalReplyOptions {
  /** Overrides `SIA_DAEMON_URL` / `SIA_DAEMON_TOKEN`. */
  env?: NodeJS.ProcessEnv;
  /** Overrides the configured workspace id. */
  workspaceId?: string;
  deadlineMs?: number;
  fetchImpl?: typeof fetch;
}

function configuredWorkspaceId(): string {
  try {
    return getConfig().runtime.workspaceId ?? "";
  } catch {
    return "";
  }
}

/** The host's status or error code from a failed call, never its free text. */
function outcomeOf(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return (
    /returned \d{3}\b|failed \[[\w.-]{1,40}\]|network error/.exec(message)?.[0] ??
    (error instanceof Error ? error.name : "unknown error")
  );
}

/**
 * Ask the host for the final reply. `undefined` when there is none: no host,
 * a refusal, a failure, the deadline, or an answer without text.
 */
export async function requestFinalReply(
  reason: string,
  messages: BaseMessage[],
  options: FinalReplyOptions = {},
  signal?: AbortSignal,
): Promise<string | undefined> {
  const deadlineMs = options.deadlineMs ?? FINAL_REPLY_DEADLINE_MS;
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  const timer = setTimeout(abort, deadlineMs);
  timer.unref?.();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const endpoint = resolveHostEndpoint({ env: options.env });
    const workspaceId = options.workspaceId ?? configuredWorkspaceId();
    if (!endpoint || !workspaceId || signal?.aborted) return undefined;

    const transcript = buildFinalReplyMessages(messages);
    const size = `${transcript.length} messages, ${transcript.reduce((n, m) => n + m.content.length, 0)} characters`;
    const fetchImpl = options.fetchImpl ?? fetch;
    logger.info(`[FinalReply] asking the host (${size})`);
    const reply = await callHostRpc<
      { reason: string; messages: FinalReplyMessage[] },
      { text?: unknown }
    >({
      url: endpoint.url,
      token: endpoint.token,
      workspaceId,
      service: FINAL_REPLY_SERVICE,
      serviceVersion: FINAL_REPLY_SERVICE_VERSION,
      verb: FINAL_REPLY_VERB,
      schemaHash: FINAL_REPLY_SCHEMA_HASH_UNCHECKED,
      payload: { reason, messages: transcript },
      deadlineMs,
      errorPrefix: FINAL_REPLY_SERVICE,
      fetchImpl: (input, init) =>
        fetchImpl(input, { ...init, signal: controller.signal }),
    });
    const text = typeof reply?.text === "string" ? reply.text.trim() : "";
    if (!text) {
      logger.warn("[FinalReply] the host's answer had no text");
      return undefined;
    }
    logger.info(`[FinalReply] received ${text.length} characters`);
    return text;
  } catch (error) {
    logger.warn(`[FinalReply] none: ${outcomeOf(error)}`);
    return undefined;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
