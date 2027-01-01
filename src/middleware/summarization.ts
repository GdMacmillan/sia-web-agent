/**
 * Conversation summarization: a long conversation is shortened without losing
 * what it is about.
 *
 * Once the conversation is as long as the configured trigger, everything but
 * the newest messages is replaced by a summary. Three things decide what the
 * agent still knows afterwards:
 *
 * - **The model that is doing the work writes the summary, with the whole
 *   conversation in view.** The summary call is the request the model was
 *   about to get with one message added, so it always fits where that request
 *   does, and a provider's prompt cache serves all but the end of it. That is
 *   why the work happens in `wrapModelCall`: only there do the instructions,
 *   the tools and the messages exist as the model is sent them.
 * - **What a person wrote stays, word for word**, in its place: the newest
 *   message always, older ones up to `PERSON_MESSAGES_MAX_CHARS`. The task is
 *   never left to the summary alone.
 * - **A summary that could not be written changes nothing.** The conversation
 *   stays as it is and the next model call tries again.
 *
 * Length is what the provider reported for the newest reply, plus an estimate
 * of what was added since. It counts the instructions, the tools and the
 * model's reasoning, which the messages alone don't show.
 */

import {
  countTokensApproximately,
  createMiddleware,
  type AgentMiddleware,
} from "langchain";
import {
  AIMessage,
  HumanMessage,
  RemoveMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import { ContextOverflowError } from "@langchain/core/errors";
import { Command } from "@langchain/langgraph";
import { logger } from "../utils/logger.js";
import {
  isPersonMessage,
  SUMMARIZATION_SOURCE,
} from "../utils/person-message.js";

/** The middleware's name, which is LangChain's: a stack is addressed by name. */
export const SUMMARIZATION_MIDDLEWARE_NAME = "SummarizationMiddleware";

/** The line that opens a summary. Readers of a conversation go by it. */
export const SUMMARY_PREFIX = "Here is a summary of the conversation to date:";

/** How much of a person's older messages is kept, beside the newest one. */
export const PERSON_MESSAGES_MAX_CHARS = 40_000;

/**
 * The least a summary must replace, in estimated tokens. Below it the length
 * is somewhere a summary can't reach (the instructions, the newest messages,
 * what a person wrote), and every model call would write a new one.
 */
export const MIN_REPLACED_TOKENS = 10_000;

/** LangGraph keeps a model call with this tag out of the messages stream. */
const NO_STREAM_TAG = "nostream";

export interface SummarizationOptions {
  /** Shorten the conversation once it is this many tokens long. */
  triggerTokens: number;
  /** How many of the newest messages stay as they are. */
  keepMessages: number;
  /**
   * The stack's usage-events middleware. It sits outside this one and sees
   * only the call that follows a summary, so the summary call goes through it
   * here.
   */
  usageEvents?: AgentMiddleware;
}

/** What a summary changes in a conversation. */
interface Shortening {
  /** Ids of the messages that go, the one the summary replaces included. */
  replaced: ReadonlySet<string>;
  summary: HumanMessage;
}

const summaryInstruction = (keepMessages: number): HumanMessage =>
  new HumanMessage({
    content: `This conversation has reached its length limit and is about to be shortened. What you write now replaces everything before the last ${keepMessages} messages. You then carry on from your text, those last messages, and the recent messages people wrote, which stay as they are.

Reply with that text only. Do not call a tool, do not go on with the work, and do not answer anyone. What you leave out is gone, so write for someone who has seen none of it:

1. The task. Everything that was asked for and is not finished, with every requirement, limit and decision that still holds. Name the requests that are finished, so that they are not done again.
2. What was done. What was read, made, changed, tested or sent, with exact names, paths, ids, versions, links and commands, and what came of it.
3. What was found out. Facts, figures and causes that will be needed again, what failed and why, and what not to try again.
4. Where it stands. The state of each open item, keeping apart what is only prepared and what is really done, and the next step.

Leave out tool output that won't be needed again. Carry over what still matters from an earlier summary.`,
    additional_kwargs: { lc_source: SUMMARIZATION_SOURCE },
  });

/** How long the conversation is, in tokens of the request that carries it. */
function conversationTokens(messages: BaseMessage[]): number {
  const at = messages.findLastIndex((m) => AIMessage.isInstance(m));
  const usage = (messages[at] as AIMessage | undefined)?.usage_metadata;
  if (!usage?.input_tokens) return countTokensApproximately(messages);
  return (
    usage.input_tokens +
    (usage.output_tokens ?? 0) +
    countTokensApproximately(messages.slice(at + 1))
  );
}

/** Everything before the newest messages, never parting a call from its results. */
function olderMessages(messages: BaseMessage[], keep: number): BaseMessage[] {
  let cutoff = Math.max(0, messages.length - keep);
  while (cutoff > 0 && messages[cutoff]?.type === "tool") cutoff -= 1;
  return messages.slice(0, cutoff);
}

/** The person's messages among the older ones that stay as they are. */
function keptPersonMessages(older: BaseMessage[]): Set<BaseMessage> {
  const kept = new Set<BaseMessage>();
  let chars = 0;
  for (const message of older.filter(isPersonMessage).reverse()) {
    chars += message.text.length;
    if (kept.size > 0 && chars > PERSON_MESSAGES_MAX_CHARS) break;
    kept.add(message);
  }
  return kept;
}

/** `messages` as they are once the summary has taken its place. */
function shortened(
  messages: BaseMessage[],
  { replaced, summary }: Shortening,
): BaseMessage[] {
  return messages.flatMap((message) => {
    if (message.id === summary.id) return [summary];
    return message.id && replaced.has(message.id) ? [] : [message];
  });
}

/** `model`, with its calls left out of what the run streams to its reader. */
function unstreamed<T>(model: T): T {
  return new Proxy(model as object, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop !== "bindTools") return value.bind(target);
      return (...args: unknown[]) =>
        value.apply(target, args).withConfig({
          tags: [NO_STREAM_TAG],
          metadata: { lc_source: SUMMARIZATION_SOURCE },
        });
    },
  }) as T;
}

/**
 * Whether the provider turned the request itself down, as one that is too
 * long is. Asking for less may then work, where after a rate limit, an outage
 * or a spending limit it would not.
 */
function isRefusedRequest(error: unknown): boolean {
  if (ContextOverflowError.isInstance(error)) return true;
  const { status, statusCode, cause } = (error ?? {}) as {
    status?: unknown;
    statusCode?: unknown;
    cause?: unknown;
  };
  if ([400, 413].includes((status ?? statusCode) as number)) return true;
  // LangChain wraps what a middleware further in throws.
  return cause !== undefined && isRefusedRequest(cause);
}

/** The text of a reply, or nothing when it went on with the work instead. */
function summaryText(reply: AIMessage): string {
  return reply.tool_calls?.length ? "" : reply.text.trim();
}

/** Create the summarization middleware. */
export function createSummarizationMiddleware(
  options: SummarizationOptions,
): AgentMiddleware {
  const { triggerTokens, keepMessages, usageEvents } = options;
  // A model call that fails is retried from outside with the same state; the
  // summary already paid for is used again.
  const written = new WeakMap<BaseMessage[], Shortening>();

  /** The summary, or `undefined` when none could be written. */
  async function write(
    request: any,
    handler: any,
    older: BaseMessage[],
  ): Promise<string | undefined> {
    const ask = async (messages: BaseMessage[], changes = {}) => {
      const summaryRequest = {
        ...request,
        ...changes,
        model: unstreamed(request.model),
        // `null`, because LangChain reads `undefined` as "the agent's own".
        responseFormat: null,
        messages: [...messages, summaryInstruction(keepMessages)],
      };
      const report = usageEvents?.wrapModelCall as any;
      return summaryText(
        await (report ? report(summaryRequest, handler) : handler(summaryRequest)),
      );
    };

    const olderIds = new Set(older.map((m) => m.id));
    const newerIds = new Set(
      request.state.messages
        .map((m: BaseMessage) => m.id)
        .filter((id?: string) => !olderIds.has(id)),
    );
    const attempts = [
      () => ask(request.messages),
      // Shorter, and with nothing to do but write. It costs a full read, so
      // it is only for a model that did not write or a request refused.
      () =>
        ask(
          request.messages.filter((m: BaseMessage) => !newerIds.has(m.id)),
          { toolChoice: "none" },
        ),
    ];

    let reason = "";
    for (const attempt of attempts) {
      try {
        const text = await attempt();
        if (text) return text;
        reason = "the reply was not a summary";
      } catch (error) {
        if (request.runtime?.signal?.aborted) throw error;
        reason = error instanceof Error ? error.message : String(error);
        if (!isRefusedRequest(error)) break;
      }
    }
    logger.warn(
      { reason },
      "[Summarization] no summary was made; keeping the conversation as it is",
    );
    return undefined;
  }

  /** How to shorten the conversation now, or `undefined` to leave it. */
  async function shorten(
    request: any,
    handler: any,
  ): Promise<Shortening | undefined> {
    const messages: BaseMessage[] = request.state.messages;
    const before = written.get(messages);
    if (before) return before;
    if (conversationTokens(messages) < triggerTokens) return undefined;

    const older = olderMessages(messages, keepMessages);
    const kept = keptPersonMessages(older);
    const replaced = older.filter((message) => !kept.has(message));
    // The summary stands where the last of them stood, so that everything
    // stays in the order it happened. Not in place of a system message: the
    // host may send that one again under its id, over the summary.
    const place = replaced.findLast((message) => message.type !== "system");
    if (
      !place?.id ||
      countTokensApproximately(replaced) < MIN_REPLACED_TOKENS
    ) {
      return undefined;
    }

    const text = await write(request, handler, older);
    if (!text) return undefined;
    const shortening: Shortening = {
      replaced: new Set(replaced.map((message) => message.id as string)),
      summary: new HumanMessage({
        id: place.id,
        content: `${SUMMARY_PREFIX}\n\n${text}`,
        additional_kwargs: { lc_source: SUMMARIZATION_SOURCE },
      }),
    };
    written.set(messages, shortening);
    return shortening;
  }

  return createMiddleware({
    name: SUMMARIZATION_MIDDLEWARE_NAME,
    wrapModelCall: async (request: any, handler: any): Promise<any> => {
      const shortening = await shorten(request, handler);
      if (!shortening) return handler(request);

      const response = await handler({
        ...request,
        messages: shortened(request.messages, shortening),
      });
      // A structured response ends the run and can't carry a state update.
      if (!AIMessage.isInstance(response)) return response;
      const { replaced, summary } = shortening;
      return new Command({
        update: {
          messages: [
            ...[...replaced]
              .filter((id) => id !== summary.id)
              .map((id) => new RemoveMessage({ id })),
            summary,
          ],
        },
      });
    },
  });
}
