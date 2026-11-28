/**
 * `deps.usage` — how a component tells the host what a paid call cost. See
 * `docs/COMPONENTS.md` §5 and `docs/HOST_CONTRACT.md` §2.
 *
 * A report travels the same path as the agent's own token usage
 * (`emitUsageEnvelope`, `src/middleware/usage-emit.ts`): the same endpoint,
 * the same gates, the same identity fields and a fresh `runId`. It carries
 * zero tokens and two fields a token event never has: `kind` and
 * `reportedCostUsd`. Without a usage endpoint configured it does nothing.
 *
 * Best-effort, like every usage event: `report` never throws and never
 * rejects. An invalid report is logged and dropped before anything is sent.
 */

import {
  emitUsageEnvelope,
  type UsageEmitOptions,
} from "../middleware/usage-emit.js";
import { logger as defaultLogger } from "../utils/logger.js";

/** The largest cost one report may carry, in USD. */
export const MAX_REPORTED_COST_USD = 1000;

/** `kind`: lowercase, starts with a letter or digit, at most 64 characters. */
export const USAGE_KIND_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const MAX_MODEL_LENGTH = 256;

export interface UsageReport {
  /** What was paid for, such as `"image"`. */
  kind: string;
  /** The model or product the provider billed. */
  model: string;
  /** The cost the provider reported for the call, in USD. */
  costUsd: number;
  /** The conversation the call ran in, when there is one. */
  threadId?: string;
}

export interface ComponentUsage {
  /**
   * Report one paid call to the host. Resolves to `true` when the report
   * was sent, `false` when it was invalid, when no usage endpoint is
   * configured, or when sending failed. Never throws or rejects.
   */
  report(input: UsageReport): Promise<boolean>;
}

type WarnLogger = { warn: (...args: any[]) => unknown };

export interface CreateComponentUsageOptions extends UsageEmitOptions {
  /** Where an invalid report is logged. Defaults to the agent's logger. */
  logger?: WarnLogger;
}

type Checked =
  | {
      ok: true;
      kind: string;
      model: string;
      costUsd: number;
      threadId?: string;
    }
  | { ok: false; reason: string };

/** Validate a report; trims `kind`, `model` and `threadId`. */
export function checkUsageReport(input: unknown): Checked {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, reason: "a report must be an object" };
  }
  const { kind, model, costUsd, threadId } = input as Record<string, unknown>;

  const k = typeof kind === "string" ? kind.trim() : "";
  if (!USAGE_KIND_PATTERN.test(k)) {
    return {
      ok: false,
      reason: `kind must be 1 to 64 lowercase letters, digits, ".", "_" or "-", got ${JSON.stringify(kind)}`,
    };
  }
  const m = typeof model === "string" ? model.trim() : "";
  if (m === "" || m.length > MAX_MODEL_LENGTH) {
    return {
      ok: false,
      reason: `model must be a non-empty string of at most ${MAX_MODEL_LENGTH} characters`,
    };
  }
  if (
    typeof costUsd !== "number" ||
    !Number.isFinite(costUsd) ||
    costUsd < 0 ||
    costUsd > MAX_REPORTED_COST_USD
  ) {
    return {
      ok: false,
      reason: `costUsd must be a number from 0 to ${MAX_REPORTED_COST_USD}, got ${String(costUsd)}`,
    };
  }
  if (threadId !== undefined && typeof threadId !== "string") {
    return { ok: false, reason: "threadId must be a string when given" };
  }
  const t = typeof threadId === "string" ? threadId.trim() : "";
  return {
    ok: true,
    kind: k,
    model: m,
    costUsd,
    ...(t !== "" ? { threadId: t } : {}),
  };
}

/** A `deps.usage` bound to the usage endpoint the process was spawned with. */
export function createComponentUsage(
  opts: CreateComponentUsageOptions = {},
): ComponentUsage {
  const { logger = defaultLogger, ...emitOptions } = opts;
  return Object.freeze({
    async report(input: UsageReport): Promise<boolean> {
      try {
        const checked = checkUsageReport(input);
        if (!checked.ok) {
          logger.warn(
            { reason: checked.reason },
            "[usage] report dropped: invalid",
          );
          return false;
        }
        return await emitUsageEnvelope(
          {
            model: checked.model,
            inputTokens: 0,
            outputTokens: 0,
            ...(checked.threadId !== undefined
              ? { threadId: checked.threadId }
              : {}),
            kind: checked.kind,
            reportedCostUsd: checked.costUsd,
          },
          emitOptions,
        );
      } catch {
        return false;
      }
    },
  });
}
