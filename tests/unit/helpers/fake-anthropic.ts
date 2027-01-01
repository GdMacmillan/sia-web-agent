/**
 * A `ChatAnthropic` whose client is a fake: every request body is recorded
 * and answered with a canned message, batch or streamed, so a test sees the
 * exact payload the model would send and nothing reaches the network.
 */

import { ChatAnthropic } from "@langchain/anthropic";

export interface FakeAnthropicUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface FakeAnthropicReply {
  text?: string;
  /** A tool call after the text; on a request that is not streamed only. */
  toolUse?: { id: string; name: string; input: Record<string, unknown> };
  id?: string;
  model?: string;
  usage?: Partial<FakeAnthropicUsage>;
  /** What the API reports it changed in the request, e.g. dropped thinking. */
  inputTransformations?: Array<Record<string, unknown>>;
}

export interface FakeAnthropicOptions {
  model?: string;
  /** Replies in order; the last one repeats. */
  replies?: FakeAnthropicReply[];
  /** Thrown by every request instead of answering. */
  error?: unknown;
  streaming?: boolean;
}

export interface FakeAnthropic {
  model: ChatAnthropic;
  /** Every request body sent, as JSON would carry it. */
  requests: Array<Record<string, any>>;
}

function messageFor(
  reply: FakeAnthropicReply,
  request: Record<string, any>,
  index: number,
) {
  return {
    id: reply.id ?? `msg_test${index}`,
    type: "message",
    role: "assistant",
    model: reply.model ?? request.model,
    content: [
      { type: "text", text: reply.text ?? "done" },
      ...(reply.toolUse ? [{ type: "tool_use", ...reply.toolUse }] : []),
    ],
    stop_reason: reply.toolUse ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: 10,
      output_tokens: 2,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      ...reply.usage,
    },
    ...(reply.inputTransformations && {
      input_transformations: reply.inputTransformations,
    }),
  };
}

async function* streamOf(message: ReturnType<typeof messageFor>) {
  const { content, usage, ...rest } = message;
  yield {
    type: "message_start",
    message: { ...rest, content: [], usage: { ...usage, output_tokens: 1 } },
  };
  yield {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  };
  yield {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: (content[0] as { text: string }).text },
  };
  yield { type: "content_block_stop", index: 0 };
  yield {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: usage.output_tokens },
  };
  yield { type: "message_stop" };
}

export function fakeAnthropic(options: FakeAnthropicOptions = {}): FakeAnthropic {
  const requests: Array<Record<string, any>> = [];
  const replies = options.replies?.length ? options.replies : [{}];
  const create = async (request: Record<string, any>) => {
    requests.push(JSON.parse(JSON.stringify(request)));
    if (options.error !== undefined) throw options.error;
    const index = requests.length;
    const reply = replies[Math.min(index - 1, replies.length - 1)];
    const message = messageFor(reply, request, index);
    return request.stream ? streamOf(message) : message;
  };
  const client = { messages: { create }, beta: { messages: { create } } };
  const model = new ChatAnthropic({
    model: options.model ?? "claude-sonnet-5-5",
    apiKey: "test-key",
    streaming: options.streaming ?? false,
    maxRetries: 0,
    createClient: () => client as never,
  });
  return { model, requests };
}
