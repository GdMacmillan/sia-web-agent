/**
 * Anthropic API errors built the way the SDK builds them from a response:
 * `APIError.generate(status, parsedJsonBody, textBodyIfNotJson, headers)`.
 */

import { APIError } from "@anthropic-ai/sdk";

/** An error as the SDK raises it for a JSON error body. */
export function anthropicError(
  status: number,
  type: string,
  message: string,
  errorCode?: string,
): APIError {
  return APIError.generate(
    status,
    {
      type: "error",
      error: {
        type,
        message,
        ...(errorCode ? { details: { error_code: errorCode } } : {}),
      },
    },
    undefined,
    new Headers(),
  );
}

/** An error as the SDK raises it for a body that is not JSON. */
export function textError(status: number, text: string): APIError {
  return APIError.generate(status, undefined, text, new Headers());
}
