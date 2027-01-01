/**
 * Shortening a long conversation: when it happens, what the summary call is
 * sent, what stays, and what a failed summary leaves behind.
 *
 * Every test runs the middleware inside a real agent, so the state it leaves
 * is the state the graph's own reducer makes of it. The middleware named
 * `answer` stands in for the model and records each request it is given.
 */

import { describe, it, expect, afterEach, jest } from "@jest/globals";
import { createAgent, createMiddleware } from "langchain";
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import { ContextOverflowError } from "@langchain/core/errors";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { createAutoContinueMiddleware } from "../../../src/middleware/auto-continue.js";
import {
  createSummarizationMiddleware,
  PERSON_MESSAGES_MAX_CHARS,
  SUMMARY_PREFIX,
} from "../../../src/middleware/summarization.js";
import { createUsageEventsMiddleware } from "../../../src/middleware/usage-events.js";
import { wrapHostContext } from "../../../src/utils/host-context.js";
import { logger } from "../../../src/utils/logger.js";
import { anthropicError } from "../helpers/anthropic-errors.js";
import { fakeAnthropic } from "../helpers/fake-anthropic.js";
import {
  briefing,
  person,
  steps,
  withReportedLength,
} from "../helpers/long-conversation.js";
import { openRouterError } from "../helpers/openrouter-errors.js";

const settings = { triggerTokens: 50_000, keepMessages: 20 };
const SUMMARY = "Sixty files read.";

type Answer = AIMessage | Error;

const toolCall = () =>
  new AIMessage({
    content: "Let me look.",
    tool_calls: [{ id: "call_x", name: "read_file", args: {} }],
  });

/** An agent whose model gives `answers` in order; the last one repeats. */
function agentWith(answers: Answer[], before: any[] = []) {
  const requests: any[] = [];
  const agent = createAgent({
    // Never called: the last middleware answers in its place.
    model: new FakeListChatModel({ responses: ["unused"] }),
    tools: [],
    middleware: [
      ...before,
      createSummarizationMiddleware(settings),
      createMiddleware({
        name: "answer",
        wrapModelCall: async (request) => {
          const answer = answers[Math.min(requests.length, answers.length - 1)];
          requests.push(request);
          if (answer instanceof Error) throw answer;
          return new AIMessage({
            content: answer.content,
            tool_calls: answer.tool_calls,
          });
        },
      }),
    ],
  });
  return { agent, requests };
}

const says = (content: string) => new AIMessage(content);
const ids = (messages: BaseMessage[]) => messages.map((m) => m.id);
const summariesIn = (messages: BaseMessage[]) =>
  messages.filter((m) => m.additional_kwargs?.lc_source === "summarization");

/** A task and sixty steps: over the trigger, as the newest reply reports it. */
const longThread = () =>
  withReportedLength([person("task", "Read sixty files."), ...steps(1, 60)], 60_000);

const quietWarnings = () =>
  jest.spyOn(logger, "warn").mockImplementation((() => {}) as any);

afterEach(() => {
  jest.restoreAllMocks();
});

describe("when a conversation is shortened", () => {
  const callsFor = async (messages: BaseMessage[]) => {
    const { agent, requests } = agentWith([says(SUMMARY), says("ok")]);
    await agent.invoke({ messages });
    return requests.length;
  };
  const thread = () => [person("task", "Read sixty files."), ...steps(1, 60)];

  it("goes by the length the provider reported, not by an estimate", async () => {
    // By the estimate this thread is over the trigger.
    expect(await callsFor(withReportedLength(thread(), 30_000))).toBe(1);
    expect(await callsFor(withReportedLength(thread(), 50_000))).toBe(2);
  });

  it("adds what came after the reply that reported it", async () => {
    // 49,000 and the 100 tokens of the reply, then a result of about 1,000.
    expect(await callsFor(withReportedLength(thread(), 49_000))).toBe(2);
    expect(await callsFor(withReportedLength(thread(), 48_000))).toBe(1);
  });

  it("estimates a conversation nobody reported a length for", async () => {
    expect(await callsFor(thread())).toBe(2);
    expect(await callsFor(steps(1, 30))).toBe(1);
  });

  it("does nothing when too little would go", async () => {
    // Over the trigger, but the older messages hold about 5,000 tokens.
    expect(await callsFor(withReportedLength(steps(1, 15), 60_000))).toBe(1);
  });

  it("does nothing when what is long is what the person wrote", async () => {
    const pasted = person("task", "y".repeat(400_000));
    expect(
      await callsFor(withReportedLength([pasted, ...steps(1, 12)], 120_000)),
    ).toBe(1);
  });
});

describe("the summary call", () => {
  it("is the same request with one message added", async () => {
    const { agent, requests } = agentWith([says(SUMMARY), says("ok")]);
    await agent.invoke({ messages: longThread() });

    const [summary, next] = requests;
    expect(ids(summary.messages.slice(0, -1))).toEqual(ids(longThread()));
    expect(summary.messages.at(-1).type).toBe("human");
    expect(summary.tools).toEqual(next.tools);
    expect(summary.systemPrompt).toBe(next.systemPrompt);
    expect(summary.toolChoice).toBe(next.toolChoice);
  });

  it("keeps a message another middleware added to the request, in both calls", async () => {
    const note = new HumanMessage("skills list");
    const { agent, requests } = agentWith(
      [says(SUMMARY), says("ok")],
      [
        createMiddleware({
          name: "skills",
          wrapModelCall: (request, handler) =>
            handler({ ...request, messages: [note, ...request.messages] }),
        }),
      ],
    );
    await agent.invoke({ messages: longThread() });
    expect(requests.map((r) => r.messages[0].text)).toEqual([
      "skills list",
      "skills list",
    ]);
  });

  it("is not streamed to the reader of the run, and is reported like any call", async () => {
    const { model, requests } = fakeAnthropic({
      streaming: true,
      replies: [{ text: SUMMARY }, { text: "the answer" }],
    });
    const httpPost = jest.fn<any>().mockResolvedValue(undefined);
    const usageEvents = createUsageEventsMiddleware({
      eventsUrl: "http://127.0.0.1:9999/usage",
      localToken: "t",
      agentId: "a",
      workspaceId: "w",
      provider: "anthropic",
      httpPost,
    });
    const agent = createAgent({
      model,
      tools: [],
      middleware: [
        usageEvents,
        createSummarizationMiddleware({ ...settings, usageEvents }),
      ],
    });

    const streamed: string[] = [];
    for await (const [chunk] of await agent.stream(
      { messages: longThread() },
      { streamMode: "messages", configurable: { thread_id: "t-42" } },
    )) {
      if (AIMessage.isInstance(chunk) || chunk.type === "ai") streamed.push(chunk.text);
    }

    expect(requests).toHaveLength(2);
    expect(streamed.join("")).toBe("the answer");
    const reported = httpPost.mock.calls.map((call) => call[1] as any);
    expect(reported.map((body) => body.providerMetadata.generationId)).toEqual([
      "msg_test1",
      "msg_test2",
    ]);
    expect(reported.map((body) => body.threadId)).toEqual(["t-42", "t-42"]);
  });
});

describe("what a shortened conversation holds", () => {
  const shorten = async (messages: BaseMessage[]) => {
    const { agent, requests } = agentWith([says(SUMMARY), says("ok")]);
    const { messages: stored } = await agent.invoke({ messages });
    return { stored, next: requests[1].messages as BaseMessage[] };
  };

  it("is the person's message, the summary, the newest messages and the reply", async () => {
    const { stored, next } = await shorten(longThread());

    // The last 20 messages are steps 51 to 60.
    const newest = ids(steps(51, 60));
    expect(ids(stored).slice(0, -1)).toEqual(["task", "tool-50", ...newest]);
    expect(stored[0].text).toBe("Read sixty files.");
    expect(stored[1].type).toBe("human");
    expect(stored[1].text).toBe(`${SUMMARY_PREFIX}\n\n${SUMMARY}`);
    expect(stored[1].additional_kwargs).toEqual({ lc_source: "summarization" });
    expect(stored.at(-1)!.text).toBe("ok");
    // The model was sent what was stored.
    expect(next.map((m) => m.text)).toEqual(
      stored.slice(0, -1).map((m) => m.text),
    );
  });

  it("keeps a tool result together with the call that asked for it", async () => {
    const parallel = [
      new AIMessage({
        id: "ai-many",
        content: "",
        tool_calls: ["a", "b", "c"].map((id) => ({ id, name: "read_file", args: {} })),
      }),
      ...["a", "b", "c"].map(
        (id) => new ToolMessage({ id: `tool-${id}`, tool_call_id: id, content: id }),
      ),
    ];
    // The twentieth message from the end is the result "c".
    const { stored } = await shorten(
      withReportedLength(
        [...steps(1, 50), ...parallel, ...steps(51, 59), person("last", "go on")],
        60_000,
      ),
    );
    expect(ids(stored).slice(0, 6)).toEqual([
      "tool-50",
      "ai-many",
      "tool-a",
      "tool-b",
      "tool-c",
      "ai-51",
    ]);
  });

  it("keeps every message from a person where it was, among the older ones", async () => {
    const { stored } = await shorten(
      withReportedLength(
        [
          person("p1", "first"),
          ...steps(1, 20),
          person("p2", "second"),
          ...steps(21, 40),
          person("p3", "third"),
          ...steps(41, 50),
        ],
        60_000,
      ),
    );
    expect(ids(stored).slice(0, 5)).toEqual(["p1", "p2", "tool-40", "p3", "ai-41"]);
    expect(summariesIn(stored)).toHaveLength(1);
  });

  it("drops a briefing and context from the host, which are not a person's words", async () => {
    const { stored } = await shorten(
      withReportedLength(
        [
          briefing("briefing", "Reference material."),
          person("context", wrapHostContext({ source: "host", kind: "date" }, "x")),
          ...longThread(),
        ],
        60_000,
      ),
    );
    expect(ids(stored)).not.toContain("briefing");
    expect(ids(stored)).not.toContain("context");
    expect(ids(stored)[0]).toBe("task");
  });

  it("never takes the id of a system message, which its writer may send again", async () => {
    const { stored } = await shorten(
      withReportedLength(
        [
          person("task", "Read sixty files."),
          ...steps(1, 50),
          briefing("host-briefing", "Who is here."),
          ...steps(51, 60),
        ],
        60_000,
      ),
    );
    expect(summariesIn(stored)[0].id).toBe("tool-50");
    expect(ids(stored)).not.toContain("host-briefing");
  });

  it("keeps the newest of the person's messages up to a limit, and the last one always", async () => {
    const half = PERSON_MESSAGES_MAX_CHARS / 2;
    const { stored } = await shorten(
      withReportedLength(
        [
          person("old", "a"),
          person("big", "b".repeat(half + 1)),
          person("recent", "c".repeat(half)),
          ...steps(1, 60),
        ],
        60_000,
      ),
    );
    expect(ids(stored).slice(0, 2)).toEqual(["recent", "tool-50"]);

    const { stored: huge } = await shorten(
      withReportedLength(
        [person("huge", "d".repeat(PERSON_MESSAGES_MAX_CHARS * 2)), ...steps(1, 60)],
        60_000,
      ),
    );
    expect(ids(huge)[0]).toBe("huge");
    expect(huge[0].text).toHaveLength(PERSON_MESSAGES_MAX_CHARS * 2);
  });

  it("can be shortened again: the person's message stays and the old summary goes", async () => {
    const first = await shorten(longThread());
    const { agent, requests } = agentWith([says("A hundred read."), says("ok")]);
    const { messages: stored } = await agent.invoke({
      messages: withReportedLength([...first.stored, ...steps(61, 120)], 60_000),
    });

    // The second summary was written with the first one in view.
    expect(requests[0].messages.map((m: BaseMessage) => m.text).join()).toContain(SUMMARY);
    expect(summariesIn(stored).map((m) => m.text)).toEqual([
      `${SUMMARY_PREFIX}\n\nA hundred read.`,
    ]);
    expect(ids(stored)[0]).toBe("task");
  });

  it("is not shortened again by the length reported before it was", async () => {
    const first = await shorten(longThread());
    const { agent, requests } = agentWith([says("ok")]);
    await agent.invoke({
      messages: withReportedLength(
        [...first.stored, person("next", "and now?")],
        15_000,
      ),
    });
    expect(requests).toHaveLength(1);
  });
});

describe("when the first try gives no summary", () => {
  it.each<[string, Answer]>([
    ["a tool call", toolCall()],
    ["an empty reply", says("  ")],
    ["a request refused as too long", anthropicError(413, "request_too_large", "too large")],
    ["a request refused as invalid", openRouterError(400)],
    ["a context overflow", ContextOverflowError.fromError(anthropicError(400, "invalid_request_error", "prompt is too long"))],
  ])("tries once more after %s, with the older messages and no tools", async (_label, first) => {
    const { agent, requests } = agentWith([first, says(SUMMARY), says("ok")]);
    const { messages: stored } = await agent.invoke({ messages: longThread() });

    expect(requests).toHaveLength(3);
    expect(requests[1].toolChoice).toBe("none");
    expect(ids(requests[1].messages.slice(0, -1))).toEqual(
      ids(longThread().slice(0, -20)),
    );
    expect(requests[2].toolChoice).toBeUndefined();
    expect(summariesIn(stored)[0].text).toContain(SUMMARY);
  });

  it.each<[string, Answer[], number]>([
    ["a spend refusal", [openRouterError(403, "openrouter_key_limit")], 1],
    ["a rate limit", [openRouterError(429)], 1],
    ["an outage", [openRouterError(503)], 1],
    ["two tool calls", [toolCall(), toolCall()], 2],
    ["two refusals", [openRouterError(400), openRouterError(400)], 2],
  ])("keeps every message after %s", async (_label, failures, tries) => {
    const warn = quietWarnings();
    const { agent, requests } = agentWith([...failures, says("ok")]);
    const { messages: stored } = await agent.invoke({ messages: longThread() });

    expect(requests).toHaveLength(tries + 1);
    expect(ids(requests.at(-1).messages)).toEqual(ids(longThread()));
    expect(ids(stored).slice(0, -1)).toEqual(ids(longThread()));
    expect(stored.at(-1)!.text).toBe("ok");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("ends the run when it was stopped during the summary", async () => {
    const controller = new AbortController();
    const stopped = Object.assign(new Error("Aborted"), { name: "AbortError" });
    const { agent, requests } = agentWith([stopped, says("never")], [
      createMiddleware({
        name: "stop",
        wrapModelCall: (request, handler) => {
          controller.abort();
          return handler(request);
        },
      }),
    ]);
    await expect(
      agent.invoke({ messages: longThread() }, { signal: controller.signal }),
    ).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });
});

describe("when the call after the summary fails", () => {
  it("does not write the summary again on a retry", async () => {
    quietWarnings();
    const { agent, requests } = agentWith(
      [says(SUMMARY), openRouterError(429), openRouterError(429), says("ok")],
      [createAutoContinueMiddleware({ delayFn: async () => {} })],
    );
    const { messages: stored } = await agent.invoke({ messages: longThread() });

    // One summary, two failures of the real call, and the one that worked.
    expect(requests).toHaveLength(4);
    for (const request of requests.slice(1)) {
      expect(summariesIn(request.messages)).toHaveLength(1);
      expect(request.messages).toHaveLength(22);
    }
    expect(ids(stored)[0]).toBe("task");
    expect(stored).toHaveLength(23);
  });
});
