/**
 * Raw usage-emit core.
 *
 * Extracted from usage-events.ts so the same POST contract can be
 * reused from a callback handler (for bare `model.invoke()` sites that sit
 * outside the middleware stack). Behavior is identical to the middleware's
 * original inline implementation.
 *
 * The emit POSTs raw token counts to the local events endpoint. Everything
 * downstream is a host concern this module is deliberately blind to — it
 * never computes cost. The one cost it carries is one a provider reported
 * for a call that is not a chat completion, forwarded as given
 * (`reportedCostUsd`, sent with a `kind` by a component through
 * `deps.usage.report`, `src/components/usage.ts`).
 *
 * No-op gates: SIAD_EVENTS_URL/SIAD_LOCAL_TOKEN unset (standalone OSS mode),
 * SIA_AGENT_ID/SIA_WORKSPACE_ID unset, or no usage in the result.
 *
 * Best-effort: every error is caught and dropped. Never throws.
 */
import type { LLMResult, ChatGeneration } from "@langchain/core/outputs";
import { isAIMessage } from "@langchain/core/messages";
import axios from "axios";
import { getConfig } from "../config/index.js";
import { logger } from "../utils/logger.js";

export const POST_TIMEOUT_MS = 2000;

/**
 * The provider's completion id for an AI message (OpenRouter's `gen-...`,
 * Anthropic's `msg_...`).
 *
 * `response_metadata` is checked first. ChatOpenRouter does not put the id
 * there, and ChatAnthropic does not when it streams: both set it on
 * `message.id`, so that is the fallback, but only for a message from one of
 * those providers and never a `run-` id (the id core assigns from the run
 * when a provider sent none). Returns undefined when there is no such id.
 */
export function extractProviderCompletionId(message: {
  id?: string;
  response_metadata?: Record<string, unknown>;
}): string | undefined {
  const meta = message.response_metadata ?? {};
  const fromMeta = (meta.id ?? meta.generation_id) as string | undefined;
  if (fromMeta) return fromMeta;
  const id = message.id;
  if (typeof id !== "string" || !id) return undefined;
  if (meta.model_provider === "openrouter" && !id.startsWith("run-")) {
    return id;
  }
  if (meta.model_provider === "anthropic" && id.startsWith("msg_")) {
    return id;
  }
  return undefined;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type HttpPost = (
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string>,
  timeoutMs: number,
) => Promise<void>;

export const defaultPost: HttpPost = async (url, body, headers, timeoutMs) => {
  await axios({
    method: "POST",
    url,
    data: body,
    headers: { "Content-Type": "application/json", ...headers },
    timeout: timeoutMs,
  });
};

export function generateRunId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `run-${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
}

/** Gate/identity overrides. Each falls back to the matching env var. */
export interface UsageEmitOptions {
  eventsUrl?: string;
  localToken?: string;
  agentId?: string;
  workspaceId?: string;
  provider?: string;
  /** Inject HTTP poster for tests. Defaults to axios. */
  httpPost?: HttpPost;
}

interface ResolvedEnv {
  eventsUrl?: string;
  localToken?: string;
  agentId?: string;
  workspaceId?: string;
  provider: string;
}

/** Resolve gate vars + provider from explicit options, else `process.env`. */
export function resolveEnv(options: UsageEmitOptions = {}): ResolvedEnv {
  return {
    eventsUrl: options.eventsUrl ?? process.env.SIAD_EVENTS_URL,
    localToken: options.localToken ?? process.env.SIAD_LOCAL_TOKEN,
    agentId: options.agentId ?? process.env.SIA_AGENT_ID,
    workspaceId: options.workspaceId ?? process.env.SIA_WORKSPACE_ID,
    provider: options.provider ?? getConfig().llm.provider,
  };
}

/** Normalized token usage forwarded in the raw envelope. */
export interface UsageEnvelopeParams {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  /** Prompt-cache write tokens. Omitted = not reported; 0 = none written. */
  cacheWriteTokens?: number;
  threadId?: string;
  providerMetadata?: Record<string, unknown>;
  /**
   * What was paid for, on an event that is not a chat completion (such as
   * `"image"`). Never set on a token event.
   */
  kind?: string;
  /**
   * The cost in USD the provider reported for that call. Never set on a
   * token event, where the agent reports tokens, not cost.
   */
  reportedCostUsd?: number;
}

/**
 * Build the raw envelope, apply the no-op gates, and POST it best-effort.
 * Never throws. Returns true when a POST was attempted, false on a no-op.
 */
export async function emitUsageEnvelope(
  params: UsageEnvelopeParams,
  options: UsageEmitOptions = {},
): Promise<boolean> {
  try {
    const { eventsUrl, localToken, agentId, workspaceId, provider } =
      resolveEnv(options);

    if (!eventsUrl || !localToken) return false;
    if (!agentId || !workspaceId) return false;

    const body: Record<string, unknown> = {
      agentId,
      workspaceId,
      timestamp: new Date().toISOString(),
      provider,
      model: params.model,
      inputTokens: params.inputTokens,
      outputTokens: params.outputTokens,
      runId: generateRunId(),
    };
    if (params.threadId) body.threadId = params.threadId;
    if (params.cachedTokens !== undefined)
      body.cachedTokens = params.cachedTokens;
    if (params.cacheWriteTokens !== undefined)
      body.cacheWriteTokens = params.cacheWriteTokens;
    if (
      params.providerMetadata &&
      Object.keys(params.providerMetadata).length > 0
    ) {
      body.providerMetadata = params.providerMetadata;
    }
    if (params.kind !== undefined) body.kind = params.kind;
    if (params.reportedCostUsd !== undefined)
      body.reportedCostUsd = params.reportedCostUsd;

    const httpPost = options.httpPost ?? defaultPost;
    await httpPost(
      eventsUrl,
      body,
      { Authorization: `Bearer ${localToken}` },
      POST_TIMEOUT_MS,
    );
    logger.debug(
      `[UsageEmit] posted model=${params.model} in=${params.inputTokens} out=${params.outputTokens}`,
    );
    return true;
  } catch (err) {
    logger.debug("[UsageEmit] dropped: " + errMsg(err));
    return false;
  }
}

/**
 * How many thinking blocks the provider reports it left out of a request
 * because the conversation before them had changed (see
 * `thinkingBindingFor` in `config/model-config.ts`). 0 when it reports none.
 */
export function countDroppedThinking(message: unknown): number {
  const transformations = (
    message as
      | { additional_kwargs?: { input_transformations?: unknown } }
      | undefined
  )?.additional_kwargs?.input_transformations;
  if (!Array.isArray(transformations)) return 0;
  return transformations.filter(
    (entry) => entry?.reason === "prefix_binding_mismatch",
  ).length;
}

/**
 * Warn when a reply reports dropped thinking blocks. The request succeeded,
 * so without this line a change to earlier messages would go unseen. Logs
 * the model and the count, never content.
 */
export function warnDroppedThinking(
  message: unknown,
  model: string | undefined,
): void {
  const dropped = countDroppedThinking(message);
  if (dropped === 0) return;
  logger.warn(
    { model: model ?? "unknown", dropped },
    "earlier thinking was dropped: the conversation before it changed",
  );
}

/** A token count is a finite non-negative integer; anything else is unreported. */
function asTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

/** `prompt_tokens_details.cache_write_tokens` from a raw provider usage object. */
function rawCacheWrite(usage: unknown): number | undefined {
  const details = (
    usage as { prompt_tokens_details?: { cache_write_tokens?: unknown } }
  )?.prompt_tokens_details;
  return asTokenCount(details?.cache_write_tokens);
}

/**
 * Prompt-cache write count carried on a chat message, or `undefined` when the
 * message does not report one. Checked in order:
 *
 * 1. `usage_metadata.input_token_details.cache_creation` — LangChain's
 *    normalized field. Some chat models set it; ChatOpenRouter 0.4.x does not.
 * 2. `response_metadata.usage.prompt_tokens_details.cache_write_tokens` — the
 *    raw provider usage, where a model keeps it on the message.
 *
 * 0 is a real answer ("none written") and is returned as 0.
 */
export function readCacheWriteTokensFromMessage(
  message: unknown,
): number | undefined {
  const m = message as
    | {
        usage_metadata?: {
          input_token_details?: { cache_creation?: unknown };
        };
        response_metadata?: { usage?: unknown };
      }
    | undefined;
  return (
    asTokenCount(m?.usage_metadata?.input_token_details?.cache_creation) ??
    rawCacheWrite(m?.response_metadata?.usage)
  );
}

/**
 * Prompt-cache write count from an `LLMResult`: the generation's message
 * first (see `readCacheWriteTokensFromMessage`), then the raw usage on
 * `llmOutput.tokenUsage`, which is where ChatOpenRouter keeps it.
 */
export function readCacheWriteTokens(output: LLMResult): number | undefined {
  const gen = output?.generations?.[0]?.[0] as ChatGeneration | undefined;
  const message = (gen as { message?: unknown } | undefined)?.message;
  return (
    readCacheWriteTokensFromMessage(message) ??
    rawCacheWrite(
      (output?.llmOutput as { tokenUsage?: unknown } | undefined)?.tokenUsage,
    )
  );
}

/**
 * Extract normalized token usage from a LangChain `LLMResult`. Mirrors the
 * middleware's read of an `AIMessage`, but works from the raw result so it
 * covers `.withStructuredOutput()` sites (where `.invoke()` returns the parsed
 * object, not the message). Returns `null` when no usage is present.
 *
 * Primary source: the `ChatGeneration`'s `message` (usage_metadata +
 * response_metadata). Fallback: `llmOutput.tokenUsage|estimatedTokenUsage`.
 */
export function extractUsageFromLLMResult(
  output: LLMResult,
): UsageEnvelopeParams | null {
  const gen = output?.generations?.[0]?.[0] as ChatGeneration | undefined;
  const message = (gen as { message?: unknown } | undefined)?.message;
  const cacheWriteTokens = readCacheWriteTokens(output);
  const cacheWrite =
    cacheWriteTokens !== undefined ? { cacheWriteTokens } : {};

  if (message && isAIMessage(message as never)) {
    const aiMessage = message as {
      id?: string;
      usage_metadata?: {
        input_tokens?: number;
        output_tokens?: number;
        input_token_details?: { cache_read?: number };
      };
      response_metadata?: Record<string, unknown>;
    };
    const usage = aiMessage.usage_metadata;
    if (usage) {
      const inputTokens =
        typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
      const outputTokens =
        typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
      const cachedRead = usage.input_token_details?.cache_read;
      const cachedTokens =
        typeof cachedRead === "number" ? cachedRead : undefined;

      const meta = (aiMessage.response_metadata ?? {}) as Record<
        string,
        unknown
      >;
      const generationId = extractProviderCompletionId(aiMessage);
      const responseModel = (meta.model ?? meta.model_name) as
        | string
        | undefined;

      const providerMetadata: Record<string, unknown> = {};
      if (generationId) providerMetadata.generationId = generationId;
      if (responseModel) providerMetadata.model = responseModel;

      return {
        model: responseModel ?? "unknown",
        inputTokens,
        outputTokens,
        cachedTokens,
        ...cacheWrite,
        providerMetadata:
          Object.keys(providerMetadata).length > 0
            ? providerMetadata
            : undefined,
      };
    }
  }

  // Fallback: aggregate token usage on llmOutput.
  const llmOutput = output?.llmOutput as
    | {
        tokenUsage?: { promptTokens?: number; completionTokens?: number };
        estimatedTokenUsage?: {
          promptTokens?: number;
          completionTokens?: number;
        };
      }
    | undefined;
  const tokenUsage = llmOutput?.tokenUsage ?? llmOutput?.estimatedTokenUsage;
  if (tokenUsage) {
    const inputTokens =
      typeof tokenUsage.promptTokens === "number" ? tokenUsage.promptTokens : 0;
    const outputTokens =
      typeof tokenUsage.completionTokens === "number"
        ? tokenUsage.completionTokens
        : 0;
    if (inputTokens === 0 && outputTokens === 0) return null;
    return { model: "unknown", inputTokens, outputTokens, ...cacheWrite };
  }

  return null;
}
