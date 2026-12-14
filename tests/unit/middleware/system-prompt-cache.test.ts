/**
 * System Prompt Cache Middleware Tests
 *
 * For an Anthropic model, behind OpenRouter or native, the system prompt must
 * reach the wire as a content block carrying `cache_control`. For a native
 * `ChatAnthropic` model the last stored message before the per-call context
 * carries one too. For any other model the request must be unchanged.
 */

import { describe, it, expect, afterEach, jest } from "@jest/globals";
import { anthropicPromptCachingMiddleware, createAgent } from "langchain";
import { ChatOpenRouter } from "@langchain/openrouter";
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import {
  createSystemPromptCacheMiddleware,
  isAnthropicModelId,
  markConversationTail,
} from "../../../src/middleware/system-prompt-cache.js";
import { wrapHostContext } from "../../../src/utils/host-context.js";
import { fakeAnthropic } from "../helpers/fake-anthropic.js";

const SYSTEM = "You are a byte-stable system prompt.";

function completion() {
  return {
    id: "gen-1",
    model: "m",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: "done" },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  };
}

/** Run one agent turn against `modelId` and return the request bodies sent. */
async function sentBodies(modelId: string): Promise<any[]> {
  const bodies: any[] = [];
  const fetchMock = jest.fn(
    async (_url: unknown, init?: { body?: unknown }) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(completion()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  );
  jest.spyOn(globalThis, "fetch").mockImplementation(fetchMock as any);

  const agent = createAgent({
    model: new ChatOpenRouter({ model: modelId, apiKey: "test-key" }),
    systemPrompt: SYSTEM,
    tools: [],
    middleware: [createSystemPromptCacheMiddleware()],
  });
  await agent.invoke({ messages: [{ role: "user", content: "hi" }] });
  return bodies;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe("isAnthropicModelId", () => {
  it.each([
    ["anthropic/claude-sonnet-4.5", true],
    ["Anthropic/Claude-Opus-4", true],
    ["bedrock/us.anthropic.claude-3-haiku", true],
    ["claude-3-5-sonnet-latest", true],
    ["openai/gpt-4o-mini", false],
    ["deepseek/deepseek-chat", false],
    ["", false],
    [undefined, false],
  ])("%s -> %s", (id, expected) => {
    expect(isAnthropicModelId(id as string | undefined)).toBe(expected);
  });
});

describe("createSystemPromptCacheMiddleware on the wire", () => {
  it("marks the system prompt as a cache breakpoint for an Anthropic model", async () => {
    const [body] = await sentBodies("anthropic/claude-sonnet-4.5");

    expect(body.messages[0]).toEqual({
      role: "system",
      content: [
        { type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } },
      ],
    });
  });

  it("leaves a non-Anthropic model's request unchanged", async () => {
    const [body] = await sentBodies("openai/gpt-4o-mini");

    // LangChain's own system message shape, with no breakpoint added.
    expect(body.messages[0]).toEqual({
      role: "system",
      content: [{ type: "text", text: SYSTEM }],
    });
    expect(JSON.stringify(body)).not.toContain("cache_control");
  });
});

describe("createSystemPromptCacheMiddleware request handling", () => {
  async function run(request: Record<string, unknown>, modelId?: string) {
    let seen: any;
    await createSystemPromptCacheMiddleware({ modelId }).wrapModelCall!(
      request as any,
      (async (req: unknown) => {
        seen = req;
        return new AIMessage("ok");
      }) as any,
    );
    return seen;
  }

  it("keeps systemPrompt and swaps only the system message", async () => {
    const seen = await run({
      model: { model: "anthropic/claude-haiku-4.5" },
      systemPrompt: SYSTEM,
      messages: [],
    });

    expect(seen.systemPrompt).toBe(SYSTEM);
    expect(SystemMessage.isInstance(seen.systemMessage)).toBe(true);
    expect(seen.systemMessage.content[0].cache_control).toEqual({
      type: "ephemeral",
    });
  });

  it("falls back to the configured id when the model object carries none", async () => {
    const seen = await run(
      { model: {}, systemPrompt: SYSTEM, messages: [] },
      "anthropic/claude-haiku-4.5",
    );
    expect(seen.systemMessage).toBeDefined();
  });

  it("marks a native ChatAnthropic model's system prompt and tail", async () => {
    const messages = [new HumanMessage("hi"), dateMessage()];
    const seen = await run({
      model: { model: "claude-sonnet-5-5", getName: () => "ChatAnthropic" },
      systemPrompt: SYSTEM,
      messages,
    });

    expect(seen.systemMessage.content[0].cache_control).toEqual({
      type: "ephemeral",
    });
    expect(seen.messages[0].content).toEqual([
      { type: "text", text: "hi", cache_control: { type: "ephemeral" } },
    ]);
    expect(seen.messages[1]).toBe(messages[1]);
  });

  it("leaves the messages alone for a Claude model behind a gateway", async () => {
    const messages = [new HumanMessage("hi"), dateMessage()];
    const seen = await run({
      model: { model: "anthropic/claude-haiku-4.5" },
      systemPrompt: SYSTEM,
      messages,
    });

    expect(seen.messages).toBe(messages);
  });

  it("passes a native request with nothing to mark through untouched", async () => {
    const request = {
      model: { model: "claude-sonnet-5-5", getName: () => "ChatAnthropic" },
      systemPrompt: "",
      messages: [dateMessage()],
    };
    expect(await run(request)).toBe(request);
  });

  it("passes an empty system prompt through untouched", async () => {
    const request = {
      model: { model: "anthropic/claude-haiku-4.5" },
      systemPrompt: "",
      messages: [],
    };
    expect(await run(request)).toBe(request);
  });
});

function dateMessage(): HumanMessage {
  return new HumanMessage(
    wrapHostContext({ source: "host", kind: "date" }, "Today is a day."),
  );
}

function situationMessage(): HumanMessage {
  return new HumanMessage(
    wrapHostContext({ source: "host", kind: "situation" }, "All is well."),
  );
}

const MARK = { type: "ephemeral" };

describe("markConversationTail", () => {
  const toolTurn = (content: ToolMessage["content"]): BaseMessage[] => [
    new HumanMessage("list the files"),
    new AIMessage({
      content: "",
      tool_calls: [{ id: "call_1", name: "ls", args: {} }],
    }),
    new ToolMessage({ content, tool_call_id: "call_1", name: "ls" }),
  ];

  it("marks a human message before the date and situation messages", () => {
    const human = new HumanMessage({ content: "hello", id: "h1" });
    const messages = [human, situationMessage(), dateMessage()];

    const out = markConversationTail(messages);

    expect(out).not.toBe(messages);
    expect(out[0].content).toEqual([
      { type: "text", text: "hello", cache_control: MARK },
    ]);
    expect(out[0].id).toBe("h1");
    expect(out[1]).toBe(messages[1]);
    expect(out[2]).toBe(messages[2]);
    // Request-only: the stored message is unchanged.
    expect(human.content).toBe("hello");
  });

  it("marks the last block of a human message with an attachment", () => {
    const image = { type: "image_url", image_url: { url: "data:image/png;base64,AA" } };
    const human = new HumanMessage({
      content: [{ type: "text", text: "look" }, image],
    });

    const [out] = markConversationTail([human, dateMessage()]);

    expect(out.content).toEqual([
      { type: "text", text: "look" },
      { ...image, cache_control: MARK },
    ]);
    expect((human.content as Array<Record<string, unknown>>)[1]).toEqual(image);
  });

  it("sends a text tool result as a top-level tool_result block with the breakpoint", () => {
    const messages = [...toolTurn("a.txt\nb.txt"), dateMessage()];

    const out = markConversationTail(messages);

    expect(HumanMessage.isInstance(out[2])).toBe(true);
    expect(out[2].content).toEqual([
      {
        type: "tool_result",
        content: "a.txt\nb.txt",
        tool_use_id: "call_1",
        cache_control: MARK,
      },
    ]);
    expect(ToolMessage.isInstance(messages[2])).toBe(true);
  });

  it("keeps text blocks of a tool result as the result's content", () => {
    const blocks = [{ type: "text", text: "a.txt" }];
    const out = markConversationTail([...toolTurn(blocks), dateMessage()]);

    expect((out[2].content as Array<Record<string, unknown>>)[0].content).toEqual(
      blocks,
    );
  });

  it("leaves a tool result that is not plain text without a breakpoint", () => {
    const messages = [
      ...toolTurn([{ type: "image_url", image_url: { url: "data:," } }] as never),
      dateMessage(),
    ];
    expect(markConversationTail(messages)).toBe(messages);
  });

  it("does not mark an assistant message", () => {
    const messages = [new HumanMessage("hi"), new AIMessage("hello"), dateMessage()];
    expect(markConversationTail(messages)).toBe(messages);
  });

  it("does not mark an empty text block", () => {
    const messages = [
      new HumanMessage({ content: [{ type: "text", text: "" }] }),
      dateMessage(),
    ];
    expect(markConversationTail(messages)).toBe(messages);
  });

  it("returns the same array when there is only per-call context", () => {
    const messages = [situationMessage(), dateMessage()];
    expect(markConversationTail(messages)).toBe(messages);
  });
});

describe("createSystemPromptCacheMiddleware with ChatAnthropic on the wire", () => {
  /** Count block-level breakpoints anywhere in a request body. */
  function blockBreakpoints(body: Record<string, any>): number {
    let count = 0;
    const visit = (value: unknown, topLevel: boolean) => {
      if (Array.isArray(value)) value.forEach((item) => visit(item, false));
      else if (value && typeof value === "object") {
        for (const [key, inner] of Object.entries(value)) {
          if (key === "cache_control" && !topLevel) count += 1;
          else visit(inner, false);
        }
      }
    };
    visit(body, true);
    return count;
  }

  it("sends the system prompt and the tool-result tail as breakpoints", async () => {
    const { model, requests } = fakeAnthropic();
    const middleware = createSystemPromptCacheMiddleware();
    const messages: BaseMessage[] = [
      new HumanMessage("list the files"),
      new AIMessage({
        content: "",
        tool_calls: [{ id: "toolu_1", name: "ls", args: {} }],
      }),
      new ToolMessage({ content: "a.txt", tool_call_id: "toolu_1", name: "ls" }),
      situationMessage(),
      dateMessage(),
    ];
    await middleware.wrapModelCall!(
      { model, systemPrompt: SYSTEM, messages } as never,
      (async (request: { systemMessage: SystemMessage; messages: BaseMessage[] }) =>
        model.invoke([request.systemMessage, ...request.messages])) as never,
    );

    const [body] = requests;
    expect(body.system).toEqual([
      { type: "text", text: SYSTEM, cache_control: MARK },
    ]);
    expect(body.messages[2]).toEqual({
      role: "user",
      content: [
        {
          type: "tool_result",
          content: "a.txt",
          tool_use_id: "toolu_1",
          cache_control: MARK,
        },
      ],
    });
    expect(JSON.stringify(body.messages.slice(3))).not.toContain("cache_control");
    expect(blockBreakpoints(body)).toBe(2);
  });

  it("stays within four breakpoints beside LangChain's caching middleware", async () => {
    const { model, requests } = fakeAnthropic();
    const agent = createAgent({
      model,
      systemPrompt: SYSTEM,
      tools: [],
      middleware: [
        anthropicPromptCachingMiddleware({ unsupportedModelBehavior: "ignore" }),
        createSystemPromptCacheMiddleware(),
      ],
    });
    await agent.invoke({
      messages: [
        { role: "user", content: "first" },
        { role: "assistant", content: "ok" },
        { role: "user", content: "second" },
      ],
    });

    const [body] = requests;
    expect(body.system[0].cache_control).toEqual(MARK);
    expect(body.messages.at(-1).content).toEqual([
      { type: "text", text: "second", cache_control: MARK },
    ]);
    // LangChain's request-level breakpoint is the third of four slots.
    expect(body.cache_control).toEqual(expect.objectContaining(MARK));
    expect(blockBreakpoints(body) + 1).toBeLessThanOrEqual(4);
  });
});
