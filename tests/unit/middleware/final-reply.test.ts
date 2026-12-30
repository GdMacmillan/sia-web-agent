/**
 * The final reply: the plain-text copy of a run, the host call, and when the
 * cap-exhaustion middleware makes it.
 */

import { describe, it, expect, jest } from "@jest/globals";
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import {
  BaseChatModel,
  type BaseChatModelParams,
} from "@langchain/core/language_models/chat_models";
import type { ChatResult } from "@langchain/core/outputs";
import { createAgent, tool } from "langchain";
import { z } from "zod/v3";
import {
  createCapExhaustionMiddleware,
  MAX_REMEMBERED_RUNS,
} from "../../../src/middleware/cap-exhaustion.js";
import {
  buildFinalReplyMessages,
  isFinalReplyMessage,
  requestFinalReply,
  FINAL_REPLY_MAX_CHARS,
  FINAL_REPLY_MAX_MESSAGES,
  FINAL_REPLY_REQUEST,
  FINAL_REPLY_SYSTEM_PROMPT,
} from "../../../src/middleware/final-reply.js";
import { createSubAgentMiddleware } from "../../../src/middleware/subagents.js";
import { openRouterError } from "../helpers/openrouter-errors.js";

const quiet = { warn: () => {} };
const ENV = {
  SIA_DAEMON_URL: "http://127.0.0.1:9",
  SIA_DAEMON_TOKEN: "tok",
};

function fakeHost(
  answer: () => Response = () =>
    ok({ text: "Done: A. Not done: B. I hit the spending limit." }),
) {
  const calls: Array<{ url: string; body: any }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init?.body)) });
    return answer();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

function ok(payload: unknown): Response {
  return new Response(
    JSON.stringify({ version: 1, id: "1", ok: true, payload }),
    { status: 200 },
  );
}

const run = (n: number): BaseMessage[] => [
  new HumanMessage({ content: "do the thing", id: "h1" }),
  ...Array.from({ length: n }, (_, i) => [
    new AIMessage({
      content: `step ${i}`,
      id: `a${i}`,
      tool_calls: [{ id: `c${i}`, name: "bash", args: { command: `ls ${i}` } }],
    }),
    new ToolMessage({
      content: `out ${i}`,
      tool_call_id: `c${i}`,
      name: "bash",
      id: `t${i}`,
    }),
  ]).flat(),
];

const length = (messages: { content: string }[]) =>
  messages.reduce((n, m) => n + m.content.length, 0);

describe("buildFinalReplyMessages", () => {
  it("renders roles, tool calls and results as text, and ends with the request", () => {
    const out = buildFinalReplyMessages(run(1));
    expect(out.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(out[0].content).toBe(FINAL_REPLY_SYSTEM_PROMPT);
    expect(out[1].content).toBe("do the thing");
    expect(out[2].content).toBe('step 0\n[Called bash with {"command":"ls 0"}]');
    expect(out[3].content).toBe(
      `[Result of bash]\nout 0\n\n${FINAL_REPLY_REQUEST}`,
    );
  });

  it("merges neighbours, names non-text parts and leaves reasoning out", () => {
    const out = buildFinalReplyMessages([
      new SystemMessage("room briefing"),
      new HumanMessage({
        content: [
          { type: "text", text: "look" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AA" } },
        ],
      }),
      new AIMessage({
        content: [
          { type: "thinking", thinking: "private", signature: "x" },
          { type: "text", text: "seen" },
          { type: "tool_use", id: "c", name: "bash", input: {} },
        ],
      }),
      new AIMessage("and more"),
    ]);
    expect(out.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(out[1].content).toContain('kind="briefing"');
    expect(out[1].content).toContain("look\n[image]");
    expect(out[2].content).toBe("seen\n\nand more");
    expect(JSON.stringify(out)).not.toContain("base64");
    expect(JSON.stringify(out)).not.toContain("private");
  });

  it("cuts tool arguments and results", () => {
    const out = buildFinalReplyMessages([
      new HumanMessage("go"),
      new AIMessage({
        content: "",
        tool_calls: [{ id: "c", name: "w", args: { text: "a".repeat(9_000) } }],
      }),
      new ToolMessage({ content: "r".repeat(9_000), tool_call_id: "c" }),
    ]);
    expect(out[2].content.length).toBeLessThan(530);
    expect(out[3].content.length).toBeLessThan(2_100);
    expect(out[3].content).toContain("[cut]");
  });

  it("keeps the person's newest message and the latest work, dropping the oldest", () => {
    const messages = [
      new HumanMessage("an older request"),
      new AIMessage("an older answer"),
      ...run(600),
    ];
    const out = buildFinalReplyMessages(messages);
    expect(out.length).toBeLessThanOrEqual(FINAL_REPLY_MAX_MESSAGES);
    expect(length(out)).toBeLessThanOrEqual(FINAL_REPLY_MAX_CHARS);
    const all = out.map((m) => m.content).join("\n");
    expect(all).toContain("do the thing");
    expect(all).toContain("step 599");
    expect(all).not.toContain("an older request");
    expect(all).not.toMatch(/step 0\n/);
    expect(out.at(-1)!.role).toBe("user");
  });

  it("stays within the character limit with huge messages", () => {
    const out = buildFinalReplyMessages([
      new HumanMessage("p".repeat(500_000)),
      ...Array.from(
        { length: 20 },
        (_, i) => new AIMessage(`${i} `.padEnd(100_000, "a")),
      ),
    ]);
    expect(length(out)).toBeLessThanOrEqual(FINAL_REPLY_MAX_CHARS);
    expect(out[1].content.startsWith("ppp")).toBe(true);
    expect(out[2].content).toContain("19 ");
  });
});

describe("requestFinalReply", () => {
  const options = { env: ENV, workspaceId: "ws" };

  it("sends the envelope and returns the text", async () => {
    const host = fakeHost();
    const before = Date.now();
    const text = await requestFinalReply("key_limit", run(1), {
      ...options,
      fetchImpl: host.fetchImpl,
    });
    expect(text).toContain("spending limit");
    expect(host.calls).toHaveLength(1);
    expect(host.calls[0].url).toBe("http://127.0.0.1:9/rpc/call");
    expect(host.calls[0].body).toMatchObject({
      service: "final-reply",
      serviceVersion: "v1",
      verb: "create",
      workspaceId: "ws",
      payload: { reason: "key_limit" },
    });
    expect(host.calls[0].body.deadlineUnixMs).toBeGreaterThanOrEqual(
      before + 90_000,
    );
  });

  it.each([
    ["a 403", () => new Response("service not allowed", { status: 403 })],
    [
      "an error envelope",
      () =>
        new Response(
          JSON.stringify({
            version: 1,
            id: "1",
            ok: false,
            error: { code: "NOPE", message: "no", retryable: false },
          }),
          { status: 200 },
        ),
    ],
    ["blank text", () => ok({ text: "  " })],
    ["a non-string text", () => ok({ text: 7 })],
    ["no payload", () => ok(null)],
    ["a body that is not JSON", () => new Response("<html>", { status: 200 })],
  ])("is nothing on %s", async (_label, answer) => {
    const host = fakeHost(answer);
    await expect(
      requestFinalReply("key_limit", run(1), {
        ...options,
        fetchImpl: host.fetchImpl,
      }),
    ).resolves.toBeUndefined();
  });

  it("gives up at the deadline", async () => {
    const fetchImpl = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new Error("aborted")),
        );
      })) as unknown as typeof fetch;
    await expect(
      requestFinalReply("key_limit", run(1), {
        ...options,
        fetchImpl,
        deadlineMs: 20,
      }),
    ).resolves.toBeUndefined();
  });

  it("asks nothing without a host token or a workspace id", async () => {
    const host = fakeHost();
    const fetchImpl = host.fetchImpl;
    await requestFinalReply("key_limit", run(1), {
      env: {},
      workspaceId: "ws",
      fetchImpl,
    });
    await requestFinalReply("key_limit", run(1), {
      env: ENV,
      workspaceId: "",
      fetchImpl,
    });
    expect(host.calls).toHaveLength(0);
  });
});

/** A model that plays a script: each entry is a reply, or an error to throw. */
class Scripted extends BaseChatModel {
  calls = 0;
  constructor(
    private readonly script: Array<AIMessage | Error>,
    params: BaseChatModelParams = {},
  ) {
    super(params);
  }
  _llmType() {
    return "scripted";
  }
  getName() {
    return "ChatOpenRouter";
  }
  bindTools() {
    return this;
  }
  async _generate(): Promise<ChatResult> {
    const next = this.script[Math.min(this.calls++, this.script.length - 1)];
    if (next instanceof Error) throw next;
    return { generations: [{ message: next, text: next.text }] };
  }
}

const noop = tool(async () => "ran", {
  name: "noop",
  description: "does nothing",
  schema: z.object({}),
});

const callTool = (name: string, args: Record<string, unknown> = {}) =>
  new AIMessage({ content: "working", tool_calls: [{ id: `c-${name}`, name, args }] });

const spent = () => openRouterError(403, "openrouter_key_limit");

function agentWith(
  script: Array<AIMessage | Error>,
  fetchImpl: typeof fetch,
  env: NodeJS.ProcessEnv = ENV,
) {
  return createAgent({
    model: new Scripted(script),
    tools: [noop],
    middleware: [
      createCapExhaustionMiddleware({
        logger: quiet,
        finalReply: { env, workspaceId: "ws", fetchImpl },
      }),
    ],
  });
}

async function streamed(agent: any, messages: BaseMessage[]) {
  const events: any[] = [];
  let state: any;
  let error: unknown;
  try {
    for await (const [mode, chunk] of await agent.stream(
      { messages },
      { streamMode: ["custom", "values"] },
    )) {
      if (mode === "custom") events.push(chunk);
      else state = chunk;
    }
  } catch (caught) {
    error = caught;
  }
  return { events, state, error };
}

describe("the final reply in a run", () => {
  it("ends a run that was cut off with the host's reply", async () => {
    const host = fakeHost();
    const agent = agentWith([callTool("noop"), spent()], host.fetchImpl);
    const { events, state, error } = await streamed(agent, [
      new HumanMessage("go"),
    ]);

    expect(error).toBeUndefined();
    const last = state.messages.at(-1);
    expect(isFinalReplyMessage(last)).toBe(true);
    expect(last.text).toContain("spending limit");
    expect(last.tool_calls).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({
        type: "cap_exhausted",
        data: expect.objectContaining({
          reason: "key_limit",
          finalReply: true,
        }),
      }),
    ]);
    expect(host.calls).toHaveLength(1);
    expect(host.calls[0].body.payload.messages.map((m: any) => m.role)).toEqual(
      ["system", "user", "assistant", "user"],
    );
  });

  it.each([
    [
      "the host refuses",
      fakeHost(() => new Response("no", { status: 403 })),
      ENV,
      1,
    ],
    ["there is no host", fakeHost(), {}, 0],
  ])("fails as before when %s", async (_label, host, env, asked) => {
    const original = spent();
    const agent = agentWith(
      [callTool("noop"), original],
      host.fetchImpl,
      env,
    );
    const { events, error } = await streamed(agent, [new HumanMessage("go")]);
    expect(error).toBe(original);
    expect(events).toHaveLength(1);
    expect(events[0].data).not.toHaveProperty("finalReply");
    expect(host.calls).toHaveLength(asked);
  });

  it("asks nothing when the first call of a run is refused", async () => {
    const host = fakeHost();
    const agent = agentWith([spent()], host.fetchImpl);
    const { error } = await streamed(agent, [
      new HumanMessage({ content: "earlier", id: "h0" }),
      new AIMessage({ content: "answered", id: "a0" }),
      new HumanMessage({ content: "next", id: "h1" }),
    ]);
    expect(error).toBeDefined();
    expect(host.calls).toHaveLength(0);
  });

  it("does not count replies from before the run", async () => {
    const host = fakeHost();
    const agent = agentWith([spent()], host.fetchImpl);
    const { error } = await streamed(agent, [
      new HumanMessage({ content: "go", id: "h0" }),
      new AIMessage({ content: "from an earlier run", id: "a0" }),
    ]);
    expect(error).toBeDefined();
    expect(host.calls).toHaveLength(0);
  });

  it("asks nothing for an account problem that is not about money", async () => {
    const host = fakeHost();
    const middleware = createCapExhaustionMiddleware({
      logger: quiet,
      finalReply: { env: ENV, workspaceId: "ws", fetchImpl: host.fetchImpl },
    });
    const error = Object.assign(new Error("bad key"), {
      status: 401,
      type: "authentication_error",
    });
    await expect(
      middleware.wrapModelCall!(
        {
          model: { getName: () => "ChatAnthropic" },
          messages: run(1),
          runtime: {},
        } as any,
        (async () => {
          throw error;
        }) as any,
      ),
    ).rejects.toBe(error);
    expect(host.calls).toHaveLength(0);
  });

  it("tries once per run", async () => {
    const host = fakeHost(() => new Response("no", { status: 500 }));
    const middleware = createCapExhaustionMiddleware({
      logger: quiet,
      finalReply: { env: ENV, workspaceId: "ws", fetchImpl: host.fetchImpl },
    });
    const attempt = () =>
      expect(
        middleware.wrapModelCall!(
          {
            model: { getName: () => "ChatOpenRouter" },
            messages: run(1),
            runtime: { configurable: { thread_id: "t" } },
          } as any,
          (async () => {
            throw spent();
          }) as any,
        ),
      ).rejects.toThrow();
    await attempt();
    await attempt();
    expect(host.calls).toHaveLength(1);

    // The next run on the thread may try again.
    (middleware.beforeAgent as any)(
      { messages: [] },
      { configurable: { thread_id: "t" } },
    );
    await attempt();
    expect(host.calls).toHaveLength(2);
  });

  it("forgets the thread idle longest once it remembers too many", async () => {
    const host = fakeHost(() => new Response("no", { status: 500 }));
    const middleware = createCapExhaustionMiddleware({
      logger: quiet,
      finalReply: { env: ENV, workspaceId: "ws", fetchImpl: host.fetchImpl },
    });
    const attempt = (thread: string) =>
      expect(
        middleware.wrapModelCall!(
          {
            model: { getName: () => "ChatOpenRouter" },
            messages: run(1),
            runtime: { configurable: { thread_id: thread } },
          } as any,
          (async () => {
            throw spent();
          }) as any,
        ),
      ).rejects.toThrow();
    const start = (thread: string) =>
      (middleware.beforeAgent as any)(
        { messages: [] },
        { configurable: { thread_id: thread } },
      );

    await attempt("idle");
    await attempt("live");
    for (let i = 0; i < MAX_REMEMBERED_RUNS - 2; i++) start(`other-${i}`);
    // Writing "live" again makes "idle" the oldest.
    start("live");
    await attempt("live");
    start("one-more");
    expect(host.calls).toHaveLength(3);

    await attempt("live");
    expect(host.calls).toHaveLength(3);
    await attempt("idle");
    expect(host.calls).toHaveLength(4);
  });

  it("is never asked for on a sub-agent's stack", async () => {
    const host = fakeHost();
    const middleware = createCapExhaustionMiddleware({ logger: quiet });
    expect(middleware.beforeAgent).toBeUndefined();
    expect(middleware.wrapToolCall).toBeUndefined();
    await expect(
      middleware.wrapModelCall!(
        {
          model: { getName: () => "ChatOpenRouter" },
          messages: run(1),
          runtime: {},
        } as any,
        (async () => {
          throw spent();
        }) as any,
      ),
    ).rejects.toThrow();
    expect(host.calls).toHaveLength(0);
  });

  it("comes from the main agent when a sub-agent is refused", async () => {
    const host = fakeHost();
    const agent = createAgent({
      model: new Scripted([
        callTool("task", {
          description: "look",
          subagent_type: "general-purpose",
        }),
        spent(),
      ]),
      middleware: [
        createCapExhaustionMiddleware({
          logger: quiet,
          finalReply: {
            env: ENV,
            workspaceId: "ws",
            fetchImpl: host.fetchImpl,
          },
        }),
        createSubAgentMiddleware({
          defaultModel: new Scripted([spent()]),
          defaultTools: [],
          defaultMiddleware: [
            createCapExhaustionMiddleware({ logger: quiet }),
          ],
        }),
      ],
    });
    const { events, state, error } = await streamed(agent, [
      new HumanMessage("go"),
    ]);

    expect(error).toBeUndefined();
    expect(isFinalReplyMessage(state.messages.at(-1))).toBe(true);
    expect(events.map((e) => !!e.data?.finalReply)).toEqual([false, true]);
    expect(host.calls).toHaveLength(1);
    expect(host.calls[0].body.payload.messages.at(-1).content).toContain(
      "the sub-agent stopped",
    );
  });

  it("logs no message text", async () => {
    const { logger } = await import("../../../src/utils/logger.js");
    const spies = (["info", "warn", "error", "debug"] as const).map((level) =>
      jest.spyOn(logger, level),
    );
    const host = fakeHost(() => ok({ text: "SECRET-REPLY" }));
    await requestFinalReply("key_limit", [new HumanMessage("SECRET-ASK")], {
      env: ENV,
      workspaceId: "ws",
      fetchImpl: host.fetchImpl,
    });
    const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    expect(logged).not.toContain("SECRET");
    spies.forEach((s) => s.mockRestore());
  });
});
