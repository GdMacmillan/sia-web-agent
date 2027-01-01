/**
 * What a run does when a call to OpenRouter fails.
 *
 * Three parts share the work: the client retries some failures by itself, the
 * auto-continue middleware retries what the client gives up on at once, and a
 * failure reported inside a "200 OK" reply is first given its real status.
 * These tests run the real client in a real agent against a stubbed `fetch`
 * and count the requests, so an update that moves the line between the parts
 * fails here.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import { createAgent, tool } from "langchain";
import { z } from "zod/v3";
import { ReasoningChatOpenRouter } from "../../../src/config/openrouter-reasoning.js";
import { createAutoContinueMiddleware } from "../../../src/middleware/auto-continue.js";
import { createCapExhaustionMiddleware } from "../../../src/middleware/cap-exhaustion.js";

/** The client's own attempts: one call and six retries. */
const CLIENT_ATTEMPTS = 7;

type Reply = () => Response;

const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
let replies: Reply[] = [];
let calls = 0;

/** Every reply in order; the last one is repeated. */
function answerWith(...list: Reply[]): void {
  replies = list;
  calls = 0;
}

beforeEach(() => {
  globalThis.fetch = (async () => {
    const reply = replies[Math.min(calls, replies.length - 1)];
    calls += 1;
    return reply();
  }) as typeof fetch;
  // The client waits between its attempts; run those waits at once.
  jest
    .spyOn(globalThis, "setTimeout")
    .mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) =>
      realSetTimeout(fn, Math.min(ms ?? 0, 1), ...args)) as any);
});

afterEach(() => {
  jest.restoreAllMocks();
  globalThis.fetch = realFetch;
});

const errorBody = (status: number, metadata?: Record<string, unknown>) => ({
  error: { code: status, message: "Provider returned error", metadata },
});

/** A failure sent the usual way, as an HTTP status. */
const httpError =
  (
    status: number,
    metadata?: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Reply =>
  () =>
    new Response(JSON.stringify(errorBody(status, metadata)), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });

/** A streamed reply, one network chunk per entry. */
const stream =
  (...chunks: string[]): Reply =>
  () =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(new TextEncoder().encode(chunk));
          }
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );

const event = (data: Record<string, unknown>): string =>
  `data: ${JSON.stringify({ id: "gen-1", model: "x/y", ...data })}\n\n`;
const delta = (
  fields: Record<string, unknown>,
  finish: string | null = null,
): string =>
  event({ choices: [{ index: 0, delta: fields, finish_reason: finish }] });
const DONE = "data: [DONE]\n\n";
const COMMENT = ": OPENROUTER PROCESSING\n\n";

const errorEvent = (
  code: unknown,
  metadata?: Record<string, unknown>,
): string =>
  event({
    error: { code, message: "Provider returned error", metadata },
    choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }],
  });

const good = stream(
  COMMENT,
  delta({ role: "assistant", content: "" }),
  delta({ content: "The " }),
  delta({ content: "answer." }),
  delta({ content: "" }, "stop"),
  DONE,
);

/** The waits auto-continue asked for, and the events the run wrote. */
const delays: number[] = [];
const events: any[] = [];

const noop = tool(async () => "done", {
  name: "noop",
  description: "Does nothing.",
  schema: z.object({}),
});

function agentUnderTest(middleware: any[] = []) {
  delays.length = 0;
  events.length = 0;
  return createAgent({
    model: new ReasoningChatOpenRouter({ apiKey: "test-key", model: "x/y" }),
    tools: [noop],
    middleware: [
      createAutoContinueMiddleware({
        config: { jitterFactor: 0 },
        delayFn: async (ms) => {
          delays.push(ms);
        },
      }),
      ...middleware,
    ],
  });
}

/** Run one streamed turn. Returns the last message's text and the pieces shown. */
async function turn(
  middleware: any[] = [],
  signal?: AbortSignal,
): Promise<{ text: string; shown: string[] }> {
  const shown: string[] = [];
  let last: any;
  const run = await agentUnderTest(middleware).stream(
    { messages: [{ role: "user", content: "question" }] },
    { streamMode: ["values", "messages", "custom"] as any, signal },
  );
  for await (const [mode, data] of run as any) {
    if (mode === "values") last = data;
    else if (mode === "custom") events.push(data);
    else if (data[0].text) shown.push(data[0].text);
  }
  return { text: last.messages.at(-1).text, shown };
}

const quiet = { warn: () => {} };
const KEY_LIMIT = { limit_source: "openrouter_key_limit" };
const CREDITS = { limit_source: "openrouter_credits" };

describe("a failure sent as an HTTP status", () => {
  it("retries a rate limit without a wait time", async () => {
    answerWith(httpError(429), httpError(429), good);
    expect((await turn()).text).toBe("The answer.");
    expect(calls).toBe(3);
    expect(delays).toEqual([1000, 2000]);
  });

  it("waits as long as a rate limit asks when the client would not", async () => {
    answerWith(httpError(429, undefined, { "retry-after": "90" }), good);
    expect((await turn()).text).toBe("The answer.");
    expect(calls).toBe(2);
    expect(delays).toEqual([90_000]);
  });

  it("stops at once when the run is stopped during a wait", async () => {
    answerWith(httpError(429));
    const stop = new AbortController();
    const agent = createAgent({
      model: new ReasoningChatOpenRouter({ apiKey: "test-key", model: "x/y" }),
      tools: [],
      middleware: [
        createAutoContinueMiddleware({
          delayFn: () => {
            stop.abort();
            return new Promise(() => {});
          },
        }),
      ],
    });
    await expect(
      agent.invoke(
        { messages: [{ role: "user", content: "question" }] },
        { signal: stop.signal },
      ),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("gives up on a lasting rate limit after its own five retries", async () => {
    answerWith(httpError(429));
    await expect(turn()).rejects.toMatchObject({ statusCode: 429 });
    expect(calls).toBe(6);
  });

  it.each([500, 502, 503, 504])("recovers from one %i", async (status) => {
    answerWith(httpError(status), good);
    expect((await turn()).text).toBe("The answer.");
    expect(calls).toBe(2);
    expect(delays).toEqual([]);
  });

  it("leaves a lasting 503 to the client's attempts", async () => {
    answerWith(httpError(503));
    await expect(turn()).rejects.toMatchObject({ statusCode: 503 });
    expect(calls).toBe(CLIENT_ATTEMPTS);
    expect(delays).toEqual([]);
  });

  it("does not repeat the wait for a rate limit the client already waited for", async () => {
    answerWith(httpError(429, undefined, { "retry-after": "2" }));
    await expect(turn()).rejects.toMatchObject({ statusCode: 429 });
    expect(calls).toBe(CLIENT_ATTEMPTS);
    expect(delays).toEqual([]);
  });

  it.each([
    [402, CREDITS],
    [403, KEY_LIMIT],
  ])("never retries a %i spend refusal", async (status, metadata) => {
    answerWith(httpError(status, metadata));
    await expect(turn()).rejects.toMatchObject({ statusCode: status });
    expect(calls).toBe(1);
  });
});

describe("a failure reported inside a 200 reply, before any output", () => {
  it.each([429, 502])("retries a %i", async (code) => {
    answerWith(stream(COMMENT, errorEvent(code), DONE), good);
    const { text, shown } = await turn();
    expect(text).toBe("The answer.");
    expect(shown.join("")).toBe("The answer.");
    expect(calls).toBe(2);
  });

  it("sees the error after an event that only names the role", async () => {
    answerWith(
      stream(delta({ role: "assistant", content: "" }), errorEvent(502), DONE),
      good,
    );
    expect((await turn()).text).toBe("The answer.");
    expect(calls).toBe(2);
  });

  it("sees an error event that is cut across network chunks", async () => {
    const whole = COMMENT + errorEvent(502) + DONE;
    answerWith(stream(whole.slice(0, 40), whole.slice(40, 90), whole.slice(90)), good);
    expect((await turn()).text).toBe("The answer.");
    expect(calls).toBe(2);
  });

  it("sees an error event that carries no choices", async () => {
    answerWith(stream(event({ error: { code: 503, message: "down" } }), DONE), good);
    expect((await turn()).text).toBe("The answer.");
    expect(calls).toBe(2);
  });

  it("treats a code that is not an error status as a 502", async () => {
    answerWith(stream(errorEvent("server_error"), DONE), good);
    expect((await turn()).text).toBe("The answer.");
    expect(calls).toBe(2);
  });

  it("fails the run on an error a retry cannot fix", async () => {
    answerWith(stream(errorEvent(400), DONE));
    await expect(turn()).rejects.toMatchObject({
      statusCode: 400,
      message: "Provider returned error",
    });
    expect(calls).toBe(1);
  });

  it.each([
    [402, CREDITS, "credits"],
    [403, KEY_LIMIT, "key_limit"],
  ])(
    "reports a %i spend refusal and never retries it",
    async (code, metadata, reason) => {
      answerWith(stream(errorEvent(code, metadata), DONE));
      await expect(
        turn([createCapExhaustionMiddleware({ logger: quiet })]),
      ).rejects.toMatchObject({ statusCode: code });
      expect(calls).toBe(1);
      expect(events).toMatchObject([{ type: "cap_exhausted", data: { reason } }]);
    },
  );

  it("ends a run that hits the spending limit part-way with the final reply", async () => {
    const call = {
      index: 0,
      id: "c1",
      type: "function",
      function: { name: "noop", arguments: "{}" },
    };
    answerWith(
      stream(delta({ role: "assistant", content: "" }), delta({ tool_calls: [call] }, "tool_calls"), DONE),
      stream(errorEvent(403, KEY_LIMIT), DONE),
    );
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          version: 1,
          id: "1",
          ok: true,
          payload: { text: "I hit the spending limit." },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    const { text } = await turn([
      createCapExhaustionMiddleware({
        logger: quiet,
        finalReply: {
          env: { SIA_DAEMON_URL: "http://127.0.0.1:9", SIA_DAEMON_TOKEN: "tok" },
          workspaceId: "ws",
          fetchImpl,
        },
      }),
    ]);
    expect(text).toBe("I hit the spending limit.");
    expect(calls).toBe(2);
  });

  it("sees the error of a reply that is not streamed", async () => {
    answerWith(
      () =>
        new Response(JSON.stringify({ id: "gen-1", ...errorBody(502) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      () =>
        new Response(
          JSON.stringify({
            id: "gen-2",
            model: "x/y",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: { role: "assistant", content: "The answer." },
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const model = new ReasoningChatOpenRouter({ apiKey: "test-key", model: "x/y" });
    expect((await model.invoke("question")).text).toBe("The answer.");
    expect(calls).toBe(2);
  });
});

describe("a reply that is not an early failure", () => {
  it("passes every piece through in order", async () => {
    answerWith(good);
    const { text, shown } = await turn();
    expect(shown).toEqual(["The ", "answer."]);
    expect(text).toBe("The answer.");
    expect(calls).toBe(1);
  });

  it.each([
    ["text", { content: "The answer is" }],
    ["reasoning", { reasoning: "Let me think" }],
    [
      "a tool call",
      {
        tool_calls: [
          { index: 0, id: "c1", type: "function", function: { name: "f", arguments: "" } },
        ],
      },
    ],
  ])("does not repeat a call that broke off after %s", async (_label, fields) => {
    answerWith(stream(delta(fields), errorEvent(502), DONE));
    const model = new ReasoningChatOpenRouter({ apiKey: "test-key", model: "x/y" });
    const pieces = [];
    for await (const piece of await model.stream("question")) pieces.push(piece);
    expect(calls).toBe(1);
    expect(pieces.length).toBeGreaterThan(0);
  });

  it("shows the first piece without waiting for the rest", async () => {
    let finish: () => void = () => {};
    answerWith(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              const send = (text: string) =>
                controller.enqueue(new TextEncoder().encode(text));
              send(delta({ content: "The " }));
              finish = () => {
                send(delta({ content: "answer." }, "stop") + DONE);
                controller.close();
              };
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    );
    const model = new ReasoningChatOpenRouter({ apiKey: "test-key", model: "x/y" });
    const pieces = (await model.stream("question"))[Symbol.asyncIterator]();
    expect((await pieces.next()).value.text).toBe("The ");
    finish();
    expect((await pieces.next()).value.text).toBe("answer.");
  });

  it("stops when the run is stopped before the first output", async () => {
    const stop = new AbortController();
    let cancelled = false;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(COMMENT));
            init?.signal?.addEventListener("abort", () => {
              cancelled = true;
              controller.error(init.signal!.reason);
            });
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof fetch;
    calls = 0;
    const running = turn([], stop.signal);
    await new Promise((resolve) => realSetTimeout(resolve, 50));
    stop.abort();
    await expect(running).rejects.toThrow();
    expect(cancelled).toBe(true);
    expect(calls).toBe(1);
  });
});
