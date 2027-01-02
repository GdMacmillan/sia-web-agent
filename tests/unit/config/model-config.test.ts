/**
 * Provider-switch tests for the chat-model factories.
 *
 * OpenRouter calls are routed
 * through `@langchain/openrouter`'s `ChatOpenRouter` instead of
 * `@langchain/openai`'s `ChatOpenAI`. Other providers stay on `ChatOpenAI`.
 * These tests pin that behavior so future config changes don't silently
 * regress codex models back through OpenAI's Responses API.
 */

import { jest } from "@jest/globals";
import { ChatOpenRouter } from "@langchain/openrouter";
import { resetConfig } from "../../../src/config/loader.js";
import {
  ANTHROPIC_MAX_OUTPUT_TOKENS,
  createChatModel,
  createMemoryModel,
  createPlanModel,
} from "../../../src/config/model-config.js";

const originalEnv = process.env;

beforeEach(() => {
  process.env = { ...originalEnv };
  resetConfig();
  delete process.env.LLM_PROVIDER;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_MODEL;
  delete process.env.OPENROUTER_BASE_URL;
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_MODEL;
  delete process.env.OPENAI_BASE_URL;
  for (const name of [
    "API_KEY",
    "MODEL",
    "BASE_URL",
    "SMALL_FAST_MODEL",
    "MIDTIER_MODEL",
    "HEAVY_THINKING_MODEL",
    "WORKSPACE_ID",
  ]) {
    delete process.env[`ANTHROPIC_${name}`];
  }
});

afterAll(() => {
  process.env = originalEnv;
  resetConfig();
});

describe("createChatModel provider switch", () => {
  it("returns a ChatOpenRouter instance when LLM_PROVIDER=openrouter", async () => {
    process.env.LLM_PROVIDER = "openrouter";
    process.env.OPENROUTER_API_KEY = "sk-or-v1-test";
    process.env.OPENROUTER_MODEL = "openai/gpt-5.1-codex-mini";
    resetConfig();

    const model = await createChatModel();
    // The name the rest of the agent reads, whichever subclass is built.
    expect(model.getName()).toBe("ChatOpenRouter");
    expect(model).toBeInstanceOf(ChatOpenRouter);
  });

  it("returns a ChatOpenAI instance when LLM_PROVIDER=openai", async () => {
    process.env.LLM_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "sk-test";
    process.env.OPENAI_MODEL = "gpt-4o-mini";
    resetConfig();

    const model = await createChatModel();
    expect(model.constructor.name).toBe("ChatOpenAI");
  });
});

describe("createChatModel with LLM_PROVIDER=anthropic", () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function useAnthropic(extra: Record<string, string> = {}) {
    process.env.LLM_PROVIDER = "anthropic";
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:9";
    process.env.ANTHROPIC_SMALL_FAST_MODEL = "claude-haiku-5-5";
    process.env.ANTHROPIC_HEAVY_THINKING_MODEL = "claude-opus-5-5";
    Object.assign(process.env, extra);
    resetConfig();
  }

  /** Answer every request with one canned message, and keep what was sent. */
  function captureFetch() {
    const sent: Array<{ url: string; headers: Headers; body: any }> = [];
    globalThis.fetch = jest.fn(async (input: any, init?: any) => {
      const request = new Request(input, init);
      sent.push({
        url: request.url,
        headers: request.headers,
        body: JSON.parse(await request.text()),
      });
      return new Response(
        JSON.stringify({
          id: "msg_wire",
          type: "message",
          role: "assistant",
          model: "claude-haiku-5-5",
          content: [{ type: "text", text: "hi" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 3, output_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    return sent;
  }

  it("builds a ChatAnthropic with the output cap for every tier", async () => {
    useAnthropic();
    const memory = (await createMemoryModel()) as any;
    const plan = (await createPlanModel()) as any;

    expect(memory.getName()).toBe("ChatAnthropic");
    expect(memory.model).toBe("claude-haiku-5-5");
    expect(memory.maxTokens).toBe(ANTHROPIC_MAX_OUTPUT_TOKENS);
    expect(plan.getName()).toBe("ChatAnthropic");
    expect(plan.model).toBe("claude-opus-5-5");
    expect(plan.maxTokens).toBe(ANTHROPIC_MAX_OUTPUT_TOKENS);
  });

  it("sends the key as a Bearer token to the configured base URL", async () => {
    useAnthropic();
    const sent = captureFetch();
    const model = await createMemoryModel();

    const reply = await model.invoke("hello");

    expect(reply.text).toBe("hi");
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("http://127.0.0.1:9/v1/messages");
    expect(sent[0].headers.get("authorization")).toBe("Bearer sk-ant-test");
    expect(sent[0].headers.get("x-api-key")).toBeNull();
    expect(sent[0].headers.get("anthropic-workspace-id")).toBeNull();
    expect(sent[0].body).toMatchObject({
      model: "claude-haiku-5-5",
      max_tokens: ANTHROPIC_MAX_OUTPUT_TOKENS,
    });
  });

  it("names the workspace when ANTHROPIC_WORKSPACE_ID is set", async () => {
    useAnthropic({ ANTHROPIC_WORKSPACE_ID: "wrkspc_01abc" });
    const sent = captureFetch();
    const model = await createMemoryModel();

    await model.invoke("hello");

    expect(sent[0].headers.get("anthropic-workspace-id")).toBe("wrkspc_01abc");
    expect(sent[0].headers.get("authorization")).toBe("Bearer sk-ant-test");
  });

  it.each([
    "claude-fable-5-2",
    "claude-opus-5-6",
    "claude-sonnet-5-6",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
  ])("asks for earlier thinking that no longer matches to be dropped (%s)", async (id) => {
    useAnthropic({ ANTHROPIC_SMALL_FAST_MODEL: id });
    const sent = captureFetch();

    await (await createMemoryModel()).invoke("hello");

    expect(sent[0].body.thinking).toEqual({
      type: "adaptive",
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    });
    expect(sent[0].headers.get("anthropic-beta")).toContain(
      "thinking-binding-controls-2026-08-01",
    );
  });

  it.each(["claude-haiku-4-5", "claude-opus-4-8", "claude-3-5-sonnet-20241022"])(
    "leaves an older model's thinking alone (%s)",
    async (id) => {
      useAnthropic({ ANTHROPIC_SMALL_FAST_MODEL: id });
      const sent = captureFetch();

      await (await createMemoryModel()).invoke("hello");

      expect(sent[0].body.thinking?.block_binding).toBeUndefined();
      expect(sent[0].body.thinking?.type).not.toBe("adaptive");
      expect(sent[0].headers.get("anthropic-beta") ?? "").not.toContain(
        "thinking-binding",
      );
    },
  );
});
