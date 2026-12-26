/**
 * Per-run tool exclusion, end to end through createDeepAgent.
 *
 * Drives the assembled agent with a recording chat model: the tools a run
 * names in `configurable.excluded_tools` must not be offered, a call to one
 * must be refused without running, both must hold inside a sub-agent, and the
 * model must be told, in a note that stays where it was first sent.
 */
import { describe, it, expect, beforeAll, afterAll, jest } from "@jest/globals";

// The summarization model is constructed from the provider config at
// assembly time; stub the client so no key is needed.
jest.mock("@langchain/openrouter", () => ({
  ChatOpenRouter: class {
    constructor(_options: unknown) {}
  },
}));

import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { ChatResult } from "@langchain/core/outputs";
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { z } from "zod";
import { createDeepAgent } from "../../../src/agent.js";
import { resetConfig } from "../../../src/config/index.js";
import { getProjectRoot } from "../../../src/utils/path-utils.js";
import {
  ALL_TOOLS_NOTE,
  excludedToolsOf,
  formatRunToolNote,
} from "../../../src/middleware/run-tool-exclusion.js";

const TOOLS_TAG = '<host-context source="host" kind="tools">';

interface Call {
  tools: string[];
  messages: BaseMessage[];
}

/** Records the messages and the bound tool names of every request. */
class RecordingChatModel extends BaseChatModel {
  constructor(
    private readonly script: AIMessage[],
    readonly calls: Call[] = [],
    private readonly bound: string[] = [],
    private readonly cursor = { turn: 0 },
  ) {
    super({});
  }

  _llmType(): string {
    return "recording";
  }

  bindTools(tools: unknown[]): this {
    const names = tools.map(
      (t) =>
        (t as { name?: string }).name ??
        (t as { function?: { name?: string } }).function?.name ??
        "",
    );
    return new RecordingChatModel(
      this.script,
      this.calls,
      names,
      this.cursor,
    ) as this;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.calls.push({ tools: this.bound, messages });
    const message =
      this.script[Math.min(this.cursor.turn++, this.script.length - 1)];
    return { generations: [{ text: message.text, message }] };
  }
}

const ENV = {
  KNOWLEDGE_FORMATION_ENABLED: "false",
  OUTCOME_TRACKING_ENABLED: "false",
  MEMORY_AUGMENTATION_ENABLED: "false",
};
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const [key, value] of Object.entries(ENV)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  resetConfig();
});
afterAll(() => {
  for (const key of Object.keys(ENV)) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  resetConfig();
});

const callTool = (id: string, name: string, args: Record<string, unknown>) =>
  new AIMessage({ content: "", tool_calls: [{ id, name, args }] });

async function build(script: AIMessage[]) {
  const ran = jest.fn(async () => "ran");
  const model = new RecordingChatModel(script);
  const agent = await createDeepAgent({
    model: model as any,
    tools: [
      new DynamicStructuredTool({
        name: "bash",
        description: "run a command",
        schema: z.object({ command: z.string() }),
        func: ran,
      }) as any,
    ],
    projectRoot: getProjectRoot(),
    checkpointer: new MemorySaver(),
  });
  const run = (text: string, configurable: Record<string, unknown> = {}) =>
    agent.invoke({ messages: [new HumanMessage(text)] } as any, {
      configurable: { thread_id: "t", ...configurable },
    }) as unknown as Promise<{ messages: BaseMessage[] }>;
  return { model, ran, run };
}

const notes = (call: Call) =>
  call.messages.filter((m) => m.text.startsWith(TOOLS_TAG)).map((m) => m.text);

describe("excludedToolsOf", () => {
  it("reads a list of names, sorted and without repeats", () => {
    expect(excludedToolsOf({ excluded_tools: ["eval", "bash", "bash"] })).toEqual([
      "bash",
      "eval",
    ]);
  });

  it.each([
    [undefined],
    [{}],
    [{ excluded_tools: "bash" }],
    [{ excluded_tools: [1, null, ""] }],
  ])("reads %j as nothing excluded", (configurable) => {
    expect(excludedToolsOf(configurable)).toEqual([]);
  });
});

describe("a run with tools turned off", () => {
  it("changes nothing when the run names none", async () => {
    const { model, ran, run } = await build([
      callTool("c1", "bash", { command: "ls" }),
      new AIMessage("done"),
    ]);
    await run("go");
    expect(model.calls[0].tools).toEqual(
      expect.arrayContaining(["bash", "write_file", "execute_code"]),
    );
    expect(notes(model.calls[0])).toEqual([]);
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it("hides the tools, a middleware's own included, and refuses a call", async () => {
    const { model, ran, run } = await build([
      callTool("c1", "bash", { command: "ls" }),
      new AIMessage("done"),
    ]);
    const state = await run("go", { excluded_tools: ["bash", "execute_code"] });

    for (const call of model.calls) {
      expect(call.tools).not.toContain("bash");
      expect(call.tools).not.toContain("execute_code");
      expect(call.tools).toContain("read_file");
    }
    expect(ran).not.toHaveBeenCalled();
    const refusal = state.messages.find((m) => ToolMessage.isInstance(m));
    expect((refusal as ToolMessage).status).toBe("error");
    expect(refusal!.text).toContain("bash is turned off for this run");
  });

  it("holds inside a sub-agent", async () => {
    const { model, ran, run } = await build([
      callTool("c1", "task", {
        description: "run ls",
        subagent_type: "general-purpose",
      }),
      callTool("c2", "bash", { command: "ls" }),
      new AIMessage("sub-agent done"),
      new AIMessage("done"),
    ]);
    await run("go", { excluded_tools: ["bash"] });

    expect(model.calls).toHaveLength(4);
    const [, sub, subAfter] = model.calls;
    // The sub-agent has no `task` tool: this is how its calls are told apart.
    expect(sub.tools).not.toContain("task");
    expect(sub.tools).toContain("read_file");
    expect(sub.tools).not.toContain("bash");
    expect(notes(sub)).toHaveLength(1);
    expect(subAfter.messages.some((m) => m.text.includes("turned off for this run. Carry on"))).toBe(true);
    expect(ran).not.toHaveBeenCalled();
  });

  it("tells the model once, keeps the note in place, and says when tools are back", async () => {
    const { model, run } = await build([new AIMessage("ok")]);
    const off = { excluded_tools: ["bash"] };
    await run("one", off);
    await run("two", off);
    await run("three");
    await run("four");

    const [first, second, third, fourth] = model.calls;
    expect(notes(first)).toHaveLength(1);
    expect(notes(first)[0]).toContain(formatRunToolNote(["bash"]));
    expect(notes(second)).toEqual(notes(first));
    expect(notes(third)).toHaveLength(2);
    expect(notes(third)[1]).toContain(ALL_TOOLS_NOTE);
    expect(notes(fourth)).toEqual(notes(third));
    expect(third.tools).toContain("bash");

    // Each request starts with the whole of the one before it.
    const bytes = (call: Call) =>
      call.messages.map((m) => JSON.stringify([m.getType(), m.content]));
    for (const [before, after] of [
      [first, second],
      [second, third],
      [third, fourth],
    ]) {
      expect(bytes(after).slice(0, before.messages.length)).toEqual(
        bytes(before),
      );
    }
  });
});
