/**
 * A thread recorded on OpenRouter can continue on a native Anthropic model.
 *
 * Switching an agent's provider keeps its threads, so a history written by
 * `ChatOpenRouter` (tool calls, tool results, reasoning kept in
 * `additional_kwargs` or as v1 reasoning blocks) is sent to `ChatAnthropic`
 * as it is. These tests pin that the conversion does not throw and that the
 * request carries only blocks the Messages API accepts.
 */

import { describe, it, expect } from "@jest/globals";
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import { fakeAnthropic } from "../helpers/fake-anthropic.js";

const MESSAGES_API_BLOCKS = new Set([
  "text",
  "image",
  "document",
  "tool_use",
  "tool_result",
  "thinking",
  "redacted_thinking",
]);

function openRouterHistory(): BaseMessage[] {
  return [
    new SystemMessage("You are helpful."),
    new HumanMessage("What is in /notes.txt?"),
    new AIMessage({
      content: "",
      tool_calls: [
        {
          id: "call_abc123",
          name: "read_file",
          args: { file_path: "/notes.txt" },
          type: "tool_call",
        },
      ],
      additional_kwargs: {
        reasoning_content: "The user wants the file.",
        reasoning_details: [
          {
            type: "reasoning.text",
            text: "The user wants the file.",
            signature: "sig-from-another-route",
            format: "anthropic-claude-v1",
            index: 0,
          },
        ],
      },
      response_metadata: { model_provider: "openrouter", id: "gen-1" },
      id: "gen-1",
    }),
    new ToolMessage({
      content: "     1\tbuy milk",
      tool_call_id: "call_abc123",
      name: "read_file",
    }),
    new AIMessage({
      content: [
        { type: "reasoning", reasoning: "Summarise it." },
        { type: "text", text: "It says: buy milk." },
      ],
      response_metadata: { model_provider: "openrouter", id: "gen-2" },
      id: "gen-2",
    }),
    new HumanMessage("Thanks. Anything else?"),
  ];
}

function blockTypes(request: Record<string, any>): string[] {
  return request.messages.flatMap((message: any) =>
    typeof message.content === "string"
      ? ["text"]
      : message.content.map((block: any) => block.type),
  );
}

describe("an OpenRouter history sent to a native Anthropic model", () => {
  it.each([
    ["batch", false],
    ["streamed", true],
  ])("converts without throwing (%s)", async (_label, streaming) => {
    const fake = fakeAnthropic({ streaming });

    const reply = await fake.model.invoke(openRouterHistory());

    expect(reply.text).toBe("done");
    const [request] = fake.requests;
    for (const type of blockTypes(request)) {
      expect(MESSAGES_API_BLOCKS).toContain(type);
    }
    expect(request.system).toEqual(expect.anything());
  });

  it("keeps the tool call paired with its result", async () => {
    const fake = fakeAnthropic();
    await fake.model.invoke(openRouterHistory());
    const blocks = fake.requests[0].messages.flatMap((message: any) =>
      Array.isArray(message.content) ? message.content : [],
    );
    expect(blocks).toContainEqual(
      expect.objectContaining({
        type: "tool_use",
        id: "call_abc123",
        name: "read_file",
        input: { file_path: "/notes.txt" },
      }),
    );
    expect(blocks).toContainEqual(
      expect.objectContaining({ type: "tool_result", tool_use_id: "call_abc123" }),
    );
  });

  it("sends no thinking block carried over from another route", async () => {
    const fake = fakeAnthropic();
    await fake.model.invoke(openRouterHistory());
    expect(JSON.stringify(fake.requests[0])).not.toContain("sig-from-another-route");
  });
});
