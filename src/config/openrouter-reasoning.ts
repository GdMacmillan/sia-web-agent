/**
 * A `ChatOpenRouter` that sends a model's earlier reasoning back to it.
 *
 * OpenRouter returns a model's reasoning with each reply: a `reasoning`
 * string, and `reasoning_details`, a list of items that may carry a signature
 * or an encrypted blob. The client keeps both on the message, as
 * `additional_kwargs.reasoning_content` and
 * `additional_kwargs.reasoning_details`. Every provider expects the list back,
 * unchanged, on that assistant message in later requests of the same thread:
 * Gemini refuses a tool loop without it, and Claude and GPT reason from
 * scratch at each step when it is missing.
 *
 * The client does not send it. Its outgoing converter builds each assistant
 * entry from the message's content and tool calls only, and it offers no
 * option to change that. So this class does two things around it:
 *
 * - **Sending.** Each of the client's three request methods runs inside a
 *   scope that holds, for every AI message of the call, the reasoning to send.
 *   The client posts with the global `fetch`; a wrapper around `fetch` adds
 *   the reasoning to the assistant entries of that one request body and lets
 *   every other request through as it is.
 * - **Receiving.** A streamed reply delivers `reasoning_details` in fragments.
 *   The generic chunk merge joins every string field of fragments that share
 *   an index, which repeats `format` once per fragment and can join two
 *   different items. This class takes the fragments off the chunks, merges
 *   them itself, and puts the finished list on one last chunk.
 *
 * Reasoning goes back only to the model that produced it, read from the
 * message's `response_metadata`. Another model would ignore it at best.
 *
 * A provider may still ignore reasoning it is sent, without an error: Claude
 * does when an earlier message, the tool list or the upstream provider has
 * changed since, or when a streamed reply is answered by a non-streamed
 * request. That costs nothing but the reasoning.
 *
 * This leans on two facts about the client that are not part of its public
 * interface: it posts a JSON body holding `messages` through the global
 * `fetch`, and it has exactly these three request methods. The tests in
 * `tests/unit/config/openrouter-reasoning.test.ts` fail if either changes.
 * This file can go once the client sends reasoning itself.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { ChatOpenRouter } from "@langchain/openrouter";
import { AIMessageChunk, type BaseMessage } from "@langchain/core/messages";
import { ChatGenerationChunk, type ChatResult } from "@langchain/core/outputs";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import { logger } from "../utils/logger.js";
import { withEarlyErrorStatus } from "./openrouter-early-error.js";

/** One item of OpenRouter's `reasoning_details`, or one streamed fragment of it. */
export type ReasoningDetail = Record<string, unknown>;

/** What one assistant entry of a request body gains. */
export type ReasoningToSend =
  | { reasoning_details: ReasoningDetail[] }
  | { reasoning: string };

interface RequestScope {
  /** The address the client posts to; only that request is changed. */
  url: string;
  /** One slot per AI message of the call, in order. */
  reasoning: Array<ReasoningToSend | undefined>;
}

const scopes = new AsyncLocalStorage<RequestScope>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The fields of a fragment that arrive in pieces and are joined in order. */
const GROWING_FIELDS = ["text", "summary", "data", "signature"];

/**
 * Join streamed `reasoning_details` fragments into the list a non-streamed
 * reply would have carried.
 *
 * Fragments belong to one item when they share `index` and `type`: a model
 * may stream a readable item and an encrypted one under the same index. A
 * fragment whose `id` differs from the item's starts a new item, so two
 * blobs are never joined. The growing fields are concatenated in arrival
 * order; every other field keeps the first value that was set.
 */
export function mergeReasoningFragments(
  fragments: readonly unknown[],
): ReasoningDetail[] {
  const merged: ReasoningDetail[] = [];
  const open = new Map<string, ReasoningDetail>();
  for (const fragment of fragments) {
    if (!isRecord(fragment)) continue;
    const key = `${String(fragment.index)}|${String(fragment.type)}`;
    const item = open.get(key);
    const anotherItem =
      item !== undefined &&
      typeof item.id === "string" &&
      typeof fragment.id === "string" &&
      item.id !== fragment.id;
    if (item === undefined || anotherItem) {
      const started = { ...fragment };
      open.set(key, started);
      merged.push(started);
      continue;
    }
    for (const [field, value] of Object.entries(fragment)) {
      if (GROWING_FIELDS.includes(field) && typeof value === "string") {
        const have = item[field];
        item[field] = typeof have === "string" ? have + value : value;
      } else if (item[field] === undefined || item[field] === null) {
        item[field] = value;
      }
    }
  }
  return merged;
}

/**
 * An OpenAI reasoning item names a short-lived server-side id. The encrypted
 * content is what the model reads, and it is accepted without the id, so the
 * id is left out rather than risk a lookup of an item that is gone.
 */
function withoutShortLivedId(detail: ReasoningDetail): ReasoningDetail {
  if (detail.format !== "openai-responses-v1" || !("id" in detail)) {
    return detail;
  }
  const { id: _id, ...rest } = detail;
  return rest;
}

/**
 * The reasoning to send back on one AI message, or undefined for none.
 *
 * Only for a message this model produced. The structured list goes back as it
 * was received; a list with an entry that is not a typed item is not sent at
 * all, because a provider refuses a damaged one. The plain string is the
 * fallback for a reply that carried no list.
 */
export function reasoningToSend(
  message: BaseMessage,
  model: string,
): ReasoningToSend | undefined {
  const meta = (message.response_metadata ?? {}) as Record<string, unknown>;
  const producedBy = meta.model_name ?? meta.model;
  if (producedBy !== model) return undefined;
  const kwargs = (message.additional_kwargs ?? {}) as Record<string, unknown>;
  const details = kwargs.reasoning_details;
  if (Array.isArray(details) && details.length > 0) {
    const sound = details.every(
      (detail) => isRecord(detail) && typeof detail.type === "string",
    );
    if (!sound) return undefined;
    return {
      reasoning_details: (details as ReasoningDetail[]).map(
        withoutShortLivedId,
      ),
    };
  }
  const text = kwargs.reasoning_content;
  if (typeof text === "string" && text.length > 0) return { reasoning: text };
  return undefined;
}

let warnedOfMismatch = false;

/**
 * Add each AI message's reasoning to the matching assistant entry of a
 * request body. The nth assistant entry belongs to the nth AI message. When
 * the counts differ the body is returned as it was: reasoning on the wrong
 * entry is refused by some providers, and no reasoning is only a loss.
 */
export function addReasoningToBody(
  bodyText: string,
  reasoning: ReadonlyArray<ReasoningToSend | undefined>,
): string {
  if (!reasoning.some((slot) => slot !== undefined)) return bodyText;
  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return bodyText;
  }
  if (!isRecord(body) || !Array.isArray(body.messages)) return bodyText;
  const assistants = body.messages.filter(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && entry.role === "assistant",
  );
  if (assistants.length !== reasoning.length) {
    if (!warnedOfMismatch) {
      warnedOfMismatch = true;
      logger.warn(
        {
          assistantEntries: assistants.length,
          aiMessages: reasoning.length,
        },
        "[openrouter-reasoning] request body does not line up with the call's AI messages; sending no reasoning",
      );
    }
    return bodyText;
  }
  assistants.forEach((entry, i) => {
    const slot = reasoning[i];
    if (slot !== undefined) Object.assign(entry, slot);
  });
  return JSON.stringify(body);
}

const WRAPPED = Symbol.for("sia-web-agent.openrouter-reasoning.fetch");

function requestUrl(input: unknown): string | undefined {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (isRecord(input) && typeof input.url === "string") return input.url;
  return undefined;
}

/**
 * Make sure the global `fetch` is wrapped. Checked before every model call,
 * because anything may replace `fetch` after this module loads. The wrapper
 * acts on a request only inside a scope, only to the scope's address, and
 * only when the body is a string. It adds the reasoning to that request, and
 * gives a failure reported in the reply its real status
 * (`openrouter-early-error.ts`).
 */
function ensureFetchWrapped(): void {
  const current = globalThis.fetch as
    | (typeof fetch & { [WRAPPED]?: true })
    | undefined;
  if (typeof current !== "function" || current[WRAPPED]) return;
  const wrapped = ((input: unknown, init?: RequestInit) => {
    const send = current as (i: unknown, o?: RequestInit) => Promise<Response>;
    const scope = scopes.getStore();
    if (
      scope === undefined ||
      init === undefined ||
      typeof init.body !== "string" ||
      requestUrl(input) !== scope.url
    ) {
      return send(input, init);
    }
    const body = addReasoningToBody(init.body, scope.reasoning);
    return send(input, body === init.body ? init : { ...init, body }).then(
      withEarlyErrorStatus,
    );
  }) as typeof fetch & { [WRAPPED]?: true };
  wrapped[WRAPPED] = true;
  globalThis.fetch = wrapped;
}

export class ReasoningChatOpenRouter extends ChatOpenRouter {
  private requestScope(messages: BaseMessage[]): RequestScope {
    ensureFetchWrapped();
    return {
      url: `${this.baseURL}/chat/completions`,
      reasoning: messages
        .filter((message) => message.getType() === "ai")
        .map((message) => reasoningToSend(message, this.model)),
    };
  }

  override async _generate(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun,
  ): Promise<ChatResult> {
    return scopes.run(this.requestScope(messages), () =>
      super._generate(messages, options, runManager),
    );
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatGenerationChunk> {
    const scope = this.requestScope(messages);
    const inner = super._streamResponseChunks(messages, options, runManager);
    const fragments: unknown[] = [];
    try {
      while (true) {
        // The client sends its request on the first step; every step runs in
        // the scope so a retried request is covered too.
        const step = await scopes.run(scope, () => inner.next());
        if (step.done) break;
        const kwargs = step.value.message.additional_kwargs;
        if (Array.isArray(kwargs?.reasoning_details)) {
          fragments.push(...kwargs.reasoning_details);
          delete kwargs.reasoning_details;
        }
        yield step.value;
      }
    } finally {
      await inner.return(undefined);
    }
    const details = mergeReasoningFragments(fragments);
    if (details.length === 0) return;
    // A streamed message does not name its model, so the list is stamped with
    // the model that was asked: the check in `reasoningToSend` reads it.
    yield new ChatGenerationChunk({
      text: "",
      message: new AIMessageChunk({
        content: "",
        additional_kwargs: { reasoning_details: details },
        response_metadata: { model: this.model, model_name: this.model },
      }),
    });
  }

  override async *_streamChatModelEvents(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun,
  ): ReturnType<ChatOpenRouter["_streamChatModelEvents"]> {
    const scope = this.requestScope(messages);
    const inner = super._streamChatModelEvents(messages, options, runManager);
    try {
      while (true) {
        const step = await scopes.run(scope, () => inner.next());
        if (step.done) break;
        yield step.value;
      }
    } finally {
      await inner.return(undefined);
    }
  }
}
