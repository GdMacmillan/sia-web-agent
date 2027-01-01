/** Conversations long enough to be shortened, for tests. */

import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";

/** About 1,000 tokens by the usual estimate of four characters each. */
const RESULT_CHARS = 4_000;

/** One step of work: a tool call and its result, `n` in every id and text. */
export function step(n: number, chars = RESULT_CHARS): BaseMessage[] {
  const head = `result ${n}: `;
  return [
    new AIMessage({
      id: `ai-${n}`,
      content: "",
      tool_calls: [{ id: `call_${n}`, name: "read_file", args: { path: `/f${n}` } }],
    }),
    new ToolMessage({
      id: `tool-${n}`,
      name: "read_file",
      tool_call_id: `call_${n}`,
      content: head + "x".repeat(chars - head.length),
    }),
  ];
}

export const steps = (from: number, to: number, chars?: number): BaseMessage[] =>
  Array.from({ length: to - from + 1 }, (_, i) => step(from + i, chars)).flat();

export const person = (id: string, content: string): BaseMessage =>
  new HumanMessage({ id, content });

export const briefing = (id: string, content: string): BaseMessage =>
  new SystemMessage({ id, content });

/** The same conversation, its newest reply reporting a request of `inputTokens`. */
export function withReportedLength(
  messages: BaseMessage[],
  inputTokens: number,
  outputTokens = 100,
): BaseMessage[] {
  const last = messages.findLast((m) => AIMessage.isInstance(m)) as AIMessage;
  last.usage_metadata = {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
  };
  return messages;
}
