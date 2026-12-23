/**
 * Usage envelopes from a native Anthropic model.
 *
 * A real `ChatAnthropic` answers through a fake client (batch and streamed)
 * with a usage block that reports cache reads and cache writes. Both emit
 * paths must send the same token meaning they send for other providers:
 * `inputTokens` is every prompt token, cached and written ones included,
 * with `cachedTokens` and `cacheWriteTokens` carved out beside it. The
 * model comes from the response (or the request when the response names
 * none), and the completion id is Anthropic's `msg_...` id.
 */

import { describe, it, expect, afterEach, jest } from "@jest/globals";
import { createAgent } from "langchain";
import { AIMessage } from "@langchain/core/messages";
import { createUsageEventsMiddleware } from "../../../src/middleware/usage-events.js";
import { createUsageEnvelopeCallbackHandler } from "../../../src/middleware/usage-callback-handler.js";
import { extractProviderCompletionId } from "../../../src/middleware/usage-emit.js";
import { logger } from "../../../src/utils/logger.js";
import { fakeAnthropic, type FakeAnthropicReply } from "../helpers/fake-anthropic.js";

const baseOptions = {
  eventsUrl: "http://127.0.0.1:9999/local/agent-usage-event",
  localToken: "tok-123",
  agentId: "agent-abc",
  workspaceId: "ws-xyz",
  provider: "anthropic",
};

const usage = {
  input_tokens: 10,
  output_tokens: 2,
  cache_read_input_tokens: 300,
  cache_creation_input_tokens: 1200,
};

function fake(streaming: boolean, reply: FakeAnthropicReply = {}) {
  return fakeAnthropic({
    model: "claude-sonnet-5-5",
    streaming,
    replies: [{ id: "msg_01abc", model: "claude-sonnet-5-5-20261101", usage, ...reply }],
  });
}

function postedBodies(httpPost: jest.Mock<any>): Record<string, any>[] {
  return httpPost.mock.calls.map((c) => c[1] as Record<string, any>);
}

async function viaMiddleware(streaming: boolean, reply?: FakeAnthropicReply) {
  const httpPost = jest.fn<any>().mockResolvedValue(undefined);
  const agent = createAgent({
    model: fake(streaming, reply).model,
    tools: [],
    middleware: [createUsageEventsMiddleware({ ...baseOptions, httpPost })],
  });
  await agent.invoke({ messages: [{ role: "user", content: "hi" }] });
  return postedBodies(httpPost);
}

async function viaCallback(streaming: boolean, reply?: FakeAnthropicReply) {
  const httpPost = jest.fn<any>().mockResolvedValue(undefined);
  const handler = createUsageEnvelopeCallbackHandler({ ...baseOptions, httpPost });
  handler.awaitHandlers = true;
  await fake(streaming, reply).model.invoke("hi", { callbacks: [handler] });
  return postedBodies(httpPost);
}

describe.each([
  ["batch", false],
  ["streamed", true],
])("a %s Anthropic call", (_label, streaming) => {
  it.each([
    ["the usage middleware", viaMiddleware],
    ["the callback handler", viaCallback],
  ])("is reported by %s in the host's token meaning", async (_path, emit) => {
    const bodies = await emit(streaming);
    expect(bodies).toHaveLength(1);
    const [body] = bodies;
    expect(body).toMatchObject({
      provider: "anthropic",
      inputTokens: 1510,
      cachedTokens: 300,
      cacheWriteTokens: 1200,
      outputTokens: 2,
    });
    expect(body.providerMetadata?.generationId).toBe("msg_01abc");
    // A streamed reply's metadata names no model, so the requested one is sent.
    expect(body.model).toBe(
      streaming ? "claude-sonnet-5-5" : "claude-sonnet-5-5-20261101",
    );
  });
});

describe.each([
  ["batch", false],
  ["streamed", true],
])("dropped thinking in a %s Anthropic call", (_label, streaming) => {
  const paths = [
    ["the usage middleware", viaMiddleware],
    ["the callback handler", viaCallback],
  ] as const;

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(paths)("is logged once, with its count, by %s", async (_path, emit) => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const dropped = (path: string) => ({
      type: "thinking_dropped",
      path,
      reason: "prefix_binding_mismatch",
    });

    await emit(streaming, {
      inputTransformations: [
        dropped("messages.1.content.0"),
        dropped("messages.3.content.0"),
        { type: "other", path: "messages.5.content.0", reason: "something_else" },
      ],
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      { model: "claude-sonnet-5-5", dropped: 2 },
      "earlier thinking was dropped: the conversation before it changed",
    );
  });

  it.each(paths)("is not logged for a normal reply by %s", async (_path, emit) => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    await emit(streaming);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("the requested model as a fallback", () => {
  it("replaces an unknown model with the one the call asked for", async () => {
    const httpPost = jest.fn<any>().mockResolvedValue(undefined);
    const handler = createUsageEnvelopeCallbackHandler({ ...baseOptions, httpPost });
    handler.awaitHandlers = true;
    const message = new AIMessage({
      content: "ok",
      usage_metadata: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
      response_metadata: { model_provider: "anthropic" },
    });

    await handler.handleChatModelStart(
      { lc: 1, type: "not_implemented", id: ["ChatAnthropic"] },
      [[]],
      "run-a",
      undefined,
      { invocation_params: { model: "claude-haiku-5-5" } },
    );
    await handler.handleLLMEnd(
      { generations: [[{ text: "ok", message } as any]] },
      "run-a",
    );

    expect(postedBodies(httpPost)[0].model).toBe("claude-haiku-5-5");
  });

  it("forgets the requested model of a call that failed", async () => {
    const httpPost = jest.fn<any>().mockResolvedValue(undefined);
    const handler = createUsageEnvelopeCallbackHandler({ ...baseOptions, httpPost });
    handler.awaitHandlers = true;
    const message = new AIMessage({
      content: "ok",
      usage_metadata: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
    });

    await handler.handleChatModelStart(
      { lc: 1, type: "not_implemented", id: ["ChatAnthropic"] },
      [[]],
      "run-b",
      undefined,
      { invocation_params: { model: "claude-haiku-5-5" } },
    );
    await handler.handleLLMError(new Error("boom"), "run-b");
    await handler.handleLLMEnd(
      { generations: [[{ text: "ok", message } as any]] },
      "run-b",
    );

    expect(postedBodies(httpPost)[0].model).toBe("unknown");
  });
});

describe("extractProviderCompletionId for Anthropic", () => {
  it("takes a msg_ id from the response metadata or the message", () => {
    expect(
      extractProviderCompletionId(
        new AIMessage({
          content: "",
          response_metadata: { model_provider: "anthropic", id: "msg_meta" },
        }),
      ),
    ).toBe("msg_meta");
    expect(
      extractProviderCompletionId(
        new AIMessage({
          content: "",
          id: "msg_streamed",
          response_metadata: { model_provider: "anthropic" },
        }),
      ),
    ).toBe("msg_streamed");
  });

  it("ignores any other id on an Anthropic message", () => {
    expect(
      extractProviderCompletionId(
        new AIMessage({
          content: "",
          id: "run-123",
          response_metadata: { model_provider: "anthropic" },
        }),
      ),
    ).toBeUndefined();
  });
});
