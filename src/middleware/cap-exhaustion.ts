/**
 * Cap-exhaustion middleware.
 *
 * Detects a provider error that means the key cannot spend and surfaces it
 * as a `cap_exhausted` custom event, so a stream consumer can see why the run
 * stopped. The model error is re-thrown unchanged after the event dispatches,
 * so the agent's normal retry / abort paths still run.
 *
 * - OpenRouter refuses with HTTP 402 or 403 and names the limit in
 *   `metadata.limit_source` (`classifyOpenRouterSpendError` in
 *   `utils/provider-errors.ts`): `key_limit`, `credits` or `budget_limit`.
 * - A native Anthropic model's errors are classified by
 *   `classifyAnthropicAccountError` there: out of credit, a spend limit, an
 *   invalid key, a missing workspace, or no key at all. Its reasons start
 *   with `anthropic_`.
 *
 * With `finalReply` (the main agent only), a spend refusal that comes after
 * the run has already produced a reply asks the host for one final message
 * (`final-reply.ts`) and returns it instead of throwing, which ends the run.
 * At most one attempt is made per run. A sub-agent's spend refusal is turned
 * into the `task` call's error result, so that the main agent's next model
 * call is the one that decides.
 */

import { createMiddleware, ToolMessage, type AgentMiddleware } from "langchain";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { dispatchCustomEvent } from "@langchain/core/callbacks/dispatch";
import { z } from "zod";
import { logger } from "../utils/logger.js";
import {
  classifyAnthropicAccountError,
  classifyOpenRouterSpendError,
  isChatAnthropicModel,
  isSpendReason,
} from "../utils/provider-errors.js";
import { isPersonMessage } from "../utils/person-message.js";
import {
  finalReplyMessage,
  requestFinalReply,
  type FinalReplyOptions,
} from "./final-reply.js";

export const CapExhaustedDataSchema = z.object({
  reason: z.string(),
  message: z.string().optional(),
  model: z.string().optional(),
  /** The run ended normally, its last message being the final reply. */
  finalReply: z.boolean().optional(),
  timestamp: z.number(),
});

export type CapExhaustedData = z.infer<typeof CapExhaustedDataSchema>;

export interface CapExhaustedEvent {
  type: "cap_exhausted";
  data: CapExhaustedData;
}

// One-liner so `format-template-literals.js` doesn't collapse a multi-line
// ternary inside a template literal interpolation.
const errMsg = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

export interface CapExhaustionMiddlewareOptions {
  logger?: { warn: (m: string) => void };
  /**
   * Ask the host for a final reply when a run is cut off (the main agent's
   * stack). `true` reads the host from the environment.
   */
  finalReply?: boolean | FinalReplyOptions;
}

interface ErrLike {
  message?: string;
}

/** The most threads whose latest run is remembered. */
export const MAX_REMEMBERED_RUNS = 200;

/** What one run of a thread has done so far. */
interface RunRecord {
  /** Ids of the replies that were already there when the run began. */
  earlierReplies: Set<string>;
  finalReplyTried: boolean;
}

/**
 * Whether this run has replied since the newest message from a person, so
 * that there is work to wrap up.
 */
function hasRepliedThisRun(
  messages: BaseMessage[],
  earlierReplies: ReadonlySet<string>,
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (isPersonMessage(message)) return false;
    if (AIMessage.isInstance(message) && !earlierReplies.has(message.id ?? "")) {
      return true;
    }
  }
  return false;
}

const threadKeyOf = (runtime: unknown): string =>
  String(
    (runtime as { configurable?: { thread_id?: unknown } } | undefined)
      ?.configurable?.thread_id ?? "",
  );

/**
 * The reason for an error that came out of a sub-agent, whose model is not at
 * hand: `ChatOpenRouter`'s errors carry `statusCode`, Anthropic's `status`.
 */
function subagentReasonOf(err: unknown): string | undefined {
  return typeof (err as { statusCode?: unknown })?.statusCode === "number"
    ? classifyOpenRouterSpendError(err)
    : classifyAnthropicAccountError(err);
}

function modelIdOf(model: unknown): string | undefined {
  const m = model as { modelName?: unknown; model?: unknown } | undefined;
  if (typeof m?.modelName === "string") return m.modelName;
  if (typeof m?.model === "string") return m.model;
  return undefined;
}

export function createCapExhaustionMiddleware(
  options: CapExhaustionMiddlewareOptions = {},
): AgentMiddleware {
  const log = options.logger ?? { warn: (m: string) => logger.warn(m) };

  const finalReplyOptions: FinalReplyOptions | undefined =
    options.finalReply === true ? {} : options.finalReply || undefined;
  // One entry per thread, replaced when its next run starts. The map is kept
  // in order of last write, so the thread dropped is the one idle longest.
  const runs = new Map<string, RunRecord>();
  const remember = (key: string, record: RunRecord): void => {
    runs.delete(key);
    runs.set(key, record);
    if (runs.size > MAX_REMEMBERED_RUNS) {
      runs.delete(runs.keys().next().value as string);
    }
  };

  const reasonOf = (error: unknown, model: unknown): string | undefined =>
    isChatAnthropicModel(model)
      ? classifyAnthropicAccountError(error)
      : classifyOpenRouterSpendError(error);

  /** The final reply for this refusal, when one is due and the host gives it. */
  const finalReplyFor = async (
    reason: string,
    request: any,
  ): Promise<string | undefined> => {
    if (!finalReplyOptions || !isSpendReason(reason)) return undefined;
    const key = threadKeyOf(request?.runtime);
    const run = runs.get(key) ?? {
      earlierReplies: new Set<string>(),
      finalReplyTried: false,
    };
    const messages: BaseMessage[] = request?.messages ?? [];
    if (run.finalReplyTried || !hasRepliedThisRun(messages, run.earlierReplies)) {
      return undefined;
    }
    remember(key, { ...run, finalReplyTried: true });
    return requestFinalReply(
      reason,
      messages,
      finalReplyOptions,
      request?.runtime?.signal,
    );
  };

  return createMiddleware({
    name: "capExhaustionMiddleware",

    ...(finalReplyOptions
      ? {
          beforeAgent: (state: any, runtime: any) => {
            remember(threadKeyOf(runtime), {
              earlierReplies: new Set<string>(
                (state?.messages ?? [])
                  .filter((m: BaseMessage) => AIMessage.isInstance(m))
                  .map((m: BaseMessage) => m.id ?? ""),
              ),
              finalReplyTried: false,
            });
          },
          // A sub-agent's refusal would otherwise end the whole run from
          // inside the `task` call, before the main agent could say anything.
          wrapToolCall: async (request: any, handler: any) => {
            try {
              return await handler(request);
            } catch (err) {
              const reason =
                request?.toolCall?.name === "task"
                  ? subagentReasonOf(err)
                  : undefined;
              if (!reason || !isSpendReason(reason)) throw err;
              return new ToolMessage({
                content:
                  "Error: the sub-agent stopped because the spending limit for model calls was reached.",
                tool_call_id: request.toolCall.id ?? "",
                name: "task",
                status: "error",
              });
            }
          },
        }
      : {}),

    wrapModelCall: async (request: any, handler: any) => {
      // `runtime.writer` is the only path that reaches `streamMode: "custom"`
      // consumers.
      const runtimeWriter = (
        request as { runtime?: { writer?: (chunk: unknown) => void } }
      )?.runtime?.writer;
      try {
        return await handler(request);
      } catch (err) {
        const reason = reasonOf(err, request?.model);
        if (!reason) throw err;
        const text = await finalReplyFor(reason, request);
        const event: CapExhaustedEvent = {
          type: "cap_exhausted",
          data: {
            reason,
            message: (err as ErrLike).message,
            model: modelIdOf(request?.model),
            ...(text ? { finalReply: true } : {}),
            timestamp: Date.now(),
          },
        };
        if (typeof runtimeWriter === "function") {
          try {
            runtimeWriter(event);
          } catch (writerErr) {
            log.warn(
              "[CapExhaustion] runtime.writer threw: " + errMsg(writerErr),
            );
          }
        }
        try {
          await dispatchCustomEvent("cap_exhausted", event.data);
        } catch (dispatchErr) {
          log.warn(
            "[CapExhaustion] dispatchCustomEvent failed: " +
              errMsg(dispatchErr),
          );
        }
        if (text) return finalReplyMessage(text);
        throw err;
      }
    },
  });
}
