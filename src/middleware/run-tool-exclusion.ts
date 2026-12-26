/**
 * Per-run tool exclusion.
 *
 * A host can turn tools off for one run by naming them in
 * `config.configurable.excluded_tools` (`docs/HOST_CONTRACT.md` §7): the
 * same agent may be allowed to run commands for one person and not for
 * another. Two middlewares act on the list:
 *
 * - {@link createRunToolExclusionMiddleware} takes the named tools out of
 *   every model request and refuses a call to one anyway. It goes last, so it
 *   also catches tools another middleware added. A sub-agent's run carries
 *   its parent's `configurable`, so the list holds there too.
 * - {@link createRunToolNoteMiddleware} tells the model which tools are off,
 *   as a host note (`utils/host-notes.ts`), so it can say what it could not do
 *   instead of guessing why a tool is missing. It never touches the system
 *   prompt.
 *
 * A tool that runs code can still do what another tool does (read a file,
 * reach the web), so a host that means to stop those has to name the
 * code-running tools as well.
 */
import { createMiddleware, ToolMessage, type AgentMiddleware } from "langchain";
import { HumanMessage } from "@langchain/core/messages";
import { wrapHostContext } from "../utils/host-context.js";
import {
  HostNotesStateSchema,
  insertHostNotes,
  recordHostNote,
  type HostNotesState,
} from "../utils/host-notes.js";
import { isToolExcluded } from "./tool_exclusion.js";

export const RUN_TOOL_EXCLUSION_MIDDLEWARE_NAME = "_RunToolExclusionMiddleware";
export const RUN_TOOL_NOTE_MIDDLEWARE_NAME = "runToolNoteMiddleware";

/** The note once a later run has every tool again. */
export const ALL_TOOLS_NOTE =
  "No tool is turned off for this run. This replaces any earlier note about tools being off.";

/** The tools this run may not use, sorted. Anything but a list of names reads as none. */
export function excludedToolsOf(configurable: unknown): string[] {
  const names = (configurable as { excluded_tools?: unknown } | undefined)
    ?.excluded_tools;
  if (!Array.isArray(names)) return [];
  return [
    ...new Set(
      names.filter((n): n is string => typeof n === "string" && n !== ""),
    ),
  ].sort();
}

/** The note's body for a run with `names` turned off. */
export function formatRunToolNote(names: readonly string[]): string {
  return (
    `Turned off for this run: ${names.join(", ")}. ` +
    "The host decides this for each run, from who the reply is for. " +
    "Help with what you can without these tools, and when a part of the request needs one, say plainly that you could not do that part here. " +
    "Do not look for a way around it. A later note about tools replaces this one."
  );
}

/** A tool note as the tagged message the model is sent. */
export function runToolNoteMessage(body: string): HumanMessage {
  return new HumanMessage({
    content: wrapHostContext({ source: "host", kind: "tools" }, body),
  });
}

function toolNameOf(tool: unknown): string | undefined {
  const name = (tool as { name?: unknown } | null | undefined)?.name;
  return typeof name === "string" ? name : undefined;
}

/** Hide the run's excluded tools from the model and refuse calls to them. */
export function createRunToolExclusionMiddleware(): AgentMiddleware {
  return createMiddleware({
    name: RUN_TOOL_EXCLUSION_MIDDLEWARE_NAME,
    wrapModelCall(request, handler) {
      const excluded = new Set(excludedToolsOf(request.runtime?.configurable));
      if (excluded.size === 0) return handler(request);
      return handler({
        ...request,
        tools: request.tools?.filter((tool) => {
          const name = toolNameOf(tool);
          return name === undefined || !isToolExcluded(name, excluded);
        }),
      });
    },
    wrapToolCall(request, handler) {
      const { name, id } = request.toolCall;
      const excluded = new Set(excludedToolsOf(request.runtime?.configurable));
      if (!isToolExcluded(name, excluded)) return handler(request);
      return new ToolMessage({
        content: `Error: ${name} is turned off for this run. Carry on without it and say what you could not do.`,
        tool_call_id: id ?? "",
        name,
        status: "error",
      });
    },
  });
}

/** Tell the model which tools are off for this run, and when they are back. */
export function createRunToolNoteMiddleware(): AgentMiddleware {
  return createMiddleware({
    name: RUN_TOOL_NOTE_MIDDLEWARE_NAME,
    stateSchema: HostNotesStateSchema,
    beforeModel: (state, runtime) => {
      const names = excludedToolsOf(
        (runtime as { configurable?: unknown } | undefined)?.configurable,
      );
      const current = state as unknown as HostNotesState;
      // Nothing off now and nothing said before: stay silent.
      if (
        names.length === 0 &&
        !(current.hostNotes ?? []).some((note) => note.kind === "tools")
      ) {
        return undefined;
      }
      const hostNotes = recordHostNote(
        current,
        "tools",
        names.length > 0 ? formatRunToolNote(names) : ALL_TOOLS_NOTE,
      );
      return hostNotes ? { hostNotes } : undefined;
    },
    wrapModelCall: async (request, handler) => {
      const { hostNotes } = (request.state ?? {}) as Partial<HostNotesState>;
      const messages = insertHostNotes(
        request.messages,
        hostNotes,
        "tools",
        runToolNoteMessage,
      );
      return handler(
        messages === request.messages ? request : { ...request, messages },
      );
    },
  });
}
