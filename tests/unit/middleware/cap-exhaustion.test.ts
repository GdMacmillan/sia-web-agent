/**
 * Cap-exhaustion: an error that means the key cannot spend is reported as a
 * `cap_exhausted` event on the run's writer, and the error is rethrown.
 */

import { describe, it, expect, jest } from "@jest/globals";
import { createCapExhaustionMiddleware } from "../../../src/middleware/cap-exhaustion.js";
import { fakeAnthropic } from "../helpers/fake-anthropic.js";
import { anthropicError, textError } from "../helpers/anthropic-errors.js";
import { openRouterError } from "../helpers/openrouter-errors.js";

const quiet = { warn: () => {} };

async function run(model: unknown, error: unknown) {
  const writer = jest.fn();
  const middleware = createCapExhaustionMiddleware({ logger: quiet });
  const handler = jest.fn(async () => {
    throw error;
  });
  const outcome = await middleware.wrapModelCall!(
    { model, runtime: { writer } } as any,
    handler as any,
  ).then(
    () => undefined,
    (err: unknown) => err,
  );
  return { writer, outcome };
}

describe("capExhaustionMiddleware", () => {
  describe("a native Anthropic model", () => {
    const { model } = fakeAnthropic({ model: "claude-sonnet-5-5" });

    it.each([
      [
        "out of credit",
        anthropicError(
          400,
          "invalid_request_error",
          "Your credit balance is too low to access the Anthropic API.",
        ),
        "anthropic_credit",
      ],
      [
        "a spend limit",
        anthropicError(
          429,
          "rate_limit_error",
          "Monthly spend limit reached.",
          "enforced_spend_limit_reached",
        ),
        "anthropic_spend_limit",
      ],
      [
        "an invalid key",
        anthropicError(401, "authentication_error", "invalid x-api-key"),
        "anthropic_key_invalid",
      ],
      [
        "a missing workspace",
        anthropicError(
          400,
          "invalid_request_error",
          "This API key is not scoped to a workspace.",
        ),
        "anthropic_workspace",
      ],
      ["no key", textError(404, "404 page not found"), "anthropic_key_missing"],
    ])("reports %s and rethrows", async (_label, error, reason) => {
      const { writer, outcome } = await run(model, error);
      expect(outcome).toBe(error);
      expect(writer).toHaveBeenCalledTimes(1);
      expect(writer.mock.calls[0][0]).toMatchObject({
        type: "cap_exhausted",
        data: { reason, model: "claude-sonnet-5-5" },
      });
    });

    it.each([
      ["an unknown model", anthropicError(404, "not_found_error", "model: x")],
      [
        "a rate limit",
        anthropicError(429, "rate_limit_error", "Too many requests"),
      ],
      ["an overload", anthropicError(529, "overloaded_error", "Overloaded")],
    ])("reports nothing for %s and rethrows", async (_label, error) => {
      const { writer, outcome } = await run(model, error);
      expect(outcome).toBe(error);
      expect(writer).not.toHaveBeenCalled();
    });
  });

  describe("an OpenRouter model", () => {
    const model = { getName: () => "ChatOpenRouter", model: "anthropic/claude-sonnet-4-6" };

    it("reports a spent key and rethrows", async () => {
      const error = openRouterError(403, "openrouter_key_limit");
      const { writer, outcome } = await run(model, error);
      expect(outcome).toBe(error);
      expect(writer.mock.calls[0][0]).toMatchObject({
        type: "cap_exhausted",
        data: { reason: "key_limit", model: "anthropic/claude-sonnet-4-6" },
      });
      expect((writer.mock.calls[0][0] as any).data).not.toHaveProperty(
        "finalReply",
      );
    });

    it.each([
      ["a rate limit", openRouterError(429, "openrouter_key_limit")],
      [
        "an in-flight budget",
        openRouterError(402, "openrouter_in_flight_budget"),
      ],
      ["a 403 that names no limit", openRouterError(403)],
    ])("reports nothing for %s", async (_label, error) => {
      const { writer, outcome } = await run(model, error);
      expect(outcome).toBe(error);
      expect(writer).not.toHaveBeenCalled();
    });

    it("does not read Anthropic's reasons into an OpenRouter error", async () => {
      const { writer } = await run(model, textError(404, "404 page not found"));
      expect(writer).not.toHaveBeenCalled();
    });
  });

  it("returns the model's answer untouched", async () => {
    const middleware = createCapExhaustionMiddleware({ logger: quiet });
    const answer = { content: "ok" };
    await expect(
      middleware.wrapModelCall!({} as any, (async () => answer) as any),
    ).resolves.toBe(answer);
  });
});
