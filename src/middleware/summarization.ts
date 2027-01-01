/**
 * Conversation summarization that never trades the history for a failure.
 *
 * LangChain's `summarizationMiddleware` replaces the older messages with a
 * summary once the conversation is long enough. It catches an error from its
 * own model call and uses the error's text as the summary, so a rate limit or
 * an outage at that moment would wipe the older messages. This wrapper looks
 * at the result first: with no real summary the messages stay as they are, and
 * the next model call tries again.
 */

import { summarizationMiddleware, type AgentMiddleware } from "langchain";
import type { BaseMessage } from "@langchain/core/messages";
import { logger } from "../utils/logger.js";

export type SummarizationOptions = Parameters<
  typeof summarizationMiddleware
>[0];

/** What LangChain writes in place of a summary it could not make. */
const FAILED_CALL = "Error generating summary";
const NOTHING_FITTED = "Previous conversation was too long to summarize.";

/** The new summary in an update, without the line that introduces it. */
function summaryIn(messages: readonly BaseMessage[]): string | undefined {
  const message = messages.find(
    (m) => m.additional_kwargs?.lc_source === "summarization",
  );
  if (!message) return undefined;
  const { text } = message;
  return text.slice(text.indexOf("\n\n") + 2).trim();
}

/** Why an update holds no real summary, or undefined when it does. */
function failureIn(messages: readonly BaseMessage[]): string | undefined {
  const summary = summaryIn(messages);
  if (summary === undefined) return undefined;
  if (summary === "") return "the summary was empty";
  if (summary === NOTHING_FITTED) return summary;
  return summary.startsWith(FAILED_CALL) ? summary : undefined;
}

/**
 * `summarizationMiddleware` with the same options and the same name, which
 * leaves the conversation alone when no summary was made.
 */
export function createSummarizationMiddleware(
  options: SummarizationOptions,
): AgentMiddleware {
  const inner = summarizationMiddleware(options) as AgentMiddleware;
  const hook = inner.beforeModel;
  const summarize = (
    typeof hook === "function" ? hook : hook?.hook
  ) as ((state: any, runtime: any) => Promise<any>) | undefined;
  if (!summarize) return inner;

  return {
    ...inner,
    beforeModel: async (state: any, runtime: any) => {
      const update = await summarize(state, runtime);
      const failure = failureIn(update?.messages ?? []);
      if (failure === undefined) return update;
      logger.warn(
        { reason: failure },
        "[Summarization] no summary was made; keeping the conversation as it is",
      );
      return undefined;
    },
  } as AgentMiddleware;
}
