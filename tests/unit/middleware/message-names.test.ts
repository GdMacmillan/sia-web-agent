/**
 * Message Names Middleware Tests
 *
 * LangChain stamps every reply the agent produces with a speaker name
 * ("model"), and a caller may name the speaker of a user message. Some
 * providers turn that field into text: OpenRouter prepends `{name}: ` to the
 * content for non-OpenAI models, so the model reads its own past turns as
 * "model: ..." and starts writing replies that way. The middleware drops the
 * name from every non-tool message on the outgoing request only.
 */

import { describe, it, expect, afterEach, jest } from "@jest/globals";
import { createAgent } from "langchain";
import { ChatOpenRouter } from "@langchain/openrouter";
import { MemorySaver } from "@langchain/langgraph";
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import {
  createStripMessageNamesMiddleware,
  STRIP_MESSAGE_NAMES_MIDDLEWARE_NAME,
} from "../../../src/middleware/message-names.js";

type Request = { messages: BaseMessage[]; systemPrompt?: string };

async function capture(messages: BaseMessage[]): Promise<{
  request: Request;
  seen: Request;
}> {
  const middleware = createStripMessageNamesMiddleware();
  const request: Request = { messages, systemPrompt: "Static system prompt." };
  let seen: Request = { messages: [] };
  await middleware.wrapModelCall!(
    request as any,
    (async (req: Request) => {
      seen = req;
      return new AIMessage("ok");
    }) as any,
  );
  return { request, seen };
}

describe("createStripMessageNamesMiddleware", () => {
  it("is registered under its exported name", () => {
    expect(createStripMessageNamesMiddleware().name).toBe(
      STRIP_MESSAGE_NAMES_MIDDLEWARE_NAME,
    );
  });

  it("drops the name from user, assistant and system messages", async () => {
    const conversation = [
      new SystemMessage({ content: "Room briefing", name: "host" }),
      new HumanMessage({ content: "hello", name: "alice", id: "h-1" }),
      new AIMessage({ content: "hi there", name: "model", id: "a-1" }),
    ];

    const { seen } = await capture(conversation);

    expect(seen.messages).toHaveLength(3);
    for (const message of seen.messages) {
      expect(message.name).toBeUndefined();
      expect(message.lc_kwargs.name).toBeUndefined();
    }
    expect(SystemMessage.isInstance(seen.messages[0])).toBe(true);
    expect(HumanMessage.isInstance(seen.messages[1])).toBe(true);
    expect(AIMessage.isInstance(seen.messages[2])).toBe(true);
    expect(seen.messages.map((m) => m.text)).toEqual([
      "Room briefing",
      "hello",
      "hi there",
    ]);
    expect(seen.messages.map((m) => m.id)).toEqual([undefined, "h-1", "a-1"]);
  });

  it("keeps an assistant message's tool calls", async () => {
    const call = new AIMessage({
      content: "",
      name: "model",
      tool_calls: [{ id: "call-1", name: "ls", args: { path: "/" } }],
    });

    const { seen } = await capture([new HumanMessage("list"), call]);

    const sent = seen.messages[1] as AIMessage;
    expect(sent.name).toBeUndefined();
    expect(sent.tool_calls).toEqual(call.tool_calls);
  });

  it("keeps a tool message's name, which is the tool's name", async () => {
    const result = new ToolMessage({
      content: "a.txt",
      tool_call_id: "call-1",
      name: "ls",
    });

    const { seen } = await capture([new HumanMessage("list"), result]);

    expect(seen.messages[1]).toBe(result);
    expect(seen.messages[1].name).toBe("ls");
  });

  it("never changes the messages it was given", async () => {
    const human = new HumanMessage({ content: "hello", name: "alice" });
    const reply = new AIMessage({ content: "hi", name: "model" });

    await capture([human, reply]);

    expect(human.name).toBe("alice");
    expect(human.lc_kwargs.name).toBe("alice");
    expect(reply.name).toBe("model");
    expect(reply.lc_kwargs.name).toBe("model");
  });

  it("passes an unnamed message through as the same object", async () => {
    const plain = new HumanMessage("hello");
    const named = new AIMessage({ content: "hi", name: "model" });

    const { seen } = await capture([plain, named]);

    expect(seen.messages[0]).toBe(plain);
    expect(seen.messages[1]).not.toBe(named);
  });

  it("passes the request through unchanged when no message has a name", async () => {
    const { request, seen } = await capture([
      new HumanMessage("hello"),
      new AIMessage("hi"),
    ]);

    expect(seen).toBe(request);
  });
});

/**
 * An OpenAI-style completion, as OpenRouter returns it. Each needs its own id:
 * the reply's message id comes from it, and history keeps one message per id.
 */
function completion(n: number) {
  return {
    id: `gen-${n}`,
    model: "m",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: `reply ${n}` },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  };
}

/**
 * Run two turns on one thread against OpenRouter (fetch stubbed) and return
 * the request bodies sent plus the thread's final messages. The second turn's
 * request carries the first turn's reply from history.
 */
async function twoTurns(withMiddleware: boolean) {
  const bodies: any[] = [];
  jest.spyOn(globalThis, "fetch").mockImplementation((async (
    _url: unknown,
    init?: { body?: unknown },
  ) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(completion(bodies.length)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as any);

  const agent = createAgent({
    model: new ChatOpenRouter({
      model: "anthropic/claude-sonnet-4.5",
      apiKey: "test-key",
    }),
    systemPrompt: "You are a test agent.",
    tools: [],
    middleware: withMiddleware ? [createStripMessageNamesMiddleware()] : [],
    checkpointer: new MemorySaver(),
  });
  const config = { configurable: { thread_id: "names" } };

  await agent.invoke(
    { messages: [new HumanMessage({ content: "first", name: "alice" })] },
    config,
  );
  const state = await agent.invoke(
    { messages: [new HumanMessage({ content: "second", name: "alice" })] },
    config,
  );
  return { bodies, messages: state.messages as BaseMessage[] };
}

describe("message names on the wire to OpenRouter", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("without the middleware, sends the agent's own reply named 'model'", async () => {
    const { bodies } = await twoTurns(false);

    const assistant = bodies[1].messages.find(
      (m: { role: string }) => m.role === "assistant",
    );
    expect(assistant).toEqual(
      expect.objectContaining({ content: "reply 1", name: "model" }),
    );
  });

  it("with the middleware, sends no name on any message", async () => {
    const { bodies } = await twoTurns(true);

    expect(bodies).toHaveLength(2);
    const second = bodies[1].messages as Array<Record<string, unknown>>;
    expect(second.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(second.find((m) => m.role === "assistant")?.content).toBe("reply 1");
    for (const body of bodies) {
      for (const message of body.messages) {
        expect(message).not.toHaveProperty("name");
      }
    }
  });

  it("keeps the names in the thread's history", async () => {
    const { messages } = await twoTurns(true);

    const replies = messages.filter((m) => AIMessage.isInstance(m));
    expect(replies.map((m) => m.name)).toEqual(["model", "model"]);
    const humans = messages.filter((m) => HumanMessage.isInstance(m));
    expect(humans.map((m) => m.name)).toEqual(["alice", "alice"]);
  });
});
