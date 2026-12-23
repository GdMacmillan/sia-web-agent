/**
 * A model's earlier reasoning goes back to it on the OpenRouter route.
 *
 * These tests run the real client against a stubbed `fetch` and read the
 * request bodies it posts. The fragment fixtures have the shapes each model
 * family streams, with the blobs shortened.
 */

import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, afterEach, jest } from "@jest/globals";
import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import { ChatOpenRouter } from "@langchain/openrouter";
import {
  ReasoningChatOpenRouter,
  addReasoningToBody,
  mergeReasoningFragments,
  reasoningToSend,
} from "../../../src/config/openrouter-reasoning.js";

const MODEL = "anthropic/claude-sonnet-4.5";
const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";

const CLAUDE_FRAGMENTS = [
  { type: "reasoning.text", text: "I should", format: "anthropic-claude-v1", index: 0 },
  { type: "reasoning.text", text: " read the", format: "anthropic-claude-v1", index: 0 },
  { type: "reasoning.text", text: " file first.", format: "anthropic-claude-v1", index: 0 },
  { type: "reasoning.text", signature: "CAQSsgsKEAgk", format: "anthropic-claude-v1", index: 0 },
];
const CLAUDE_WHOLE = [
  {
    type: "reasoning.text",
    text: "I should read the file first.",
    format: "anthropic-claude-v1",
    index: 0,
    signature: "CAQSsgsKEAgk",
  },
];

const GPT_FRAGMENTS = [
  { type: "reasoning.summary", summary: "**Planning**", format: "openai-responses-v1", index: 0 },
  { type: "reasoning.summary", summary: " read", format: "openai-responses-v1", index: 0 },
  { type: "reasoning.summary", summary: " first.", format: "openai-responses-v1", index: 0 },
  {
    type: "reasoning.encrypted",
    data: "gAAAAABrK9t7",
    format: "openai-responses-v1",
    id: "rs_0ea04703b",
    index: 1,
  },
];
const GPT_WHOLE = [
  {
    type: "reasoning.summary",
    summary: "**Planning** read first.",
    format: "openai-responses-v1",
    index: 0,
  },
  {
    type: "reasoning.encrypted",
    data: "gAAAAABrK9t7",
    format: "openai-responses-v1",
    id: "rs_0ea04703b",
    index: 1,
  },
];

// A readable item and an encrypted one under the same index.
const GEMINI_FRAGMENTS = [
  { type: "reasoning.text", text: "**Reading**", format: "google-gemini-v1", index: 0 },
  { type: "reasoning.text", text: " the file.", format: "google-gemini-v1", index: 0 },
  {
    type: "reasoning.encrypted",
    data: "AY89a1+CO+sE",
    format: "google-gemini-v1",
    id: "call_1",
    index: 0,
  },
];
const GEMINI_WHOLE = [
  { type: "reasoning.text", text: "**Reading** the file.", format: "google-gemini-v1", index: 0 },
  {
    type: "reasoning.encrypted",
    data: "AY89a1+CO+sE",
    format: "google-gemini-v1",
    id: "call_1",
    index: 0,
  },
];

const TOOL_CALL = {
  index: 0,
  id: "call_1",
  type: "function",
  function: { name: "read_file", arguments: '{"path":"a.txt"}' },
};

/** A non-streamed reply: a tool call with reasoning, or a plain answer. */
function completion(details: unknown[] | undefined, model = MODEL) {
  const message: Record<string, unknown> = details
    ? {
        role: "assistant",
        content: "",
        tool_calls: [TOOL_CALL],
        reasoning: "I should read the file first.",
        reasoning_details: details,
      }
    : { role: "assistant", content: "done" };
  return {
    id: "gen-1",
    model,
    choices: [
      { index: 0, finish_reason: details ? "tool_calls" : "stop", message },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
  };
}

/** A streamed reply: one event per reasoning fragment, then the tool call. */
function sse(fragments: unknown[] | undefined, model = MODEL): string {
  const base = { id: "gen-1", model };
  const events: unknown[] = [];
  if (fragments) {
    for (const fragment of fragments) {
      events.push({
        ...base,
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "", reasoning_details: [fragment] },
          },
        ],
      });
    }
    events.push({
      ...base,
      choices: [{ index: 0, delta: { tool_calls: [TOOL_CALL] } }],
    });
  } else {
    events.push({
      ...base,
      choices: [{ index: 0, delta: { role: "assistant", content: "done" } }],
    });
  }
  events.push({
    ...base,
    choices: [
      { index: 0, delta: {}, finish_reason: fragments ? "tool_calls" : "stop" },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
  });
  return (
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
    "data: [DONE]\n\n"
  );
}

interface Posted {
  url: string;
  body: any;
  bodyText: string;
}

/**
 * Stub `fetch`: answer each model request with the next reply, and record
 * every request as it was posted.
 */
function stubFetch(replies: Array<object | string>): Posted[] {
  const posted: Posted[] = [];
  let next = 0;
  jest.spyOn(globalThis, "fetch").mockImplementation((async (
    input: unknown,
    init?: RequestInit,
  ) => {
    const bodyText = String(init?.body ?? "");
    posted.push({ url: String(input), body: JSON.parse(bodyText), bodyText });
    const reply = replies[Math.min(next++, replies.length - 1)];
    return typeof reply === "string"
      ? new Response(reply, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })
      : new Response(JSON.stringify(reply), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
  }) as any);
  return posted;
}

function model(name = MODEL) {
  return new ReasoningChatOpenRouter({ model: name, apiKey: "test-key" });
}

async function streamed(
  chat: ReasoningChatOpenRouter,
  messages: BaseMessage[],
): Promise<AIMessageChunk> {
  let whole: AIMessageChunk | undefined;
  for await (const chunk of await chat.stream(messages)) {
    whole = whole ? whole.concat(chunk) : chunk;
  }
  return whole as AIMessageChunk;
}

const ask = new HumanMessage("what is in a.txt?");
const toolResult = new ToolMessage({ content: "17", tool_call_id: "call_1" });
const assistantsOf = (posted: Posted) =>
  posted.body.messages.filter((m: any) => m.role === "assistant");

afterEach(() => {
  jest.restoreAllMocks();
});

describe("mergeReasoningFragments", () => {
  it("joins Claude's text fragments and its closing signature into one item", () => {
    expect(mergeReasoningFragments(CLAUDE_FRAGMENTS)).toEqual(CLAUDE_WHOLE);
  });

  it("keeps GPT's summary and its encrypted item apart", () => {
    expect(mergeReasoningFragments(GPT_FRAGMENTS)).toEqual(GPT_WHOLE);
  });

  it("keeps two items of different types that share an index apart", () => {
    expect(mergeReasoningFragments(GEMINI_FRAGMENTS)).toEqual(GEMINI_WHOLE);
  });

  it("never joins two blobs that carry different ids", () => {
    const first = { type: "reasoning.encrypted", data: "AAAA", id: "call_1", index: 0 };
    const second = { type: "reasoning.encrypted", data: "BBBB", id: "call_2", index: 0 };
    expect(mergeReasoningFragments([first, second])).toEqual([first, second]);
  });

  it("skips anything that is not an item and leaves its input alone", () => {
    const fragments = [null, "text", ...CLAUDE_FRAGMENTS];
    const before = JSON.stringify(fragments);
    expect(mergeReasoningFragments(fragments)).toEqual(CLAUDE_WHOLE);
    expect(JSON.stringify(fragments)).toBe(before);
  });
});

describe("reasoningToSend", () => {
  const produced = (
    additional_kwargs: Record<string, unknown>,
    response_metadata: Record<string, unknown> = { model_name: MODEL },
  ) => new AIMessage({ content: "", additional_kwargs, response_metadata });

  it("sends the list as it was received", () => {
    expect(
      reasoningToSend(produced({ reasoning_details: CLAUDE_WHOLE }), MODEL),
    ).toEqual({ reasoning_details: CLAUDE_WHOLE });
  });

  it("reads the producing model from either metadata field", () => {
    const message = produced({ reasoning_details: CLAUDE_WHOLE }, { model: MODEL });
    expect(reasoningToSend(message, MODEL)).toEqual({
      reasoning_details: CLAUDE_WHOLE,
    });
  });

  it("sends nothing to a model that did not produce it", () => {
    const message = produced({ reasoning_details: CLAUDE_WHOLE });
    expect(reasoningToSend(message, "openai/gpt-5")).toBeUndefined();
    expect(
      reasoningToSend(produced({ reasoning_details: CLAUDE_WHOLE }, {}), MODEL),
    ).toBeUndefined();
  });

  it("leaves out an OpenAI item's id and keeps every other id", () => {
    expect(
      reasoningToSend(produced({ reasoning_details: GPT_WHOLE }), MODEL),
    ).toEqual({
      reasoning_details: [
        GPT_WHOLE[0],
        { type: "reasoning.encrypted", data: "gAAAAABrK9t7", format: "openai-responses-v1", index: 1 },
      ],
    });
    expect(
      reasoningToSend(produced({ reasoning_details: GEMINI_WHOLE }), MODEL),
    ).toEqual({ reasoning_details: GEMINI_WHOLE });
  });

  it("sends none of a list that holds something other than a typed item", () => {
    const damaged = [{ note: "no type" }, ...CLAUDE_WHOLE];
    expect(
      reasoningToSend(
        produced({ reasoning_details: damaged, reasoning_content: "text" }),
        MODEL,
      ),
    ).toBeUndefined();
  });

  it("falls back to the plain string when the reply carried no list", () => {
    expect(
      reasoningToSend(produced({ reasoning_content: "thinking" }), MODEL),
    ).toEqual({ reasoning: "thinking" });
    expect(reasoningToSend(produced({}), MODEL)).toBeUndefined();
  });
});

describe("addReasoningToBody", () => {
  const body = JSON.stringify({
    model: MODEL,
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "", tool_calls: [TOOL_CALL] },
      { role: "tool", tool_call_id: "call_1", content: "17" },
      { role: "assistant", content: "17" },
    ],
  });

  it("puts each AI message's reasoning on the matching assistant entry", () => {
    const out = JSON.parse(
      addReasoningToBody(body, [{ reasoning_details: CLAUDE_WHOLE }, undefined]),
    );
    expect(out.messages[1].reasoning_details).toEqual(CLAUDE_WHOLE);
    expect(out.messages[3]).toEqual({ role: "assistant", content: "17" });
    expect(out.messages[0]).toEqual({ role: "user", content: "hi" });
  });

  it("returns the body untouched when there is nothing to send", () => {
    expect(addReasoningToBody(body, [undefined, undefined])).toBe(body);
  });

  it("returns the body untouched when the entries do not line up", () => {
    expect(addReasoningToBody(body, [{ reasoning: "x" }])).toBe(body);
    expect(addReasoningToBody("not json", [{ reasoning: "x" }])).toBe("not json");
  });
});

describe("ReasoningChatOpenRouter", () => {
  it("is still recognised as the OpenRouter client", () => {
    expect(model().getName()).toBe("ChatOpenRouter");
    expect(ReasoningChatOpenRouter.lc_name()).toBe("ChatOpenRouter");
    expect(model()).toBeInstanceOf(ChatOpenRouter);
  });

  it("sends a tool step's reasoning back on the next request, not streamed", async () => {
    const posted = stubFetch([completion(CLAUDE_WHOLE), completion(undefined)]);
    const chat = model();
    const first = await chat.invoke([ask]);
    expect(first.additional_kwargs.reasoning_details).toEqual(CLAUDE_WHOLE);
    await chat.invoke([ask, first, toolResult]);

    expect(posted).toHaveLength(2);
    expect(posted[1].url).toBe(ENDPOINT);
    const [entry] = assistantsOf(posted[1]);
    expect(entry.reasoning_details).toEqual(CLAUDE_WHOLE);
    expect(entry.tool_calls[0].id).toBe("call_1");
    // The first request had no earlier AI message: nothing was added.
    expect(posted[0].bodyText).not.toContain("reasoning_details");
  });

  it.each([
    ["Claude", CLAUDE_FRAGMENTS, CLAUDE_WHOLE, CLAUDE_WHOLE],
    ["GPT", GPT_FRAGMENTS, GPT_WHOLE, [GPT_WHOLE[0], { ...GPT_WHOLE[1], id: undefined }]],
    ["Gemini", GEMINI_FRAGMENTS, GEMINI_WHOLE, GEMINI_WHOLE],
  ])(
    "stores a streamed %s reply's reasoning whole and sends it back",
    async (_family, fragments, whole, sent) => {
      const posted = stubFetch([sse(fragments), sse(undefined)]);
      const chat = model();
      const first = await streamed(chat, [ask]);

      expect(first.additional_kwargs.reasoning_details).toEqual(whole);
      expect(first.response_metadata.model_name).toBe(MODEL);
      expect(first.id).toBe("gen-1");
      expect(first.tool_calls?.[0]?.id).toBe("call_1");

      await streamed(chat, [ask, first, toolResult]);
      const [entry] = assistantsOf(posted[1]);
      expect(entry.reasoning_details).toEqual(JSON.parse(JSON.stringify(sent)));
    },
  );

  it("starts each request with the whole of the one before it", async () => {
    const posted = stubFetch([
      completion(CLAUDE_WHOLE),
      completion(CLAUDE_WHOLE),
      completion(undefined),
    ]);
    const chat = model();
    const first = await chat.invoke([ask]);
    const history = [ask, first, toolResult];
    const second = await chat.invoke(history);
    await chat.invoke([...history, second, toolResult]);

    const two = posted[1].body.messages;
    const three = posted[2].body.messages;
    expect(JSON.stringify(three.slice(0, two.length))).toBe(JSON.stringify(two));
    expect(assistantsOf(posted[2])).toHaveLength(2);
    for (const entry of assistantsOf(posted[2])) {
      expect(entry.reasoning_details).toEqual(CLAUDE_WHOLE);
    }
  });

  it("sends the reasoning of a thread rebuilt from its stored form", async () => {
    const posted = stubFetch([completion(undefined)]);
    // What a host keeps: plain objects, as they come back from JSON.
    const stored = JSON.parse(
      JSON.stringify([
        { type: "human", content: "what is in a.txt?" },
        {
          type: "ai",
          content: "",
          tool_calls: [{ id: "call_1", name: "read_file", args: { path: "a.txt" } }],
          additional_kwargs: { reasoning_details: GEMINI_WHOLE },
          response_metadata: { model_name: MODEL },
        },
        { type: "tool", content: "17", tool_call_id: "call_1" },
      ]),
    );
    await model().invoke(stored);
    const [entry] = assistantsOf(posted[0]);
    expect(entry.reasoning_details).toEqual(GEMINI_WHOLE);
  });

  it("sends none of another model's reasoning", async () => {
    const posted = stubFetch([completion(undefined, "openai/gpt-5")]);
    const earlier = new AIMessage({
      content: "",
      tool_calls: [{ id: "call_1", name: "read_file", args: { path: "a.txt" } }],
      additional_kwargs: { reasoning_details: CLAUDE_WHOLE },
      response_metadata: { model_name: MODEL },
    });
    await model("openai/gpt-5").invoke([ask, earlier, toolResult]);
    expect(posted[0].bodyText).not.toContain("reasoning");
  });

  it("keeps each call's reasoning with its own request when calls overlap", async () => {
    const posted = stubFetch([completion(undefined)]);
    const chat = model();
    const thread = (n: number) => [
      new HumanMessage(`question ${n}`),
      new AIMessage({
        content: "",
        tool_calls: [{ id: "call_1", name: "read_file", args: { path: "a.txt" } }],
        additional_kwargs: {
          reasoning_details: [{ type: "reasoning.text", text: `thought ${n}`, index: 0 }],
        },
        response_metadata: { model_name: MODEL },
      }),
      toolResult,
    ];
    await Promise.all([1, 2, 3, 4].map((n) => chat.invoke(thread(n))));

    expect(posted).toHaveLength(4);
    for (const request of posted) {
      const n = request.body.messages[0].content.replace("question ", "");
      expect(assistantsOf(request)[0].reasoning_details[0].text).toBe(
        `thought ${n}`,
      );
    }
  });

  it("changes no other request made while a model call runs", async () => {
    const other = JSON.stringify({
      messages: [{ role: "assistant", content: "kept as it is" }],
    });
    const seen: Array<{ url: string; body: string }> = [];
    jest.spyOn(globalThis, "fetch").mockImplementation((async (
      input: unknown,
      init?: RequestInit,
    ) => {
      seen.push({ url: String(input), body: String(init?.body) });
      if (String(input) === ENDPOINT) {
        // Made from inside the model call, through the same global `fetch`.
        await globalThis.fetch("http://127.0.0.1:9/elsewhere", {
          method: "POST",
          body: other,
        });
      }
      return new Response(JSON.stringify(completion(undefined)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as any);
    const earlier = new AIMessage({
      content: "earlier answer",
      additional_kwargs: { reasoning_details: CLAUDE_WHOLE },
      response_metadata: { model_name: MODEL },
    });
    await model().invoke([ask, earlier, new HumanMessage("and b.txt?")]);

    const elsewhere = seen.find((request) => request.url.endsWith("/elsewhere"));
    expect(elsewhere?.body).toBe(other);
    const modelRequest = seen.find((request) => request.url === ENDPOINT);
    expect(modelRequest?.body).toContain("reasoning_details");
  });

  // The class wraps exactly the client's request methods and relies on each
  // posting through the global `fetch`. A client release that adds, renames
  // or reroutes one must be looked at before it ships.
  it("covers every place the client posts a request", () => {
    for (const name of [
      "_generate",
      "_streamResponseChunks",
      "_streamChatModelEvents",
    ] as const) {
      expect(typeof ChatOpenRouter.prototype[name]).toBe("function");
      expect(
        Object.prototype.hasOwnProperty.call(
          ReasoningChatOpenRouter.prototype,
          name,
        ),
      ).toBe(true);
    }
    const source = fs.readFileSync(
      path.resolve(
        process.cwd(),
        "node_modules/@langchain/openrouter/dist/chat_models/index.js",
      ),
      "utf8",
    );
    expect(source.match(/\bfetch\(/g)).toHaveLength(3);
    expect(source.match(/\bfetch\(this\.buildUrl\(\)/g)).toHaveLength(3);
  });
});
