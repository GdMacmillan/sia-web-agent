/**
 * Host notes: context the harness adds to a conversation, kept where it was
 * first sent.
 *
 * Today's date and the host's reports about this process both change while a
 * conversation runs. Sending only the current value, at the end of every
 * request, would take the previous one out from between two messages the
 * model has already seen. That breaks two things that depend on a request
 * starting with the whole of the one before it: a provider's prompt cache,
 * and Claude's check that a thinking block still follows the conversation it
 * was produced in. So a note is recorded once, against the message it
 * followed, and put back in that same place on every later request. A new
 * value adds a note further down; it never replaces one above.
 *
 * The notes live in their own state field, `hostNotes`, not in `messages`:
 * nothing that reads the conversation (a client, a title, a summary) sees
 * them. The name has no leading underscore on purpose. Such a field is
 * private to the graph and would not survive a thread being restored from a
 * host's store.
 *
 * The field holds the last value written, so a writer returns the whole
 * list. Middleware hooks run one after another and each re-emits the state it
 * read, which would duplicate entries under an appending reducer.
 */

import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { z } from "zod/v3";

export type HostNoteKind = "date" | "situation" | "tools" | "budget";

/** One recorded note. */
export interface HostNote {
  /** Id of the message this note directly follows. */
  after: string;
  kind: HostNoteKind;
  /** The note's body, without its envelope. */
  text: string;
}

/**
 * State schema shared by every middleware that records notes. One object, so
 * each of them declares the same channel.
 */
export const HostNotesStateSchema = z.object({
  hostNotes: z
    .array(
      z.object({
        after: z.string(),
        kind: z.enum(["date", "situation", "tools", "budget"]),
        text: z.string(),
      }),
    )
    .optional(),
});

/** The part of graph state notes are kept in. */
export interface HostNotesState {
  messages: BaseMessage[];
  hostNotes?: HostNote[];
}

/**
 * The new list of notes when `text` has to be told to the model, or
 * `undefined` when there is nothing to store.
 *
 * Nothing is stored when the latest note of this kind that is still in the
 * conversation already says `text`. Notes whose message is gone (summarized
 * away) don't count, and are dropped from the list when it is written.
 */
export function recordHostNote(
  state: HostNotesState,
  kind: HostNoteKind,
  text: string,
): HostNote[] | undefined {
  const { messages } = state;
  const ids = new Set(messages.map((message) => message.id));
  const live = (state.hostNotes ?? []).filter((note) => ids.has(note.after));
  if (live.filter((note) => note.kind === kind).at(-1)?.text === text) {
    return undefined;
  }

  const last = messages.at(-1);
  if (!last?.id) return undefined;
  // Never between a tool call and its result.
  if (AIMessage.isInstance(last) && (last.tool_calls?.length ?? 0) > 0) {
    return undefined;
  }
  return [...live, { after: last.id, kind, text }];
}

/**
 * `messages` with each note of `kind` put back directly after the message it
 * was recorded against. A note whose message is not there is left out.
 * Returns the same array when there is nothing to insert.
 */
export function insertHostNotes(
  messages: BaseMessage[],
  notes: HostNote[] | undefined,
  kind: HostNoteKind,
  build: (text: string) => BaseMessage,
): BaseMessage[] {
  const byMessage = new Map<string, HostNote[]>();
  for (const note of notes ?? []) {
    if (note.kind !== kind) continue;
    byMessage.set(note.after, [...(byMessage.get(note.after) ?? []), note]);
  }
  if (byMessage.size === 0) return messages;
  return messages.flatMap((message) => [
    message,
    ...((message.id && byMessage.get(message.id)) || []).map((note) =>
      build(note.text),
    ),
  ]);
}
