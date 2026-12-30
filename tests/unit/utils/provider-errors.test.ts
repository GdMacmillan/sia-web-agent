/**
 * Which Anthropic API errors mean the key cannot spend.
 */

import { describe, it, expect } from "@jest/globals";
import { APIError } from "@anthropic-ai/sdk";
import {
  classifyAnthropicAccountError,
  isAnthropicSpendCap,
  isChatAnthropicModel,
  isChatOpenRouterModel,
  classifyOpenRouterSpendError,
  isSpendReason,
} from "../../../src/utils/provider-errors.js";
import { openRouterError } from "../helpers/openrouter-errors.js";
import { ChatOpenRouter } from "@langchain/openrouter";
import { fakeAnthropic } from "../helpers/fake-anthropic.js";
import { anthropicError, textError } from "../helpers/anthropic-errors.js";

describe("classifyAnthropicAccountError", () => {
  it("reads a low credit balance as out of credit", () => {
    const err = anthropicError(
      400,
      "invalid_request_error",
      "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
    );
    expect(classifyAnthropicAccountError(err)).toBe("anthropic_credit");
  });

  it("reads a billing error as out of credit", () => {
    expect(
      classifyAnthropicAccountError(
        anthropicError(402, "billing_error", "Payment required."),
      ),
    ).toBe("anthropic_credit");
  });

  it("reads the enforced spend limit as a spend limit", () => {
    const err = anthropicError(
      429,
      "rate_limit_error",
      "This request would exceed your organization's monthly spend limit.",
      "enforced_spend_limit_reached",
    );
    expect(classifyAnthropicAccountError(err)).toBe("anthropic_spend_limit");
  });

  it("reads a reached usage limit as a spend limit", () => {
    const err = anthropicError(
      400,
      "invalid_request_error",
      "You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.",
    );
    expect(classifyAnthropicAccountError(err)).toBe("anthropic_spend_limit");
  });

  it("reads an authentication error as an invalid key", () => {
    expect(
      classifyAnthropicAccountError(
        anthropicError(401, "authentication_error", "invalid x-api-key"),
      ),
    ).toBe("anthropic_key_invalid");
  });

  it("reads a permission error as an invalid key", () => {
    expect(
      classifyAnthropicAccountError(
        anthropicError(
          403,
          "permission_error",
          "Your API key does not have permission to use the specified resource.",
        ),
      ),
    ).toBe("anthropic_key_invalid");
  });

  it("leaves a 401 without an authentication error alone", () => {
    expect(classifyAnthropicAccountError(textError(401, "Unauthorized"))).toBe(
      undefined,
    );
  });

  it("reads a key with no workspace named as a workspace error", () => {
    const err = anthropicError(
      400,
      "invalid_request_error",
      "This API key is not scoped to a workspace. Set the anthropic-workspace-id header.",
    );
    expect(classifyAnthropicAccountError(err)).toBe("anthropic_workspace");
  });

  it("reads an unknown workspace as a workspace error", () => {
    const err = anthropicError(
      404,
      "not_found_error",
      "Workspace wrkspc_01abc not found.",
    );
    expect(classifyAnthropicAccountError(err)).toBe("anthropic_workspace");
  });

  it("reads a 404 with no Anthropic body as no key", () => {
    expect(
      classifyAnthropicAccountError(textError(404, "404 page not found")),
    ).toBe("anthropic_key_missing");
    expect(
      classifyAnthropicAccountError(
        APIError.generate(404, undefined, undefined, new Headers()),
      ),
    ).toBe("anthropic_key_missing");
  });

  it("leaves an unknown model alone", () => {
    const err = anthropicError(404, "not_found_error", "model: claude-nope");
    expect(classifyAnthropicAccountError(err)).toBe(undefined);
  });

  it("leaves a rate limit, an overload and a bad request alone", () => {
    expect(
      classifyAnthropicAccountError(
        anthropicError(429, "rate_limit_error", "Number of request tokens has exceeded your per-minute rate limit"),
      ),
    ).toBe(undefined);
    expect(
      classifyAnthropicAccountError(
        anthropicError(529, "overloaded_error", "Overloaded"),
      ),
    ).toBe(undefined);
    expect(
      classifyAnthropicAccountError(
        anthropicError(400, "invalid_request_error", "messages: field required"),
      ),
    ).toBe(undefined);
  });

  it("leaves anything that is not an API error alone", () => {
    expect(classifyAnthropicAccountError(new Error("boom"))).toBe(undefined);
    expect(classifyAnthropicAccountError(undefined)).toBe(undefined);
    expect(classifyAnthropicAccountError("404")).toBe(undefined);
    expect(
      classifyAnthropicAccountError(
        APIError.generate(undefined, new Error("socket hang up"), undefined, undefined),
      ),
    ).toBe(undefined);
  });
});

describe("isAnthropicSpendCap", () => {
  it("is true only for the enforced spend limit", () => {
    expect(
      isAnthropicSpendCap(
        anthropicError(429, "rate_limit_error", "limit", "enforced_spend_limit_reached"),
      ),
    ).toBe(true);
    expect(
      isAnthropicSpendCap(anthropicError(429, "rate_limit_error", "slow down")),
    ).toBe(false);
    expect(isAnthropicSpendCap(new Error("x"))).toBe(false);
  });
});

describe("isChatAnthropicModel", () => {
  it("knows a native Anthropic model from anything else", () => {
    expect(isChatAnthropicModel(fakeAnthropic().model)).toBe(true);
    expect(isChatAnthropicModel({ getName: () => "ChatOpenRouter" })).toBe(false);
    expect(isChatAnthropicModel(undefined)).toBe(false);
    expect(
      isChatAnthropicModel({
        getName: () => {
          throw new Error("no name");
        },
      }),
    ).toBe(false);
  });
});

describe("isChatOpenRouterModel", () => {
  it("knows an OpenRouter model from anything else", () => {
    expect(
      isChatOpenRouterModel(
        new ChatOpenRouter({ model: "anthropic/claude-sonnet-5.5", apiKey: "k" }),
      ),
    ).toBe(true);
    expect(isChatOpenRouterModel(fakeAnthropic().model)).toBe(false);
    expect(isChatOpenRouterModel(undefined)).toBe(false);
  });
});

describe("classifyOpenRouterSpendError", () => {
  it.each([
    [403, "openrouter_key_limit", "key_limit"],
    [402, "openrouter_key_limit", "key_limit"],
    [402, "openrouter_credits", "credits"],
    [403, "openrouter_guardrail_budget", "budget_limit"],
    [403, "openrouter_workspace_budget", "budget_limit"],
  ])("reads HTTP %i %s as %s", (status, source, reason) => {
    expect(classifyOpenRouterSpendError(openRouterError(status, source))).toBe(
      reason,
    );
  });

  it.each([
    [429, "openrouter_key_limit"],
    [402, "openrouter_in_flight_budget"],
    [500, "openrouter_credits"],
    [402, "something_new"],
    [403, undefined],
    [402, undefined],
  ])("reads HTTP %i %s as no spend refusal", (status, source) => {
    expect(
      classifyOpenRouterSpendError(openRouterError(status, source)),
    ).toBeUndefined();
  });

  it("finds the metadata where another client would put it", () => {
    const metadata = { limit_source: "openrouter_credits" };
    for (const error of [
      { status: 402, error: { metadata } },
      { status: 402, body: { error: { metadata } } },
      { status: 402, body: JSON.stringify({ error: { metadata } }) },
    ]) {
      expect(classifyOpenRouterSpendError(error)).toBe("credits");
    }
  });

  it("reads nothing from a message alone, or from a non-error", () => {
    expect(
      classifyOpenRouterSpendError(
        Object.assign(new Error("spend limit reached"), { statusCode: 403 }),
      ),
    ).toBeUndefined();
    expect(classifyOpenRouterSpendError({ status: 402, body: "{" })).toBeUndefined();
    expect(classifyOpenRouterSpendError(undefined)).toBeUndefined();
  });
});

describe("isSpendReason", () => {
  it.each([
    "key_limit",
    "credits",
    "budget_limit",
    "anthropic_credit",
    "anthropic_spend_limit",
  ])("counts %s", (reason) => {
    expect(isSpendReason(reason)).toBe(true);
  });

  it.each([
    "anthropic_key_invalid",
    "anthropic_workspace",
    "anthropic_key_missing",
  ])("does not count %s", (reason) => {
    expect(isSpendReason(reason)).toBe(false);
  });
});

describe("the errors ChatOpenRouter raises", () => {
  it.each([
    [403, "openrouter_key_limit", "key_limit", false],
    [403, "openrouter_key_limit", "key_limit", true],
    [402, "openrouter_credits", "credits", false],
    [402, "openrouter_credits", "credits", true],
    [429, "openrouter_key_limit", undefined, false],
  ])(
    "classify from an HTTP %i %s response (%s, streaming %s)",
    async (status, source, reason, streaming) => {
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            error: {
              message: "refused",
              code: status,
              metadata: { limit_source: source },
            },
          }),
          { status },
        )) as typeof fetch;
      try {
        const model = new ChatOpenRouter({
          model: "example/model",
          apiKey: "test-key",
          maxRetries: 0,
          streaming,
        });
        const error = await model.invoke("hi").then(
          () => undefined,
          (err: unknown) => err,
        );
        expect(error).toBeDefined();
        expect(classifyOpenRouterSpendError(error)).toBe(reason);
      } finally {
        globalThis.fetch = realFetch;
      }
    },
  );
});
