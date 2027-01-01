/**
 * A conversation is only replaced by a summary that was really made.
 *
 * LangChain's middleware turns a failed summary call into the summary text.
 * These tests run it for real, so a release that words the failure another
 * way, or starts handling it, fails here.
 */

import { describe, it, expect, afterEach, jest } from "@jest/globals";
import {
  createAgent,
  createMiddleware,
  summarizationMiddleware,
} from "langchain";
import {
  AIMessage,
  HumanMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { createSummarizationMiddleware } from "../../../src/middleware/summarization.js";
import { logger } from "../../../src/utils/logger.js";
import { openRouterError } from "../helpers/openrouter-errors.js";

/** A model whose `invoke` is the given function, enough for a summary call. */
const modelThat = (invoke: () => Promise<{ content: unknown }>) =>
  ({ invoke: jest.fn(invoke) }) as any;

const answers = (content: unknown) => modelThat(async () => ({ content }));
const fails = (error: Error) =>
  modelThat(async () => {
    throw error;
  });

const history = (): BaseMessage[] =>
  Array.from({ length: 6 }, (_, i) =>
    i % 2 === 0
      ? new HumanMessage({ id: `m${i}`, content: `question ${i}` })
      : new AIMessage({ id: `m${i}`, content: `answer ${i}` }),
  );

const settings = { trigger: { tokens: 5 }, keep: { messages: 2 } };

const beforeModel = (middleware: any, messages: BaseMessage[]) =>
  (middleware.beforeModel.hook ?? middleware.beforeModel)(
    { messages },
    { context: {} },
  );

const textOf = (update: any): string | undefined =>
  update?.messages?.[1]?.content;

afterEach(() => {
  jest.restoreAllMocks();
});

describe("createSummarizationMiddleware", () => {
  it("keeps LangChain's name, so it can still be replaced by name", () => {
    const model = answers("");
    expect(createSummarizationMiddleware({ model, ...settings }).name).toBe(
      summarizationMiddleware({ model, ...settings }).name,
    );
  });

  it("replaces the older messages with a summary that was made", async () => {
    const update = await beforeModel(
      createSummarizationMiddleware({ model: answers("They talked."), ...settings }),
      history(),
    );
    expect(textOf(update)).toMatch(/They talked\.$/);
    expect(update.messages.slice(2).map((m: BaseMessage) => m.id)).toEqual([
      "m4",
      "m5",
    ]);
  });

  it("accepts a summary that talks about an error", async () => {
    const summary = "The user saw: Error generating summary: timeout.";
    const update = await beforeModel(
      createSummarizationMiddleware({ model: answers(summary), ...settings }),
      history(),
    );
    expect(textOf(update)).toContain(summary);
  });

  it.each([
    ["a spend refusal", fails(openRouterError(403, "openrouter_key_limit"))],
    ["a rate limit", fails(openRouterError(429))],
    ["an outage", fails(openRouterError(503))],
    ["a reply in an unknown format", answers(42)],
    ["an empty reply", answers("  ")],
  ])("keeps every message after %s", async (_label, model) => {
    const warn = jest.spyOn(logger, "warn").mockImplementation((() => {}) as any);
    const messages = history();
    const update = await beforeModel(
      createSummarizationMiddleware({ model, ...settings }),
      messages,
    );
    expect(model.invoke).toHaveBeenCalledTimes(1);
    expect(update).toBeUndefined();
    expect(messages.map((m) => m.id)).toEqual(["m0", "m1", "m2", "m3", "m4", "m5"]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("keeps every message when the older ones do not fit in a summary call", async () => {
    jest.spyOn(logger, "warn").mockImplementation((() => {}) as any);
    const model = answers("never asked");
    const messages = history();
    messages[3] = new AIMessage({ id: "m3", content: "x".repeat(40_000) });
    const update = await beforeModel(
      createSummarizationMiddleware({ model, ...settings }),
      messages,
    );
    expect(model.invoke).not.toHaveBeenCalled();
    expect(update).toBeUndefined();
  });

  it("summarizes on a later model call once the provider is back", async () => {
    jest.spyOn(logger, "warn").mockImplementation((() => {}) as any);
    let up = false;
    const summaryModel = modelThat(async () => {
      if (!up) throw openRouterError(503);
      return { content: "They talked." };
    });
    const seen: string[][] = [];
    const agent = createAgent({
      // Never called: the last middleware answers in its place.
      model: new FakeListChatModel({ responses: ["unused"] }),
      tools: [],
      middleware: [
        createSummarizationMiddleware({ model: summaryModel, ...settings }),
        createMiddleware({
          name: "answer",
          wrapModelCall: async (request) => {
            seen.push(request.messages.map((m) => m.text));
            return new AIMessage("ok");
          },
        }),
      ],
    });

    const first = await agent.invoke({ messages: history() });
    expect(seen[0]).toHaveLength(6);
    expect(first.messages).toHaveLength(7);

    up = true;
    const second = await agent.invoke({
      messages: [...first.messages, new HumanMessage("next question")],
    });
    expect(seen[1][0]).toMatch(/They talked\.$/);
    expect(second.messages).toHaveLength(4);
  });
});
