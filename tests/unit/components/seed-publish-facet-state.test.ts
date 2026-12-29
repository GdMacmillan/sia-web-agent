/**
 * The seed `publish-facet-state` component: the one tool it offers, how each
 * refusal reads, the size cap, the one-line result, the advertised schema,
 * the refusal inside a task (proved with the real task tool), and its
 * contract passing on the shipped version.
 */
import { describe, it, expect, afterEach } from "@jest/globals";
import { readFileSync } from "node:fs";
import path from "node:path";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import type { BaseMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { ChatResult } from "@langchain/core/outputs";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import { createAgent } from "langchain";

import { runComponentContract } from "../../../src/components/contract.js";
import type { ComponentManifest } from "../../../src/components/manifest.js";
import { _resetComponentsForTests } from "../../../src/components/registry.js";
import {
  buildComponentDeps,
  buildInternals,
} from "../../../src/components/sdk.js";
import publishFacetState from "../../../src/components/seed/publish-facet-state/entry.js";
import { createSubAgentMiddleware } from "../../../src/middleware/subagents.js";
import { getProjectRoot } from "../../../src/utils/path-utils.js";
import { plainImport } from "./fixtures.js";

const repoRoot = getProjectRoot();
const VERSION = "0.1.0";
const versionDir = path.join(
  repoRoot,
  "components",
  "publish-facet-state",
  ".versions",
  VERSION,
);
const manifest = JSON.parse(
  readFileSync(path.join(versionDir, "component.json"), "utf-8"),
) as ComponentManifest;

const FACET = "facet-dependabot-triage";

type ToolLike = {
  name: string;
  description: string;
  schema: unknown;
  invoke: (args: unknown, config?: unknown) => Promise<unknown>;
};

const load = (): ToolLike[] =>
  publishFacetState(
    buildComponentDeps({
      manifest,
      componentDir: versionDir,
      config: { agentId: "a", agentName: "A", projectRoot: repoRoot },
      services: {},
      internals: buildInternals(),
    }),
  ) as unknown as ToolLike[];

const publish = (args: Record<string, unknown>): Promise<string> =>
  load()[0].invoke(args) as Promise<string>;

function decision(over: Record<string, unknown> = {}) {
  return {
    id: "bump-react",
    item: "Bump react to 19.1",
    proposal: "Merge it: tests pass and the changelog is small.",
    answers: [
      { id: "merge", label: "Merge" },
      { id: "close", label: "Close" },
    ],
    ...over,
  };
}

describe("seed publish-facet-state component", () => {
  afterEach(() => {
    _resetComponentsForTests();
  });

  it("offers exactly publish_facet_state, with no provider or key", () => {
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.LLM_PROVIDER;
    expect(load().map((entry) => entry.name)).toEqual(["publish_facet_state"]);
    process.env.LLM_PROVIDER = "anthropic";
    expect(load().map((entry) => entry.name)).toEqual(["publish_facet_state"]);
    delete process.env.LLM_PROVIDER;
  });

  describe("a record that is accepted", () => {
    it("answers in one line with the count and the size rounded up", async () => {
      const result = await publish({
        facet: FACET,
        record: {
          decisions: [
            decision(),
            decision({ id: "bump-next", taken: "merge" }),
            decision({ id: "bump-zod" }),
          ],
        },
      });
      expect(result).toBe(`Published to ${FACET} (3 decisions, 1 KB)`);
      expect(result).not.toContain("\n");
    });

    it("says decision, not decisions, for one", async () => {
      expect(
        await publish({ facet: FACET, record: { decisions: [decision()] } }),
      ).toBe(`Published to ${FACET} (1 decision, 1 KB)`);
    });

    it("rounds the size up and counts zero without a list", async () => {
      const record = { note: "x".repeat(2000) };
      expect(await publish({ facet: FACET, record })).toBe(
        `Published to ${FACET} (0 decisions, 2 KB)`,
      );
    });

    it("keeps other fields the page ignores", async () => {
      expect(
        await publish({ facet: FACET, record: { summary: "ok" } }),
      ).toMatch(/^Published to /);
    });

    it("parses a record sent as a JSON string", async () => {
      const record = JSON.stringify({ decisions: [decision()] });
      expect(await publish({ facet: FACET, record })).toBe(
        `Published to ${FACET} (1 decision, 1 KB)`,
      );
    });
  });

  describe("a record that is refused", () => {
    const refused = async (
      record: unknown,
      expected: string | RegExp,
      facet = FACET,
    ) => {
      const result = await publish({ facet, record: record as never });
      expect(result.startsWith("Not published: ")).toBe(true);
      if (typeof expected === "string") expect(result).toContain(expected);
      else expect(result).toMatch(expected);
    };

    it.each([
      "Facet-x",
      "facet-",
      "dependabot",
      `facet-${"a".repeat(41)}`,
      "facet-A",
    ])("refuses the name %p", async (facet) => {
      await refused({}, "facet name", facet);
    });

    it("refuses a string that is not JSON", async () => {
      await refused("{nope", "The record is not valid JSON.");
    });

    it.each(['"text"', "[1,2]", "null", "7"])(
      "refuses JSON that is not an object: %s",
      async (text) => {
        await refused(text, "The record is not an object.");
      },
    );

    it("refuses a string over the size cap before parsing it", async () => {
      await refused("x".repeat(48 * 1024 + 1), "larger than 48 KB");
    });

    it("refuses an object over the size cap", async () => {
      await refused({ note: "x".repeat(48 * 1024) }, "larger than 48 KB");
    });

    it("refuses decisions that are not a list", async () => {
      await refused({ decisions: {} }, "The decisions are not a list.");
    });

    it("refuses more than 20 decisions", async () => {
      const decisions = Array.from({ length: 21 }, (_, i) =>
        decision({ id: `d-${i}` }),
      );
      await refused(
        { decisions },
        "The record has 21 decisions; the most is 20.",
      );
    });

    it("accepts exactly 20 decisions", async () => {
      const decisions = Array.from({ length: 20 }, (_, i) =>
        decision({ id: `d-${i}` }),
      );
      expect(await publish({ facet: FACET, record: { decisions } })).toMatch(
        /^Published/,
      );
    });

    it("refuses a decision that is not an object", async () => {
      await refused({ decisions: ["a"] }, "Decision 1 is not an object.");
    });

    it.each(["Bad Id", "", "A", "x".repeat(65), 4])(
      "refuses the decision id %p",
      async (id) => {
        await refused(
          { decisions: [decision({ id })] },
          "Decision 1 has an id that is not 1 to 64",
        );
      },
    );

    it("refuses duplicate decision ids", async () => {
      await refused(
        { decisions: [decision(), decision()] },
        'Two decisions share the id "bump-react".',
      );
    });

    it("refuses an item that is blank, long or not text", async () => {
      await refused(
        { decisions: [decision({ item: "  " })] },
        "item must be some text.",
      );
      await refused(
        { decisions: [decision({ item: 3 })] },
        "item must be some text.",
      );
      await refused(
        { decisions: [decision({ item: "x".repeat(121) })] },
        "item is 121 characters; the most is 120.",
      );
    });

    it("refuses a proposal that is blank or long", async () => {
      await refused(
        { decisions: [decision({ proposal: "" })] },
        "proposal must be some text.",
      );
      await refused(
        { decisions: [decision({ proposal: "x".repeat(281) })] },
        "proposal is 281 characters; the most is 280.",
      );
    });

    it("refuses any other number of answers than 2 or 3", async () => {
      await refused(
        { decisions: [decision({ answers: [{ id: "a", label: "A" }] })] },
        'Decision "bump-react" has 1 answer; it needs 2 or 3.',
      );
      await refused(
        { decisions: [decision({ answers: "x" })] },
        'Decision "bump-react" has no answers; it needs 2 or 3.',
      );
      await refused(
        {
          decisions: [
            decision({
              answers: ["a", "b", "c", "d"].map((id) => ({ id, label: id })),
            }),
          ],
        },
        "has 4 answers; it needs 2 or 3.",
      );
    });

    it("refuses an answer that is not an object, or has a bad or repeated id", async () => {
      await refused(
        { decisions: [decision({ answers: ["a", "b"] })] },
        "has an answer that is not an object.",
      );
      await refused(
        {
          decisions: [
            decision({
              answers: [
                { id: "Bad", label: "A" },
                { id: "b", label: "B" },
              ],
            }),
          ],
        },
        "has an answer id that is not 1 to 32",
      );
      await refused(
        {
          decisions: [
            decision({
              answers: [
                { id: "a", label: "A" },
                { id: "a", label: "B" },
              ],
            }),
          ],
        },
        'two answers with the id "a".',
      );
    });

    it("refuses a label that is blank or longer than 40", async () => {
      await refused(
        {
          decisions: [
            decision({
              answers: [
                { id: "a", label: " " },
                { id: "b", label: "B" },
              ],
            }),
          ],
        },
        'An answer label on "bump-react" must be some text.',
      );
      await refused(
        {
          decisions: [
            decision({
              answers: [
                { id: "a", label: "x".repeat(41) },
                { id: "b", label: "B" },
              ],
            }),
          ],
        },
        "label on",
      );
    });

    it("refuses taken when it is not one of the answers", async () => {
      await refused(
        { decisions: [decision({ taken: "other" })] },
        "says it took an answer it does not offer.",
      );
      await refused(
        { decisions: [decision({ taken: 3 })] },
        "says it took an answer it does not offer.",
      );
    });

    describe("control characters", () => {
      const bad = [
        "a\nb",
        "a\rb",
        "a\tb",
        "a\u0000b",
        "a\u001fb",
        "a\u007fb",
        "a\u0080b",
        "a\u0085b",
        "a\u009fb",
        "a\u2028b",
        "a\u2029b",
        "a\u061cb",
        "a\u200eb",
        "a\u200fb",
        "a\u202ab",
        "a\u202eb",
        "a\u2066b",
        "a\u2069b",
      ];
      // Just outside each range: these stay allowed.
      const fine = [
        "a b",
        "a\u00a0b",
        "a\u061bb",
        "a\u061db",
        "a\u200db",
        "a\u2010b",
        "a\u2027b",
        "a\u202fb",
        "a\u2065b",
        "a\u206ab",
        "a\u00e9b",
      ];

      it.each(fine)("allows %j in an item, a proposal and a label", async (text) => {
        const out = await publish({
          facet: FACET,
          record: {
            decisions: [
              decision({
                item: text,
                proposal: text,
                answers: [
                  { id: "a", label: text },
                  { id: "b", label: "B" },
                ],
              }),
            ],
          },
        });
        expect(out.startsWith("Published to ")).toBe(true);
      });

      it.each(bad)("refuses %j in an item", async (item) => {
        await refused(
          { decisions: [decision({ item })] },
          "item has a line break, control character or text-direction mark.",
        );
      });

      it.each(bad)("refuses %j in a proposal", async (proposal) => {
        await refused(
          { decisions: [decision({ proposal })] },
          "proposal has a line break, control character or text-direction mark.",
        );
      });

      it.each(bad)("refuses %j in a label", async (label) => {
        await refused(
          {
            decisions: [
              decision({
                answers: [
                  { id: "a", label },
                  { id: "b", label: "B" },
                ],
              }),
            ],
          },
          "label on",
        );
      });
    });

    it("never throws, whatever the record holds", async () => {
      const loop: Record<string, unknown> = {};
      loop.self = loop;
      await refused(loop, "The record can't be read as JSON.");
    });
  });

  describe("the advertised schema", () => {
    const schema = () =>
      toJsonSchema(load()[0].schema as never) as {
        required?: string[];
        properties: Record<string, any>;
      };

    it("requires both fields and carries no default", () => {
      const json = schema();
      expect(json.required?.sort()).toEqual(["facet", "record"]);
      expect(JSON.stringify(json)).not.toContain('"default"');
    });

    it("keeps the union of an object and a string for the record", () => {
      const record = schema().properties.record;
      const arms: any[] = record.anyOf ?? record.oneOf ?? [];
      expect(arms.map((arm) => arm.type).sort()).toEqual(["object", "string"]);
    });

    it("tells the agent how to use it", () => {
      const { description } = load()[0];
      expect(description).toMatch(/yourself, never inside a task/);
      expect(description).toMatch(/after each step/);
      expect(description).toMatch(/not after every call/);
      expect(description).toMatch(/small/);
      expect(description).toMatch(/stable id/);
      expect(description).toMatch(/taken/);
      expect(description).toMatch(/summarized/);
    });
  });

  describe("inside a task", () => {
    /** A model that follows the first human message, then reports what it saw. */
    class ScriptedModel extends BaseChatModel {
      _llmType() {
        return "scripted";
      }
      bindTools() {
        return this;
      }
      async _generate(messages: BaseMessage[]): Promise<ChatResult> {
        const last = messages[messages.length - 1];
        let reply: AIMessage;
        if (last instanceof ToolMessage) {
          reply = new AIMessage(`saw: ${String(last.content)}`);
        } else {
          const first = messages.find((m) => m instanceof HumanMessage);
          const brief = String(first?.content ?? "");
          const publishCall = {
            name: "publish_facet_state",
            args: { facet: FACET, record: { decisions: [decision()] } },
            id: `call_${brief}`,
          };
          reply = brief.startsWith("SUB")
            ? new AIMessage({ content: "", tool_calls: [publishCall] })
            : brief === "direct"
              ? new AIMessage({ content: "", tool_calls: [publishCall] })
              : new AIMessage({
                  content: "",
                  tool_calls: [
                    {
                      name: "task",
                      args: {
                        description: "SUB: publish it",
                        subagent_type: "general-purpose",
                      },
                      id: "call_task",
                    },
                  ],
                });
        }
        return {
          generations: [{ message: reply, text: String(reply.content) }],
        };
      }
    }

    const run = async (brief: string): Promise<string[]> => {
      const model = new ScriptedModel({});
      const tools = load() as never[];
      const agent = createAgent({
        model,
        tools,
        middleware: [
          createSubAgentMiddleware({
            defaultModel: model,
            defaultTools: tools,
            generalPurposeAgent: true,
          }),
        ],
      });
      const result = await agent.invoke({
        messages: [new HumanMessage(brief)],
      });
      return (result.messages as BaseMessage[])
        .filter((m) => m instanceof ToolMessage)
        .map((m) => String(m.content));
    };

    it("publishes when the main agent calls it", async () => {
      expect(await run("direct")).toEqual([
        `Published to ${FACET} (1 decision, 1 KB)`,
      ]);
    });

    it("refuses when a task's sub-agent calls it", async () => {
      const results = await run("main-task");
      expect(results).toHaveLength(1);
      expect(results[0]).toContain("saw: Not published: a task cannot publish");
      expect(results[0]).not.toContain("Published to");
    });

    it("treats a missing namespace as the main agent", async () => {
      const result = (await load()[0].invoke({
        facet: FACET,
        record: {},
      })) as string;
      expect(result).toMatch(/^Published to /);
    });

    it("reads the nested namespace from either place", async () => {
      const tool = load()[0];
      const args = { facet: FACET, record: {} };
      expect(
        await tool.invoke(args, {
          metadata: { langgraph_checkpoint_ns: "tools:a|tools:b" },
        }),
      ).toMatch(/^Not published: a task/);
      expect(
        await tool.invoke(args, {
          configurable: { checkpoint_ns: "tools:a|b" },
        }),
      ).toMatch(/^Not published: a task/);
      expect(
        await tool.invoke(args, {
          metadata: { langgraph_checkpoint_ns: "tools:a" },
        }),
      ).toMatch(/^Published to /);
    });
  });

  describe("the shipped version", () => {
    it("passes its own contract", async () => {
      const result = await runComponentContract("publish-facet-state", {
        importModule: plainImport,
        config: { agentId: "a", agentName: "A", projectRoot: repoRoot },
      });
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({ ok: true, version: VERSION });
    });

    it("is a seed tools component on the SDK minor with usage reporting", () => {
      expect(manifest.version).toBe(VERSION);
      expect(manifest.kind).toBe("tools");
      expect(manifest.sdk).toBe("^1.3.0");
      expect(manifest.lineage).toEqual({ producedBy: "seed" });
    });
  });
});
