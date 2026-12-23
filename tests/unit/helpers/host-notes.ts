/**
 * Runs one model call through a middleware that records host notes: its
 * `beforeModel` against the state, then its `wrapModelCall` with what that
 * wrote. Returns the request the model would get and the state to carry on
 * from.
 */

import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { AgentMiddleware } from "langchain";
import type { HostNotesState } from "../../../src/utils/host-notes.js";

export async function sendThrough(
  middleware: AgentMiddleware,
  before: HostNotesState,
  systemPrompt = "Static system prompt.",
): Promise<{
  messages: BaseMessage[];
  systemPrompt?: string;
  state: HostNotesState;
}> {
  const update = await (middleware.beforeModel as any)(before, {});
  const state: HostNotesState = { ...before, ...(update ?? {}) };
  let seen: { messages: BaseMessage[]; systemPrompt?: string } = { messages: [] };
  await middleware.wrapModelCall!(
    { messages: state.messages, systemPrompt, state } as any,
    (async (request: typeof seen) => {
      seen = request;
      return new AIMessage("ok");
    }) as any,
  );
  return { messages: seen.messages, systemPrompt: seen.systemPrompt, state };
}
