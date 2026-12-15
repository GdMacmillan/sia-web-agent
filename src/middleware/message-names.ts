/**
 * Message names middleware.
 *
 * LangChain stamps every reply the agent produces with a speaker name (the
 * agent's name, "model" by default), and a caller may name the speaker of a
 * user message. Some providers do not keep that field as metadata: OpenRouter
 * prepends it to the content for non-OpenAI models, as `{name}: {content}`.
 * The model then reads every one of its own past turns as "model: ..." and
 * learns to start its replies the same way, so the label leaks into what it
 * writes.
 *
 * This middleware drops the name from every user, assistant and system
 * message on the outgoing request. A tool message keeps its name: it is the
 * tool's name, not a speaker. Who said what belongs in the content, where the
 * caller can write it explicitly.
 *
 * Request-only: the messages in graph state keep their names, and a message
 * without a name is passed on as the same object.
 */

import { createMiddleware, type AgentMiddleware } from "langchain";
import { ToolMessage, type BaseMessage } from "@langchain/core/messages";

export const STRIP_MESSAGE_NAMES_MIDDLEWARE_NAME = "stripMessageNamesMiddleware";

/**
 * A copy of `message` without a speaker name, or the message itself when it
 * has none or is a tool message. The copy keeps the original's class, so
 * `AIMessage.isInstance` and friends still recognise it, along with its
 * content, id and tool calls. The original is never changed.
 */
export function withoutName(message: BaseMessage): BaseMessage {
  if (ToolMessage.isInstance(message)) return message;
  if (message.name === undefined && message.lc_kwargs?.name === undefined) {
    return message;
  }
  const copy = Object.assign(
    Object.create(Object.getPrototypeOf(message)),
    message,
  ) as BaseMessage;
  copy.name = undefined;
  copy.lc_kwargs = { ...message.lc_kwargs, name: undefined };
  return copy;
}

/** Create the message names middleware. */
export function createStripMessageNamesMiddleware(): AgentMiddleware {
  return createMiddleware({
    name: STRIP_MESSAGE_NAMES_MIDDLEWARE_NAME,
    wrapModelCall: async (request, handler) => {
      const messages = request.messages.map(withoutName);
      if (messages.every((message, i) => message === request.messages[i])) {
        return handler(request);
      }
      return handler({ ...request, messages });
    },
  });
}
