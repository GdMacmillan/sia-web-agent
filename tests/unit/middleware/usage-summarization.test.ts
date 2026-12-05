/**
 * Usage reporting for the summarization model call.
 *
 * `summarizationMiddleware` calls `model.invoke` from `beforeModel`, which the
 * usage-events middleware (`wrapModelCall`) never sees. `withUsageReporting`
 * binds the usage callback handler to a model, so that call is reported by the
 * handler while the agent's own model calls stay reported by the middleware
 * only. These tests run a real ChatOpenRouter against a stubbed `fetch` and
 * count envelopes.
 */

import { describe, it, expect, afterEach, jest } from "@jest/globals";
import { createAgent, summarizationMiddleware } from "langchain";
import { awaitAllCallbacks } from "@langchain/core/callbacks/promises";
import { ChatOpenRouter } from "@langchain/openrouter";
import { createUsageEventsMiddleware } from "../../../src/middleware/usage-events.js";
import { withUsageReporting } from "../../../src/middleware/usage-callback-handler.js";

const baseOptions = {
  eventsUrl: "http://127.0.0.1:9999/local/agent-usage-event",
  localToken: "tok-123",
  agentId: "agent-abc",
  workspaceId: "ws-xyz",
  provider: "openrouter",
};

let calls = 0;

function stubFetch() {
  calls = 0;
  jest.spyOn(globalThis, "fetch").mockImplementation((async () => {
    calls += 1;
    return new Response(
      JSON.stringify({
        id: `gen-${calls}`,
        model: "anthropic/claude-haiku-4.5",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: "summary or answer" },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as any);
}

function model() {
  return new ChatOpenRouter({
    model: "anthropic/claude-haiku-4.5",
    apiKey: "test-key",
  });
}

const history = [
  { role: "user", content: "first question with some length to it" },
  { role: "assistant", content: "first answer with some length to it" },
  { role: "user", content: "second question with some length to it" },
  { role: "assistant", content: "second answer with some length to it" },
  { role: "user", content: "third question" },
];

async function run(
  summarizationModel: any,
  agentModel: any,
  httpPost: jest.Mock<any>,
  threadId?: string,
) {
  const agent = createAgent({
    model: agentModel,
    tools: [],
    middleware: [
      summarizationMiddleware({
        model: summarizationModel,
        trigger: { tokens: 5 },
        keep: { messages: 1 },
      }),
      createUsageEventsMiddleware({ ...baseOptions, httpPost }),
    ],
  });
  await agent.invoke(
    { messages: history },
    threadId ? { configurable: { thread_id: threadId } } : undefined,
  );
  // Handlers run in the background by default.
  await awaitAllCallbacks();
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe("withUsageReporting", () => {
  it("leaves a summarization call unreported when the model is not bound", async () => {
    stubFetch();
    const httpPost = jest.fn<any>().mockResolvedValue(undefined);
    const m = model();
    await run(m, m, httpPost);

    // One summarization call and one agent call hit the provider...
    expect(calls).toBe(2);
    // ...but only the agent call is reported.
    expect(httpPost).toHaveBeenCalledTimes(1);
  });

  it("reports the summarization call exactly once, beside the agent call", async () => {
    stubFetch();
    const httpPost = jest.fn<any>().mockResolvedValue(undefined);
    const m = model();
    // The same instance serves the agent and, bound, the summarization.
    await run(withUsageReporting(m, { ...baseOptions, httpPost }), m, httpPost);

    expect(calls).toBe(2);
    expect(httpPost).toHaveBeenCalledTimes(2);
    const ids = httpPost.mock.calls.map(
      (c) => (c[1] as any).providerMetadata.generationId,
    );
    // gen-1 is the summarization call (beforeModel), gen-2 the agent call.
    expect(ids.sort()).toEqual(["gen-1", "gen-2"]);
  });

  it("does not report the agent's own calls twice", async () => {
    stubFetch();
    const httpPost = jest.fn<any>().mockResolvedValue(undefined);
    const m = model();
    // Binding returns a new object; the original keeps reporting nothing itself.
    withUsageReporting(m, { ...baseOptions, httpPost });
    const agent = createAgent({
      model: m,
      tools: [],
      middleware: [createUsageEventsMiddleware({ ...baseOptions, httpPost })],
    });
    await agent.invoke({ messages: [{ role: "user", content: "hi" }] });
    await awaitAllCallbacks();

    expect(httpPost).toHaveBeenCalledTimes(1);
  });

  it("attributes the summarization envelope to the run's thread", async () => {
    stubFetch();
    const httpPost = jest.fn<any>().mockResolvedValue(undefined);
    const m = model();
    await run(withUsageReporting(m, { ...baseOptions, httpPost }), m, httpPost, "t-42");

    const bodies = httpPost.mock.calls.map((c) => c[1] as any);
    const summary = bodies.find((b) => b.providerMetadata.generationId === "gen-1");
    expect(summary.threadId).toBe("t-42");
  });

  it("sends no thread id when the run has none", async () => {
    stubFetch();
    const httpPost = jest.fn<any>().mockResolvedValue(undefined);
    const m = model();
    await run(withUsageReporting(m, { ...baseOptions, httpPost }), m, httpPost);

    const bodies = httpPost.mock.calls.map((c) => c[1] as any);
    const summary = bodies.find((b) => b.providerMetadata.generationId === "gen-1");
    expect(summary.threadId).toBeUndefined();
  });

  it("lets an explicit thread id win over the run's", async () => {
    stubFetch();
    const httpPost = jest.fn<any>().mockResolvedValue(undefined);
    const m = model();
    await run(
      withUsageReporting(m, { ...baseOptions, httpPost, threadId: "explicit" }),
      m,
      httpPost,
      "t-42",
    );

    const bodies = httpPost.mock.calls.map((c) => c[1] as any);
    const summary = bodies.find((b) => b.providerMetadata.generationId === "gen-1");
    expect(summary.threadId).toBe("explicit");
  });

  it("returns a model without withConfig unchanged", () => {
    const plain = { invoke: jest.fn() } as any;
    expect(withUsageReporting(plain)).toBe(plain);
  });
});
