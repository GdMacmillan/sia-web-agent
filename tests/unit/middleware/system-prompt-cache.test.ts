/**
 * System Prompt Cache Middleware Tests
 *
 * For an Anthropic model, native or behind a gateway, the system prompt must
 * reach the wire as a content block carrying `cache_control`. For a native
 * `ChatAnthropic` model and for `ChatOpenRouter`, the last message that can
 * hold one carries one too. For any other model the request
 * must be unchanged.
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
  type SystemPromptCacheMiddlewareOptions,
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
async function sentBodies(
  modelId: string,
  messages: unknown[] = [{ role: "user", content: "hi" }],
  options: SystemPromptCacheMiddlewareOptions = {},
): Promise<any[]> {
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
    middleware: [createSystemPromptCacheMiddleware(options)],
  });
  await agent.invoke({ messages: messages as BaseMessage[] });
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
    const messages = [new HumanMessage("earlier"), new HumanMessage("hi")];
    const seen = await run({
      model: { model: "claude-sonnet-5-5", getName: () => "ChatAnthropic" },
      systemPrompt: SYSTEM,
      messages,
    });

    expect(seen.systemMessage.content[0].cache_control).toEqual({
      type: "ephemeral",
    });
    expect(seen.messages[0]).toBe(messages[0]);
    expect(seen.messages[1].content).toEqual([
      { type: "text", text: "hi", cache_control: { type: "ephemeral" } },
    ]);
  });

  it.each([
    ["ChatOpenAI", { model: "anthropic/claude-haiku-4.5", getName: () => "ChatOpenAI" }],
    ["an unnamed model", { model: "anthropic/claude-haiku-4.5" }],
  ])(
    "marks only the system prompt for a Claude model behind another gateway (%s)",
    async (_name, model) => {
      const messages = [new HumanMessage("hi"), dateMessage()];
      const seen = await run({ model, systemPrompt: SYSTEM, messages });

      expect(seen.systemMessage.content[0].cache_control).toEqual(MARK);
      expect(seen.messages).toBe(messages);
    },
  );

  it("passes a native request with nothing to mark through untouched", async () => {
    const request = {
      model: { model: "claude-sonnet-5-5", getName: () => "ChatAnthropic" },
      systemPrompt: "",
      messages: [new AIMessage("ok")],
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

const MARK = { type: "ephemeral" };
const MARK_1H = { type: "ephemeral", ttl: "1h" };

const toolTurn = (content: ToolMessage["content"]): BaseMessage[] => [
  new HumanMessage("list the files"),
  new AIMessage({
    content: "",
    tool_calls: [{ id: "call_1", name: "ls", args: {} }],
  }),
  new ToolMessage({ content, tool_call_id: "call_1", name: "ls" }),
];

describe("markConversationTail", () => {
  it("marks the last message, a host note included", () => {
    const human = new HumanMessage({ content: "hello", id: "h1" });
    const messages = [human, dateMessage()];

    const out = markConversationTail(messages);

    expect(out).not.toBe(messages);
    expect(out[0]).toBe(human);
    expect(out[1].content).toEqual([
      { type: "text", text: messages[1].text, cache_control: MARK },
    ]);
    // Request-only: the message handed in is unchanged.
    expect(typeof messages[1].content).toBe("string");
  });

  it("marks the last block of a human message with an attachment", () => {
    const image = { type: "image_url", image_url: { url: "data:image/png;base64,AA" } };
    const human = new HumanMessage({
      content: [{ type: "text", text: "look" }, image],
    });

    const [out] = markConversationTail([human]);

    expect(out.content).toEqual([
      { type: "text", text: "look" },
      { ...image, cache_control: MARK },
    ]);
    expect((human.content as Array<Record<string, unknown>>)[1]).toEqual(image);
  });

  it("sends a text tool result as a top-level tool_result block with the breakpoint", () => {
    const messages = toolTurn("a.txt\nb.txt");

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
    const out = markConversationTail(toolTurn(blocks));

    expect((out[2].content as Array<Record<string, unknown>>)[0].content).toEqual(
      blocks,
    );
  });

  it.each([
    [
      "a tool result that is not plain text",
      toolTurn([{ type: "image_url", image_url: { url: "data:," } }] as never),
    ],
    ["an empty tool result", toolTurn("")],
    ["an assistant message", [new HumanMessage("list the files"), new AIMessage("ok")]],
  ])("steps back past %s to the last message that can be marked", (_name, stored) => {
    const out = markConversationTail(stored);

    expect(out[0].content).toEqual([
      { type: "text", text: "list the files", cache_control: MARK },
    ]);
    expect(out.slice(1)).toEqual(stored.slice(1));
  });

  it("does not mark an empty text block", () => {
    const messages = [
      new HumanMessage({ content: [{ type: "text", text: "" }] }),
    ];
    expect(markConversationTail(messages)).toBe(messages);
  });

  it("returns the same array when no message can carry a mark", () => {
    const messages = [new AIMessage("ok")];
    expect(markConversationTail(messages)).toBe(messages);
  });
});

describe("createSystemPromptCacheMiddleware with ChatOpenRouter on the wire", () => {
  const CLAUDE = "anthropic/claude-sonnet-5.5";

  /** Where the breakpoints sit, as `message.part`; a message-level one has no part. */
  function breakpoints(body: any): string[] {
    const found: string[] = [];
    body.messages.forEach((message: any, m: number) => {
      if (message.cache_control) found.push(`${m}`);
      if (!Array.isArray(message.content)) return;
      message.content.forEach((part: any, p: number) => {
        if (part.cache_control) found.push(`${m}.${p}`);
      });
    });
    return found;
  }

  it("marks the last user message", async () => {
    const [body] = await sentBodies(CLAUDE, [
      new HumanMessage("hi"),
    ]);

    expect(body.messages[1]).toEqual({
      role: "user",
      content: [{ type: "text", text: "hi", cache_control: MARK }],
    });
    expect(breakpoints(body)).toEqual(["0.0", "1.0"]);
  });

  it("marks a tool result inside its text part and keeps it a tool message", async () => {
    const [body] = await sentBodies(CLAUDE, toolTurn("a.txt"));

    expect(body.messages[3]).toMatchObject({
      role: "tool",
      tool_call_id: "call_1",
      content: [{ type: "text", text: "a.txt", cache_control: MARK }],
    });
    expect(breakpoints(body)).toEqual(["0.0", "3.0"]);
  });

  it("asks for the one-hour lifetime on every breakpoint when set to it", async () => {
    const [body] = await sentBodies(CLAUDE, toolTurn("a.txt"), { ttl: "1h" });

    expect(breakpoints(body)).toEqual(["0.0", "3.0"]);
    expect(body.messages[0].content[0].cache_control).toEqual(MARK_1H);
    expect(body.messages[3].content[0].cache_control).toEqual(MARK_1H);
  });

  it("sends the five-minute lifetime as a plain breakpoint", async () => {
    const [body] = await sentBodies(CLAUDE, toolTurn("a.txt"), { ttl: "5m" });

    expect(body.messages[0].content[0].cache_control).toEqual(MARK);
    expect(body.messages[3].content[0].cache_control).toEqual(MARK);
  });

  it("leaves a non-Anthropic model unmarked at the one-hour lifetime", async () => {
    const [body] = await sentBodies("openai/gpt-4o-mini", toolTurn("a.txt"), {
      ttl: "1h",
    });

    expect(JSON.stringify(body)).not.toContain("cache_control");
  });

  it("moves the breakpoint forward and sends the older message plain again", async () => {
    const first = toolTurn("a.txt");
    const second = [
      ...first,
      new AIMessage({
        content: "",
        tool_calls: [{ id: "call_2", name: "ls", args: {} }],
      }),
      new ToolMessage({ content: "b.txt", tool_call_id: "call_2", name: "ls" }),
    ];
    await sentBodies(CLAUDE, first);
    const [body] = await sentBodies(CLAUDE, second);

    expect(body.messages[3].content).toBe("a.txt");
    expect(breakpoints(body)).toEqual(["0.0", "5.0"]);
    expect(first[2].content).toBe("a.txt");
  });

  it("sends neighbouring user messages in the same shape once the breakpoint has moved on", async () => {
    const users = [new HumanMessage("ann: hi"), new HumanMessage("bob: list the files")];
    const [before] = await sentBodies(CLAUDE, users);
    const [after] = await sentBodies(CLAUDE, [
      ...users,
      ...toolTurn("a.txt").slice(1),
    ]);

    const plain = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
    expect(breakpoints(before)).toEqual(["0.0", "2.0"]);
    expect(before.messages[1]).toEqual(plain("ann: hi"));
    expect(after.messages.slice(1, 3)).toEqual([
      plain("ann: hi"),
      plain("bob: list the files"),
    ]);
    expect(users.map((message) => message.content)).toEqual([
      "ann: hi",
      "bob: list the files",
    ]);
  });

  it("marks the last text part of a message that ends on a picture", async () => {
    const image = { type: "image_url", image_url: { url: "data:image/png;base64,AA" } };
    const [body] = await sentBodies(CLAUDE, [
      new HumanMessage({ content: [{ type: "text", text: "look" }, image] }),
    ]);

    expect(body.messages[1].content).toEqual([
      { type: "text", text: "look", cache_control: MARK },
      image,
    ]);
  });

  it.each([
    ["an empty tool result", toolTurn("")],
    ["an assistant message", [new HumanMessage("list the files"), new AIMessage("ok")]],
  ])("steps back past %s", async (_name, stored) => {
    const [body] = await sentBodies(CLAUDE, stored);

    expect(breakpoints(body)).toEqual(["0.0", "1.0"]);
  });

  it("leaves a conversation with a non-Anthropic model unchanged", async () => {
    const [body] = await sentBodies("openai/gpt-4o-mini", [
      ...toolTurn("a.txt"),
    ]);

    expect(breakpoints(body)).toEqual([]);
    expect(body.messages[3].content).toBe("a.txt");
  });

  it("keeps a tool message's id, name and status", () => {
    const tool = new ToolMessage({
      content: "boom",
      tool_call_id: "call_1",
      name: "ls",
      id: "t1",
      status: "error",
    });

    const [out] = markConversationTail([tool], "openrouter");

    expect(ToolMessage.isInstance(out)).toBe(true);
    expect(out).toMatchObject({
      id: "t1",
      name: "ls",
      status: "error",
      tool_call_id: "call_1",
      content: [{ type: "text", text: "boom", cache_control: MARK }],
    });
    expect(tool.content).toBe("boom");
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
    expect(body.messages).toHaveLength(3);
    expect(blockBreakpoints(body)).toBe(2);
  });

  it.each([
    ["a user message", [new HumanMessage("hi")]],
    ["a tool result", toolTurn("a.txt")],
  ])("asks for the one-hour lifetime on %s and the system prompt", async (_name, messages) => {
    const { model, requests } = fakeAnthropic();
    await createSystemPromptCacheMiddleware({ ttl: "1h" }).wrapModelCall!(
      { model, systemPrompt: SYSTEM, messages } as never,
      (async (request: { systemMessage: SystemMessage; messages: BaseMessage[] }) =>
        model.invoke([request.systemMessage, ...request.messages])) as never,
    );

    const [body] = requests;
    expect(body.system[0].cache_control).toEqual(MARK_1H);
    expect(body.messages.at(-1).content.at(-1).cache_control).toEqual(MARK_1H);
  });

  it("keeps parallel tool results together when the breakpoint steps back", async () => {
    const { model, requests } = fakeAnthropic();
    const call = (id: string) => ({ id, name: "ls", args: {} });
    const messages: BaseMessage[] = [
      new HumanMessage("list the files"),
      new AIMessage({ content: "", tool_calls: [call("toolu_1"), call("toolu_2")] }),
      new ToolMessage({ content: "a.txt", tool_call_id: "toolu_1", name: "ls" }),
      new ToolMessage({ content: "", tool_call_id: "toolu_2", name: "ls" }),
    ];
    await model.invoke(markConversationTail(messages));

    const [body] = requests;
    const results = body.messages
      .slice(2)
      .flatMap((message: any) => (Array.isArray(message.content) ? message.content : []))
      .filter((block: any) => block.type === "tool_result");
    expect(body.messages.slice(2).every((m: any) => m.role === "user")).toBe(true);
    expect(
      results.map((block: any) => [block.tool_use_id, block.cache_control]),
    ).toEqual([
      ["toolu_1", MARK],
      ["toolu_2", undefined],
    ]);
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
