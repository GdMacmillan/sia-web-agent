/**
 * A conversation that is shortened keeps its task, end to end through
 * createDeepAgent.
 *
 * The thread looks like one that works alone for a long time: a briefing, one
 * message that gives the task, then tool calls. The models are real clients
 * with a fake transport, so each test reads the exact requests they send.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { HumanMessage, type BaseMessage } from "@langchain/core/messages";
import { z } from "zod/v3";
import { createDeepAgent } from "../../src/agent.js";
import { resetConfig } from "../../src/config/index.js";
import { ReasoningChatOpenRouter } from "../../src/config/openrouter-reasoning.js";
import { getProjectRoot } from "../../src/utils/path-utils.js";
import { fakeAnthropic } from "./helpers/fake-anthropic.js";
import {
  briefing,
  person,
  steps,
  withReportedLength,
} from "./helpers/long-conversation.js";

const TASK = "Fix the five things I listed, in your own tools and guide.";
const SUMMARY = "Two of the five are fixed.";
const savedEnv = process.env;

type Body = Record<string, any>;

beforeEach(() => {
  process.env = {
    ...savedEnv,
    LLM_PROVIDER: "openrouter",
    OPENROUTER_API_KEY: "test-key",
    KNOWLEDGE_FORMATION_ENABLED: "false",
    OUTCOME_TRACKING_ENABLED: "false",
    MEMORY_AUGMENTATION_ENABLED: "false",
    SUMMARIZATION_TRIGGER_TOKENS: "50000",
    SUMMARIZATION_KEEP_MESSAGES: "20",
  };
  resetConfig();
});

afterEach(() => {
  process.env = savedEnv;
  resetConfig();
  jest.restoreAllMocks();
});

const longThread = (reportedLength: number): BaseMessage[] =>
  withReportedLength(
    [
      briefing("briefing-1", "Reference material. ".repeat(300)),
      person("task-1", TASK),
      ...steps(1, 60),
    ],
    reportedLength,
  );

async function run(model: unknown, messages: BaseMessage[], tools: any[] = []) {
  const agent = await createDeepAgent({
    model: model as any,
    tools,
    projectRoot: getProjectRoot(),
  });
  return agent.invoke({ messages } as any);
}

/** An OpenRouter model whose `fetch` answers with `replies` in order. */
function fakeOpenRouter(replies: Array<{ message: Body; promptTokens?: number }>) {
  const requests: Body[] = [];
  jest.spyOn(globalThis, "fetch").mockImplementation((async (
    _url: unknown,
    init?: RequestInit,
  ) => {
    requests.push(JSON.parse(String(init?.body)));
    const reply = replies[Math.min(requests.length, replies.length) - 1];
    const body = {
      id: `gen-${requests.length}`,
      model: "anthropic/claude-sonnet-5.5",
      choices: [
        {
          index: 0,
          finish_reason: reply.message.tool_calls ? "tool_calls" : "stop",
          message: { role: "assistant", content: "", ...reply.message },
        },
      ],
      usage: {
        prompt_tokens: reply.promptTokens ?? 10,
        completion_tokens: 2,
        total_tokens: (reply.promptTokens ?? 10) + 2,
      },
    };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as any);
  const model = new ReasoningChatOpenRouter({
    model: "anthropic/claude-sonnet-5.5",
    apiKey: "test-key",
  });
  return { model, requests };
}

/** What a request's messages say, without the moving cache breakpoint. */
function contentOf(body: Body): string[] {
  return body.messages.flatMap(({ content, ...message }: Body) => {
    const blocks =
      typeof content === "string" ? [{ type: "text", text: content }] : content;
    return blocks.map(({ cache_control: _breakpoint, ...block }: Body) =>
      JSON.stringify([message, block]),
    );
  });
}

const hasBreakpoint = (value: unknown) =>
  JSON.stringify(value).includes('"cache_control"');

/** A first call under the trigger whose reply goes over it: then the summary. */
const routes: Array<[string, () => { model: unknown; requests: Body[] }]> = [
  [
    "the Messages API",
    () =>
      fakeAnthropic({
        replies: [
          {
            toolUse: { id: "toolu_1", name: "ls", input: { path: "/" } },
            usage: { input_tokens: 60_000 },
          },
          { text: SUMMARY },
          { text: "done" },
        ],
      }),
  ],
  [
    "OpenRouter",
    () =>
      fakeOpenRouter([
        {
          message: {
            tool_calls: [
              {
                id: "call_ls",
                type: "function",
                function: { name: "ls", arguments: '{"path":"/"}' },
              },
            ],
          },
          promptTokens: 60_000,
        },
        { message: { content: SUMMARY } },
        { message: { content: "done" } },
      ]),
  ],
];

describe("a long conversation through the assembled agent", () => {
  it("gives the task to the call that writes the summary, and to the next one", async () => {
    const { model, requests } = fakeAnthropic({
      replies: [{ text: SUMMARY }, { text: "done" }],
    });

    const result = await run(model, longThread(60_000));

    expect(requests).toHaveLength(2);
    const [summaryRequest, nextRequest] = requests.map((r) =>
      JSON.stringify(r.messages),
    );
    expect(summaryRequest).toContain(TASK);
    expect(nextRequest).toContain(TASK);
    expect(nextRequest).toContain(SUMMARY);
    expect(nextRequest).not.toContain("result 1:");
    expect(nextRequest).toContain("result 60:");
    expect(result.messages.map((m: BaseMessage) => m.text)).toContain(TASK);
  });

  it.each(routes)(
    "asks for the summary with the request before it and no change to it, on %s",
    async (_route, connect) => {
      const { model, requests } = connect();

      await run(model, longThread(40_000));

      expect(requests).toHaveLength(3);
      const [before, summary] = requests;
      const { messages: _before, ...settingsBefore } = before;
      const { messages: _summary, ...settings } = summary;
      expect(settings).toEqual(settingsBefore);
      const sent = contentOf(before);
      expect(contentOf(summary).slice(0, sent.length)).toEqual(sent);
      expect(summary.messages.at(-1).role).toBe("user");
      expect(hasBreakpoint(before.messages.at(-1))).toBe(true);
      expect(hasBreakpoint(summary.messages.at(-1))).toBe(true);
    },
  );

  it("shortens a sub-agent's conversation the same way, with its own model", async () => {
    process.env.SUMMARIZATION_KEEP_MESSAGES = "2";
    resetConfig();
    const readAll = { id: "toolu_2", name: "read_all", input: {} };
    const { model, requests } = fakeAnthropic({
      replies: [
        {
          toolUse: {
            id: "toolu_1",
            name: "task",
            input: { description: TASK, subagent_type: "general-purpose" },
          },
        },
        { toolUse: readAll },
        { toolUse: { ...readAll, id: "toolu_3" }, usage: { input_tokens: 60_000 } },
        { text: SUMMARY },
        { text: "fixed" },
        { text: "done" },
      ],
    });

    await run(model, [new HumanMessage("Have it done.")], [
      new DynamicStructuredTool({
        name: "read_all",
        description: "Read everything.",
        schema: z.object({}),
        func: async () => "y".repeat(60_000),
      }),
    ]);

    expect(requests).toHaveLength(6);
    const [beforeIt, summary, next] = requests.slice(2, 5);
    const sent = contentOf(beforeIt);
    expect(contentOf(summary).slice(0, sent.length)).toEqual(sent);
    expect(summary.model).toBe(beforeIt.model);
    expect(JSON.stringify(next.messages)).toContain(TASK);
    expect(JSON.stringify(next.messages)).toContain(SUMMARY);
  });
});
