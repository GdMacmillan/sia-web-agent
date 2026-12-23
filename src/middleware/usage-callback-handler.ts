/**
 * Usage-envelope callback handler.
 *
 * Some LLM calls run outside the middleware stack — notably bare
 * `model.invoke()` sites and `.withStructuredOutput()` calls (where
 * `.invoke()` returns the parsed object, not the message). A callback handler
 * sees the raw `LLMResult` in `handleLLMEnd` regardless of return shape, so it
 * can POST the same raw usage envelope to the local events endpoint that the
 * usage-events middleware sends for the main turn.
 *
 * `handleLLMEnd` fires only on a successful completion, so one invoke yields at
 * most one POST. Best-effort: never throws, never blocks.
 *
 * When the result names no model, the model the call asked for is reported
 * instead, read from the invocation params at the start of the run.
 */
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import type { Serialized } from "@langchain/core/load/serializable";
import type { BaseMessage } from "@langchain/core/messages";
import type { LLMResult } from "@langchain/core/outputs";
import {
  emitUsageEnvelope,
  extractUsageFromLLMResult,
  warnDroppedThinking,
  type UsageEmitOptions,
} from "./usage-emit.js";

export interface UsageEnvelopeCallbackHandlerOptions extends UsageEmitOptions {
  /** Optional thread attribution; stateless sites omit it. */
  threadId?: string;
}

export class UsageEnvelopeCallbackHandler extends BaseCallbackHandler {
  name = "usageEnvelopeCallbackHandler";

  private readonly options: UsageEnvelopeCallbackHandlerOptions;

  /** The model each running call asked for, by run id. */
  private readonly requestedModels = new Map<string, string>();

  constructor(options: UsageEnvelopeCallbackHandlerOptions = {}) {
    super();
    this.options = options;
  }

  async handleChatModelStart(
    _llm: Serialized,
    _messages: BaseMessage[][],
    runId: string,
    _parentRunId?: string,
    extraParams?: Record<string, unknown>,
  ): Promise<void> {
    const params = extraParams?.invocation_params as
      | { model?: unknown; model_name?: unknown }
      | undefined;
    const model = params?.model ?? params?.model_name;
    if (typeof model === "string" && model) {
      this.requestedModels.set(runId, model);
    }
  }

  async handleLLMEnd(output: LLMResult, runId?: string): Promise<void> {
    const requested = runId ? this.requestedModels.get(runId) : undefined;
    if (runId) this.requestedModels.delete(runId);
    const message = (
      output?.generations?.[0]?.[0] as { message?: unknown } | undefined
    )?.message;
    warnDroppedThinking(message, requested);
    const params = extractUsageFromLLMResult(output);
    if (!params) return;
    if (params.model === "unknown" && requested) params.model = requested;
    if (this.options.threadId) params.threadId = this.options.threadId;
    await emitUsageEnvelope(params, this.options);
  }

  async handleLLMError(_err: unknown, runId?: string): Promise<void> {
    if (runId) this.requestedModels.delete(runId);
  }
}

/**
 * Report usage for calls made outside the middleware stack (the summarization
 * middleware invokes its model from `beforeModel`, which `wrapModelCall` never
 * sees).
 *
 * Returns a view of `model` whose `invoke` runs with a usage handler added.
 * The original is untouched, so the agent's own calls on it stay reported by
 * the usage middleware alone. A callback handler is never told the run's
 * `configurable` (core copies only primitive values into tracer metadata, not
 * into the metadata a handler receives), so the thread id is read here, from
 * the config the caller passes to `invoke`; an explicit `options.threadId`
 * wins. The caller's own callbacks are kept: `withConfig` concatenates them
 * with the handler. A model without `withConfig` is returned as is.
 */
export function withUsageReporting<T>(
  model: T,
  options: UsageEnvelopeCallbackHandlerOptions = {},
): T {
  const bindable = model as unknown as {
    withConfig?: (config: { callbacks: BaseCallbackHandler[] }) => {
      invoke: (input: unknown, config?: unknown) => unknown;
    };
  };
  if (typeof bindable.withConfig !== "function") return model;
  return new Proxy(model as object, {
    get(target, prop) {
      if (prop === "invoke") {
        return (input: unknown, config?: any) => {
          const fromRun = config?.configurable?.thread_id;
          const threadId =
            options.threadId ||
            (typeof fromRun === "string" && fromRun ? fromRun : undefined);
          const handler = createUsageEnvelopeCallbackHandler({
            ...options,
            threadId,
          });
          const bound = bindable.withConfig!.call(target, {
            callbacks: [handler],
          });
          return bound.invoke(input, config);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as T;
}

export function createUsageEnvelopeCallbackHandler(
  options: UsageEnvelopeCallbackHandlerOptions = {},
): UsageEnvelopeCallbackHandler {
  return new UsageEnvelopeCallbackHandler(options);
}
