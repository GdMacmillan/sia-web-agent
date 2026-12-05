/**
 * The provider's completion id on usage envelopes.
 *
 * ChatOpenRouter puts the completion id (`gen-...`) on `message.id`, not in
 * `response_metadata`. These tests run a real ChatOpenRouter against a stubbed
 * `fetch` and assert both emit paths record it as `providerMetadata.generationId`,
 * and that ids that are not the provider's (core's `run-` ids, non-OpenRouter
 * messages) are never recorded.
 */

import { describe, it, expect, afterEach, jest } from "@jest/globals";
import { createAgent } from "langchain";
import { AIMessage } from "@langchain/core/messages";
import { ChatOpenRouter } from "@langchain/openrouter";
import { createUsageEventsMiddleware } from "../../../src/middleware/usage-events.js";
import { createUsageEnvelopeCallbackHandler } from "../../../src/middleware/usage-callback-handler.js";
import { extractProviderCompletionId } from "../../../src/middleware/usage-emit.js";

const baseOptions = {
  eventsUrl: "http://127.0.0.1:9999/local/agent-usage-event",
  localToken: "tok-123",
  agentId: "agent-abc",
  workspaceId: "ws-xyz",
  provider: "openrouter",
};

function completion(id?: string) {
  return {
    ...(id ? { id } : {}),
    model: "anthropic/claude-haiku-4.5",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: "done" },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
  };
}

function stubFetch(body: unknown) {
  jest.spyOn(globalThis, "fetch").mockImplementation(
    (async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as any,
  );
}

function stubStreamFetch(id: string) {
  const chunks = [
    {
      id,
      model: "anthropic/claude-haiku-4.5",
      choices: [{ index: 0, delta: { role: "assistant", content: "do" } }],
    },
    {
      id,
      model: "anthropic/claude-haiku-4.5",
      choices: [{ index: 0, delta: { content: "ne" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    },
  ];
  const sse =
    chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") +
    "data: [DONE]\n\n";
  jest.spyOn(globalThis, "fetch").mockImplementation(
    (async () =>
      new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })) as any,
  );
}

function model(extra: Record<string, unknown> = {}) {
  return new ChatOpenRouter({
    model: "anthropic/claude-haiku-4.5",
    apiKey: "test-key",
    ...extra,
  });
}

function postedBodies(httpPost: jest.Mock<any>): Record<string, any>[] {
  return httpPost.mock.calls.map((c) => c[1] as Record<string, any>);
}

async function runMiddleware(httpPost: jest.Mock<any>) {
  const agent = createAgent({
    model: model(),
    tools: [],
    middleware: [createUsageEventsMiddleware({ ...baseOptions, httpPost })],
  });
  await agent.invoke({ messages: [{ role: "user", content: "hi" }] });
}

async function runCallback(httpPost: jest.Mock<any>, m = model()) {
  const handler = createUsageEnvelopeCallbackHandler({
    ...baseOptions,
    httpPost,
  });
  handler.awaitHandlers = true;
  await m.invoke("hi", { callbacks: [handler] });
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe("provider completion id on usage envelopes", () => {
  it("the middleware records the completion id as generationId", async () => {
    stubFetch(completion("gen-abc"));
    const httpPost = jest.fn<any>().mockResolvedValue(undefined);
    await runMiddleware(httpPost);
    const [body] = postedBodies(httpPost);
    expect(body.providerMetadata.generationId).toBe("gen-abc");
  });

  it("the callback handler records the completion id as generationId", async () => {
    stubFetch(completion("gen-abc"));
    const httpPost = jest.fn<any>().mockResolvedValue(undefined);
    await runCallback(httpPost);
    const [body] = postedBodies(httpPost);
    expect(body.providerMetadata.generationId).toBe("gen-abc");
  });

  it("records the completion id on a streamed call", async () => {
    stubStreamFetch("gen-stream");
    const httpPost = jest.fn<any>().mockResolvedValue(undefined);
    const handler = createUsageEnvelopeCallbackHandler({
      ...baseOptions,
      httpPost,
    });
    handler.awaitHandlers = true;
    const stream = await model({ streamUsage: true }).stream("hi", {
      callbacks: [handler],
    });
    for await (const _chunk of stream) {
      // drain
    }
    const [body] = postedBodies(httpPost);
    expect(body).toBeDefined();
    expect(body.providerMetadata.generationId).toBe("gen-stream");
  });

  it("records no generationId when the provider sent no id (middleware)", async () => {
    stubFetch(completion());
    const httpPost = jest.fn<any>().mockResolvedValue(undefined);
    await runMiddleware(httpPost);
    const [body] = postedBodies(httpPost);
    expect(body).toBeDefined();
    expect("generationId" in (body.providerMetadata ?? {})).toBe(false);
  });

  it("records no generationId when the provider sent no id (callback)", async () => {
    stubFetch(completion());
    const httpPost = jest.fn<any>().mockResolvedValue(undefined);
    await runCallback(httpPost);
    const [body] = postedBodies(httpPost);
    expect(body).toBeDefined();
    expect("generationId" in (body.providerMetadata ?? {})).toBe(false);
  });
});

describe("extractProviderCompletionId", () => {
  const meta = (extra: Record<string, unknown> = {}) => ({
    model_provider: "openrouter",
    ...extra,
  });

  it("prefers response_metadata.id", () => {
    const m = new AIMessage({
      content: "",
      id: "gen-msg",
      response_metadata: meta({ id: "gen-meta", generation_id: "gen-g" }),
    });
    expect(extractProviderCompletionId(m)).toBe("gen-meta");
  });

  it("falls back to response_metadata.generation_id", () => {
    const m = new AIMessage({
      content: "",
      id: "gen-msg",
      response_metadata: meta({ generation_id: "gen-g" }),
    });
    expect(extractProviderCompletionId(m)).toBe("gen-g");
  });

  it("falls back to message.id for an OpenRouter message", () => {
    const m = new AIMessage({
      content: "",
      id: "gen-msg",
      response_metadata: meta(),
    });
    expect(extractProviderCompletionId(m)).toBe("gen-msg");
  });

  it("ignores a run- message id", () => {
    const m = new AIMessage({
      content: "",
      id: "run-123",
      response_metadata: meta(),
    });
    expect(extractProviderCompletionId(m)).toBeUndefined();
  });

  it("ignores message.id for a non-OpenRouter message", () => {
    const m = new AIMessage({
      content: "",
      id: "chatcmpl-1",
      response_metadata: { model_provider: "openai" },
    });
    expect(extractProviderCompletionId(m)).toBeUndefined();
  });

  it("returns undefined when there is nothing", () => {
    expect(
      extractProviderCompletionId(new AIMessage({ content: "" })),
    ).toBeUndefined();
  });
});
