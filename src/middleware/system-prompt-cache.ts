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
 * - On the last message, for `ChatAnthropic` and `ChatOpenRouter`, so each
 *   call reads the conversation so far from cache. That works because a
 *   request starts with the whole of the one before it: context the harness
 *   adds (today's date, the situation report) stays where it was first sent
 *   (see `utils/host-notes.ts`). When the last message can't carry a
 *   breakpoint (an empty tool result, an assistant message), it goes on the
 *   nearest earlier message that can.
 *
 *   One moving breakpoint is enough: a later call sends the older message
 *   plain again and still reads the cache entry written there. The two
 *   routes differ only in how a message carries it. `ChatAnthropic` needs it
 *   on a top-level block, so a tool result is sent as its own `tool_result`
 *   block. OpenRouter takes it on a text part, for a tool result as for a
 *   user message, never on the message itself. It also joins neighbouring
 *   plain-string user messages into one block, which would change the prefix
 *   once the breakpoint moves off one of them, so there every user message
 *   is sent as a text part, marked or not. Other gateways are not known to
 *   accept a breakpoint on a tool result, so they get the system prompt's
 *   only.
 *
 * A breakpoint asks for one of two lifetimes, five minutes (no `ttl`, the
 * API's default) or one hour (`ttl: "1h"`), and every breakpoint this
 * middleware places asks for the same one. LangChain's
 * `anthropicPromptCachingMiddleware` beside it must be given that lifetime
 * too: its breakpoint resolves to the last block, and the API refuses a
 * request that asks for two lifetimes on one block.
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
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import {
  isChatAnthropicModel,
  isChatOpenRouterModel,
} from "../utils/provider-errors.js";
import type { PromptCacheTtl } from "../config/schema.js";

export const SYSTEM_PROMPT_CACHE_MIDDLEWARE_NAME =
  "systemPromptCacheMiddleware";

export interface SystemPromptCacheMiddlewareOptions {
  /**
   * Model id to use when it can't be read from the request's model object.
   */
  modelId?: string;
  /** Lifetime asked for on every breakpoint. Default: five minutes. */
  ttl?: PromptCacheTtl;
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

/**
 * Whether this middleware marks a request to `model`: a native
 * `ChatAnthropic`, or any model whose id names an Anthropic one.
 */
export function takesCacheBreakpoints(
  model: unknown,
  fallbackId?: string,
): boolean {
  return (
    isChatAnthropicModel(model) ||
    isAnthropicModelId(readModelId(model, fallbackId))
  );
}

interface CacheControl {
  readonly type: "ephemeral";
  readonly ttl?: "1h";
}

const FIVE_MINUTES: CacheControl = Object.freeze({ type: "ephemeral" });
const ONE_HOUR: CacheControl = Object.freeze({ type: "ephemeral", ttl: "1h" });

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
function markHuman(
  message: HumanMessage,
  cacheControl: CacheControl,
): HumanMessage | undefined {
  const { content } = message;
  let blocks: Block[];
  if (typeof content === "string") {
    if (!content) return undefined;
    blocks = [{ type: "text", text: content, cache_control: cacheControl }];
  } else {
    const last = content.at(-1) as Block | undefined;
    if (!last || !MARKABLE_BLOCK_TYPES.has(String(last.type))) return undefined;
    if (last.type === "text" && !last.text) return undefined;
    blocks = [
      ...(content.slice(0, -1) as Block[]),
      { ...last, cache_control: cacheControl },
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
function markToolResult(
  message: ToolMessage,
  cacheControl: CacheControl,
): HumanMessage | undefined {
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
        cache_control: cacheControl,
      },
    ] as unknown as HumanMessage["content"],
  });
}

/**
 * Message content with a breakpoint on its last non-empty text part, or
 * `undefined` when it has none.
 */
function markLastText(
  content: BaseMessage["content"],
  cacheControl: CacheControl,
): Block[] | undefined {
  const blocks: Block[] =
    typeof content === "string"
      ? [{ type: "text", text: content }]
      : [...(content as Block[])];
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    if (blocks[i].type !== "text" || !blocks[i].text) continue;
    blocks[i] = { ...blocks[i], cache_control: cacheControl };
    return blocks;
  }
  return undefined;
}

/** A user message with its plain-string content as one text part. */
function withTextPart(message: BaseMessage): BaseMessage {
  if (!HumanMessage.isInstance(message)) return message;
  const { content, id, name } = message;
  if (typeof content !== "string" || !content) return message;
  return new HumanMessage({
    content: [{ type: "text", text: content }],
    ...(id ? { id } : {}),
    ...(name ? { name } : {}),
  });
}

/** How a route carries a conversation breakpoint. */
export type BreakpointRoute = "anthropic" | "openrouter";

/** A marked copy of a message, or `undefined` when it can't carry a breakpoint. */
function markMessage(
  message: BaseMessage,
  route: BreakpointRoute,
  cacheControl: CacheControl,
): BaseMessage | undefined {
  const isTool = ToolMessage.isInstance(message);
  if (!isTool && !HumanMessage.isInstance(message)) return undefined;
  if (route === "anthropic") {
    return isTool
      ? markToolResult(message, cacheControl)
      : markHuman(message, cacheControl);
  }

  const blocks = markLastText(message.content, cacheControl);
  if (!blocks) return undefined;
  const id = message.id ? { id: message.id } : {};
  if (!isTool) {
    return new HumanMessage({
      content: blocks as HumanMessage["content"],
      ...id,
    });
  }
  return new ToolMessage({
    content: blocks as ToolMessage["content"],
    tool_call_id: message.tool_call_id,
    ...id,
    ...(message.name ? { name: message.name } : {}),
    ...(message.status ? { status: message.status } : {}),
  });
}

/**
 * The request's messages with a breakpoint on the last message that can carry
 * one, or the same array when none can. Never mutates a message.
 */
export function markConversationTail(
  messages: BaseMessage[],
  route: BreakpointRoute = "anthropic",
  cacheControl: CacheControl = FIVE_MINUTES,
): BaseMessage[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const marked = markMessage(messages[index], route, cacheControl);
    if (!marked) continue;
    const next =
      route === "openrouter" ? messages.map(withTextPart) : [...messages];
    next[index] = marked;
    return next;
  }
  return messages;
}

/** The conversation breakpoint route of a Claude model, if it has one. */
function breakpointRoute(model: unknown): BreakpointRoute | undefined {
  if (isChatAnthropicModel(model)) return "anthropic";
  if (isChatOpenRouterModel(model)) return "openrouter";
  return undefined;
}

/** Create the prompt cache breakpoint middleware. */
export function createSystemPromptCacheMiddleware(
  options: SystemPromptCacheMiddlewareOptions = {},
): AgentMiddleware {
  const cacheControl = options.ttl === "1h" ? ONE_HOUR : FIVE_MINUTES;
  return createMiddleware({
    name: SYSTEM_PROMPT_CACHE_MIDDLEWARE_NAME,
    wrapModelCall: async (request, handler) => {
      if (!takesCacheBreakpoints(request.model, options.modelId)) {
        return handler(request);
      }
      const route = breakpointRoute(request.model);

      const text = request.systemPrompt ?? request.systemMessage?.text ?? "";
      const systemMessage = text
        ? new SystemMessage({
            content: [{ type: "text", text, cache_control: cacheControl }],
          })
        : request.systemMessage;
      const messages = route
        ? markConversationTail(request.messages, route, cacheControl)
        : request.messages;

      if (systemMessage === request.systemMessage && messages === request.messages) {
        return handler(request);
      }
      return handler({ ...request, systemMessage, messages });
    },
  });
}
