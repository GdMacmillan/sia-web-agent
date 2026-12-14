/**
 * Prompt cache breakpoints for Anthropic models.
 *
 * Anthropic models cache only up to an explicit breakpoint
 * (`cache_control: { type: "ephemeral" }` on a content block). This
 * middleware places them:
 *
 * - On the system prompt, for an Anthropic model reached directly
 *   (`ChatAnthropic`) or through an OpenAI-compatible gateway such as
 *   OpenRouter, which forwards content-block `cache_control` as-is.
 *   Everything up to and including it (tool definitions plus the system
 *   prompt) is then read from cache on later calls, which only works because
 *   the system prompt is byte-stable (see `utils/system-context.ts` and
 *   `middleware/host-context.ts`).
 * - On the last stored message, for `ChatAnthropic` only. The host appends
 *   request-only context after the conversation (today's date, the situation
 *   report), and it differs from one call to the next. A breakpoint on the
 *   last block would sit on that context, so the next call's prefix would
 *   differ there and the conversation would be written to cache every call
 *   and never read. The breakpoint goes on the last message before that
 *   context instead, so each call reads the conversation so far from cache.
 *   Only a top-level block can carry `cache_control`, so a tool result is
 *   sent as its own `tool_result` block with the breakpoint on it.
 *
 * Other providers cache automatically by prefix (OpenAI, DeepSeek, Gemini
 * implicit caching) and get the request unchanged.
 *
 * Request-only: the messages in graph state are never changed.
 *
 * Keep this the innermost middleware that touches the system prompt or the
 * messages: it replaces the system message object while leaving
 * `systemPrompt` intact, so a later middleware changing `systemPrompt` would
 * conflict with it, and a message appended after it would land after the
 * breakpoint.
 */

import { createMiddleware, type AgentMiddleware } from "langchain";
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import { hostContextKindOf } from "../utils/host-context.js";
import { isChatAnthropicModel } from "../utils/provider-errors.js";

export const SYSTEM_PROMPT_CACHE_MIDDLEWARE_NAME =
  "systemPromptCacheMiddleware";

export interface SystemPromptCacheMiddlewareOptions {
  /**
   * Model id to use when it can't be read from the request's model object.
   */
  modelId?: string;
}

/**
 * Whether a model id names an Anthropic model: an `anthropic/` gateway prefix
 * or `claude` anywhere in the id, case-insensitive.
 */
export function isAnthropicModelId(modelId: string | undefined): boolean {
  if (!modelId) return false;
  const id = modelId.toLowerCase();
  return id.startsWith("anthropic/") || id.includes("claude");
}

interface ModelIdentity {
  model?: unknown;
  modelName?: unknown;
}

function readModelId(model: unknown, fallback?: string): string | undefined {
  const candidate = model as ModelIdentity | undefined;
  if (typeof candidate?.model === "string") return candidate.model;
  if (typeof candidate?.modelName === "string") return candidate.modelName;
  return fallback;
}

const EPHEMERAL = Object.freeze({ type: "ephemeral" as const });

/**
 * Host context kinds the host appends after the conversation on every call,
 * whose text can change between calls.
 */
const REQUEST_TAIL_KINDS: ReadonlySet<string> = new Set(["date", "situation"]);

function isRequestTail(message: BaseMessage): boolean {
  if (!HumanMessage.isInstance(message)) return false;
  const kind = hostContextKindOf(message.content);
  return kind !== undefined && REQUEST_TAIL_KINDS.has(kind);
}

/** Block types a breakpoint may sit on in a user-role message. */
const MARKABLE_BLOCK_TYPES: ReadonlySet<string> = new Set([
  "text",
  "image_url",
  "image",
  "document",
  "file",
]);

type Block = Record<string, unknown>;

function isPlainTextBlock(block: unknown): block is { type: "text"; text: string } {
  const b = block as Block | null;
  return (
    typeof b === "object" &&
    b !== null &&
    b.type === "text" &&
    typeof b.text === "string" &&
    Object.keys(b).every((key) => key === "type" || key === "text")
  );
}

/**
 * A copy of a user-role message with a breakpoint on its last block, or
 * `undefined` when it has no block that can carry one.
 */
function markHuman(message: HumanMessage): HumanMessage | undefined {
  const { content } = message;
  let blocks: Block[];
  if (typeof content === "string") {
    if (!content) return undefined;
    blocks = [{ type: "text", text: content, cache_control: EPHEMERAL }];
  } else {
    const last = content.at(-1) as Block | undefined;
    if (!last || !MARKABLE_BLOCK_TYPES.has(String(last.type))) return undefined;
    if (last.type === "text" && !last.text) return undefined;
    blocks = [
      ...(content.slice(0, -1) as Block[]),
      { ...last, cache_control: EPHEMERAL },
    ];
  }
  return new HumanMessage({
    content: blocks as HumanMessage["content"],
    ...(message.id ? { id: message.id } : {}),
  });
}

/**
 * A tool result sent as the `tool_result` block it becomes on the wire, with
 * the breakpoint on that block. Only results whose content is text are
 * rewritten; anything else is left without a breakpoint.
 */
function markToolResult(message: ToolMessage): HumanMessage | undefined {
  const { content } = message;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content) && content.every(isPlainTextBlock)
        ? content
        : undefined;
  if (text === undefined || text.length === 0) return undefined;
  return new HumanMessage({
    content: [
      {
        type: "tool_result",
        content: text,
        tool_use_id: message.tool_call_id,
        cache_control: EPHEMERAL,
      },
    ] as unknown as HumanMessage["content"],
  });
}

/**
 * The request's messages with a breakpoint on the last message before the
 * host's per-call context, or the same array when there is nowhere to put
 * one. Never mutates a message.
 */
export function markConversationTail(messages: BaseMessage[]): BaseMessage[] {
  let index = messages.length - 1;
  while (index >= 0 && isRequestTail(messages[index])) index -= 1;
  if (index < 0) return messages;

  const target = messages[index];
  let marked: BaseMessage | undefined;
  if (ToolMessage.isInstance(target)) marked = markToolResult(target);
  else if (HumanMessage.isInstance(target)) marked = markHuman(target);
  else if (AIMessage.isInstance(target)) marked = undefined;
  if (!marked) return messages;

  const next = [...messages];
  next[index] = marked;
  return next;
}

/** Create the prompt cache breakpoint middleware. */
export function createSystemPromptCacheMiddleware(
  options: SystemPromptCacheMiddlewareOptions = {},
): AgentMiddleware {
  return createMiddleware({
    name: SYSTEM_PROMPT_CACHE_MIDDLEWARE_NAME,
    wrapModelCall: async (request, handler) => {
      const native = isChatAnthropicModel(request.model);
      if (
        !native &&
        !isAnthropicModelId(readModelId(request.model, options.modelId))
      ) {
        return handler(request);
      }

      const text = request.systemPrompt ?? request.systemMessage?.text ?? "";
      const systemMessage = text
        ? new SystemMessage({
            content: [{ type: "text", text, cache_control: EPHEMERAL }],
          })
        : request.systemMessage;
      const messages = native
        ? markConversationTail(request.messages)
        : request.messages;

      if (systemMessage === request.systemMessage && messages === request.messages) {
        return handler(request);
      }
      return handler({ ...request, systemMessage, messages });
    },
  });
}
