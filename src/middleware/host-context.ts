/**
 * Host context middleware.
 *
 * Keeps the system prompt byte-stable across turns by moving everything that
 * changes out of it and into ordinary messages on the outgoing request:
 *
 * - Today's date is a note in the conversation: sent after the latest message
 *   when it is first needed, and kept in that place on every later request.
 *   A day rollover adds a second note further down and changes nothing above
 *   it, so each request starts with the whole of the one before (see
 *   `utils/host-notes.ts`).
 * - A system-role message found inside the conversation history (context the
 *   host wrote into state, such as a chat-room briefing) is re-sent as a
 *   tagged user-role context message in the same position. Mid-conversation
 *   system messages are not portable across providers, and the history is
 *   where changing context belongs.
 *
 * The conversation in graph state is never changed: the date is recorded in a
 * state field of its own, and the re-sent briefing exists only on the request.
 */

import { createMiddleware, type AgentMiddleware } from "langchain";
import {
  HumanMessage,
  SystemMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import { wrapHostContext } from "../utils/host-context.js";
import {
  HostNotesStateSchema,
  insertHostNotes,
  recordHostNote,
  type HostNotesState,
} from "../utils/host-notes.js";

export const HOST_CONTEXT_MIDDLEWARE_NAME = "hostContextMiddleware";

export interface HostContextMiddlewareOptions {
  /** Clock override for tests. Defaults to `() => new Date()`. */
  now?: () => Date;
}

/**
 * Format a date as `YYYY-MM-DD` in the process's local time zone — the
 * machine the agent runs on, which is where its user is.
 */
export function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** The body of a date note. An older one can sit above it, so it says which holds. */
export function formatDateNote(date: Date): string {
  return `Today's date: ${formatLocalDate(date)}. A later date note replaces this one.`;
}

/** A date note as the tagged message the model is sent. */
export function dateContextMessage(body: string): HumanMessage {
  return new HumanMessage({
    content: wrapHostContext({ source: "host", kind: "date" }, body),
  });
}

function rewrapSystemMessage(message: BaseMessage): BaseMessage {
  if (!SystemMessage.isInstance(message)) return message;
  return new HumanMessage({
    content: wrapHostContext(
      { source: "host", kind: "briefing" },
      message.text,
    ),
    ...(message.id ? { id: message.id } : {}),
  });
}

/**
 * Create the host context middleware.
 *
 * The date is read before each model call (not per run, and not in a shared
 * closure) so concurrent runs on one process can't observe each other's
 * value, and a run that spans midnight sees the new day on its next call.
 */
export function createHostContextMiddleware(
  options: HostContextMiddlewareOptions = {},
): AgentMiddleware {
  const now = options.now ?? (() => new Date());

  return createMiddleware({
    name: HOST_CONTEXT_MIDDLEWARE_NAME,
    stateSchema: HostNotesStateSchema,
    beforeModel: (state) => {
      const hostNotes = recordHostNote(
        state as unknown as HostNotesState,
        "date",
        formatDateNote(now()),
      );
      return hostNotes ? { hostNotes } : undefined;
    },
    wrapModelCall: async (request, handler) => {
      const { hostNotes } = (request.state ?? {}) as Partial<HostNotesState>;
      const messages = insertHostNotes(
        request.messages.map(rewrapSystemMessage),
        hostNotes,
        "date",
        dateContextMessage,
      );
      return handler({ ...request, messages });
    },
  });
}
