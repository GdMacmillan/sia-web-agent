/** Errors shaped as `ChatOpenRouter` raises them for a refused call. */

export function openRouterError(
  status: number,
  limitSource?: string,
  message = "Key limit exceeded",
): Error {
  return Object.assign(new Error(message), {
    name: status === 403 ? "OpenRouterAuthError" : "OpenRouterError",
    statusCode: status,
    code: status,
    metadata: limitSource
      ? {
          limit_source: limitSource,
          scope: "key_limit",
          resets_at: "2027-01-01T00:00:00.000Z",
          manage_url: "https://example.invalid/keys",
        }
      : {},
    headers: {},
  });
}
