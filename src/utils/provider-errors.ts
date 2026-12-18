/**
 * Provider errors that mean "this key cannot spend", as opposed to a bad
 * request, a rate limit that will clear, or a transient failure.
 *
 * Retrying such an error cannot help, and the person who owns the key is the
 * only one who can fix it, so the agent reports it as a `cap_exhausted` event
 * with a reason the host can turn into a message (see
 * `middleware/cap-exhaustion.ts`).
 *
 * Anthropic's errors are read from the `@anthropic-ai/sdk` `APIError` that
 * `ChatAnthropic` rethrows: `status`, the error `type` and `error_code` from
 * the JSON body, and the API's own message. Matching on message text is kept
 * to the phrases Anthropic documents for each case.
 */

/** Why an Anthropic key cannot spend. */
export type AnthropicAccountReason =
  /** The organization is out of credit, or billing failed. */
  | "anthropic_credit"
  /** A spend limit set on the organization or workspace was reached. */
  | "anthropic_spend_limit"
  /** The key is malformed, revoked or expired, or not allowed this request. */
  | "anthropic_key_invalid"
  /** The key needs a workspace and none (or an unknown one) was named. */
  | "anthropic_workspace"
  /**
   * The endpoint answered 404 without an Anthropic error body: whatever
   * serves the configured base URL has no Anthropic key to send.
   */
  | "anthropic_key_missing";

interface AnthropicErrorLike {
  status?: unknown;
  message?: unknown;
  /** `body.error.type` (SDK 1.x). */
  type?: unknown;
  /** `body.error.details.error_code` (SDK 1.x). */
  errorCode?: unknown;
  /** `body.error.message` (SDK 1.x). */
  apiMessage?: unknown;
  /** The parsed body. */
  error?: unknown;
}

interface AnthropicErrorBody {
  error?: {
    type?: unknown;
    message?: unknown;
    details?: { error_code?: unknown } | null;
  };
}

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/** The fields of an Anthropic API error, or `undefined` for anything else. */
function readAnthropicError(err: unknown):
  | {
      status: number;
      type?: string;
      errorCode?: string;
      message: string;
    }
  | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const e = err as AnthropicErrorLike;
  if (typeof e.status !== "number") return undefined;
  const body =
    typeof e.error === "object" && e.error !== null
      ? (e.error as AnthropicErrorBody).error
      : undefined;
  return {
    status: e.status,
    type: asString(e.type) ?? asString(body?.type),
    errorCode: asString(e.errorCode) ?? asString(body?.details?.error_code),
    message:
      asString(e.apiMessage) ?? asString(body?.message) ?? asString(e.message) ?? "",
  };
}

const CREDIT_PATTERN = /credit balance is too low/i;
const SPEND_LIMIT_PATTERN = /reached your specified (workspace )?api usage limits/i;
const WORKSPACE_PATTERN = /not scoped to a workspace|anthropic-workspace-id/i;
const UNKNOWN_WORKSPACE_PATTERN = /workspace\b.*\bnot found/i;

/**
 * Classify an error thrown by an Anthropic model call. `undefined` means it
 * is not an account error: a bad request, an unknown model, a rate limit or a
 * transient failure, which keep their normal handling.
 */
export function classifyAnthropicAccountError(
  err: unknown,
): AnthropicAccountReason | undefined {
  const e = readAnthropicError(err);
  if (!e) return undefined;
  const { status, type, errorCode, message } = e;

  if (CREDIT_PATTERN.test(message) || status === 402 || type === "billing_error") {
    return "anthropic_credit";
  }
  if (
    errorCode === "enforced_spend_limit_reached" ||
    (status === 400 && SPEND_LIMIT_PATTERN.test(message))
  ) {
    return "anthropic_spend_limit";
  }
  if (
    (status === 401 && type === "authentication_error") ||
    (status === 403 && type === "permission_error")
  ) {
    return "anthropic_key_invalid";
  }
  if (
    (status === 400 && WORKSPACE_PATTERN.test(message)) ||
    (status === 404 && type === "not_found_error" && UNKNOWN_WORKSPACE_PATTERN.test(message))
  ) {
    return "anthropic_workspace";
  }
  if (status === 404 && type === undefined) {
    return "anthropic_key_missing";
  }
  return undefined;
}

/**
 * Whether an error is Anthropic's monthly spend cap for the organization's
 * usage tier: a 429 that no wait will clear before the month ends.
 */
export function isAnthropicSpendCap(err: unknown): boolean {
  return readAnthropicError(err)?.errorCode === "enforced_spend_limit_reached";
}

function isModelNamed(model: unknown, name: string): boolean {
  const candidate = model as { getName?: () => string } | undefined;
  try {
    return candidate?.getName?.() === name;
  } catch {
    return false;
  }
}

/** Whether a model object is LangChain's native `ChatAnthropic`. */
export function isChatAnthropicModel(model: unknown): boolean {
  return isModelNamed(model, "ChatAnthropic");
}

/** Whether a model object is LangChain's `ChatOpenRouter`. */
export function isChatOpenRouterModel(model: unknown): boolean {
  return isModelNamed(model, "ChatOpenRouter");
}
