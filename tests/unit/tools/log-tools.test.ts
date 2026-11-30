/**
 * The four log tools: each sends its own verb with the model's arguments
 * untouched, returns the host's text, and never throws.
 */
import { describe, it, expect } from "@jest/globals";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import type { DynamicStructuredTool } from "@langchain/core/tools";
import { createLogTools, LOGS_SCHEMA_HASH_UNCHECKED } from "../../../src/tools/log-tools.js";

const env = { SIA_DAEMON_URL: "http://127.0.0.1:7700", SIA_DAEMON_TOKEN: "tok" };

function host(answer: (body: Record<string, unknown>) => Response | Promise<Response>) {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    return answer(body);
  }) as unknown as typeof fetch;
  return { bodies, fetchImpl };
}

const reply = (text: string, isError = false) =>
  new Response(JSON.stringify({ version: 1, id: "x", ok: true, payload: { text, isError } }));

function tools(fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) {
  const made = createLogTools({ env, workspaceId: "ws-1", agentId: "agent-7", fetchImpl, ...extra });
  const byName = Object.fromEntries(made.map((t) => [t.name, t])) as Record<string, DynamicStructuredTool>;
  return { made, byName };
}

const CASES: Array<[string, string, Record<string, unknown>]> = [
  [
    "search_logs",
    "search",
    {
      since: "15m",
      until: "now",
      node_ids: "a,b",
      agent_ids: ["x"],
      level: "warn",
      sources: ["siad"],
      thread_id: "t",
      run_id: "r",
      event_name: "run.end",
      text: "boom",
      attrs: { k: 1 },
      query: "q",
      limit: "50",
      order: "asc",
      cursor: "c",
    },
  ],
  ["tail_logs", "tail", { after: "cur", level: "error", limit: 5 }],
  ["get_log_context", "context", { id: "abc", ts: "2026-01-01T00:00:00.000000Z", before: "3", after: 4 }],
  ["summarize_log_errors", "summarize", { since: "1d", limit: 10, cursor: "c" }],
];

describe("log tools", () => {
  it("are the operator's four, by name", () => {
    const { made } = tools(fetch);
    expect(made.map((t) => t.name)).toEqual([
      "search_logs",
      "tail_logs",
      "get_log_context",
      "summarize_log_errors",
    ]);
  });

  it.each(CASES)("%s sends verb %s with its arguments untouched", async (name, verb, args) => {
    const { bodies, fetchImpl } = host(() => reply("RESULT"));
    const { byName } = tools(fetchImpl);
    const out = await byName[name].invoke(args);

    expect(out).toBe("RESULT");
    expect(bodies[0]).toMatchObject({
      service: "logs",
      serviceVersion: "v1",
      verb,
      workspaceId: "ws-1",
      schemaHash: LOGS_SCHEMA_HASH_UNCHECKED,
      payload: args,
    });
    expect(bodies[0]).not.toHaveProperty("verbHash");
  });

  it("drops keys the model left out and nothing else", async () => {
    const { bodies, fetchImpl } = host(() => reply("[]"));
    const { byName } = tools(fetchImpl);
    await byName.search_logs.invoke({ text: "x", limit: undefined });
    expect(bodies[0].payload).toEqual({ text: "x" });
  });

  it("returns the text whether or not the host marks it an error", async () => {
    const bad = host(() => reply('{"error":"Invalid parameters"}', true));
    const { byName } = tools(bad.fetchImpl);
    expect(await byName.search_logs.invoke({ limit: 9999 })).toBe('{"error":"Invalid parameters"}');
  });

  it("turns a thrown call into a sentence", async () => {
    const fetchImpl = (async () => {
      throw new Error("connect refused");
    }) as unknown as typeof fetch;
    const { made } = tools(fetchImpl);
    for (const tool of made) {
      const out = await tool.invoke(tool.name === "get_log_context" ? { id: "a" } : {});
      expect(out).toMatch(/^Logs could not be read right now: /);
      expect(out).toContain("connect refused");
    }
  });

  it("turns a 403 into a sentence about the host needing an update", async () => {
    const { fetchImpl } = host(() => new Response("service not allowed", { status: 403 }));
    const { byName } = tools(fetchImpl);
    const out = await byName.tail_logs.invoke({});
    expect(out).toMatch(/does not offer log reading yet/);
    expect(out).toMatch(/needs an update/);
    expect(out).not.toMatch(/403/);
  });

  it("answers plainly with no host token", async () => {
    const { bodies, fetchImpl } = host(() => reply("x"));
    const { byName } = tools(fetchImpl, { env: {} });
    const out = await byName.search_logs.invoke({});
    expect(out).toMatch(/no host token/);
    expect(bodies).toHaveLength(0);
  });

  it("answers plainly with no workspace id", async () => {
    const { bodies, fetchImpl } = host(() => reply("x"));
    const { byName } = tools(fetchImpl, { workspaceId: "" });
    expect(await byName.search_logs.invoke({})).toMatch(/no workspace id/);
    expect(bodies).toHaveLength(0);
  });

  it("answers plainly when the host never answers", async () => {
    const fetchImpl = (() => new Promise(() => undefined)) as unknown as typeof fetch;
    const { byName } = tools(fetchImpl, { deadlineMs: 20 });
    expect(await byName.search_logs.invoke({})).toMatch(/no answer within 20 ms/);
  });

  it("tells the model its own agent id", () => {
    const { byName } = tools(fetch);
    expect(JSON.stringify(toJsonSchema(byName.search_logs.schema as never))).toContain(
      'You are \\"agent-7\\"',
    );
  });

  it("have schemas that convert and leave every field optional but id", () => {
    const { made } = tools(fetch);
    for (const tool of made) {
      const schema = toJsonSchema(tool.schema as never) as { required?: string[] };
      expect(schema.required ?? []).toEqual(tool.name === "get_log_context" ? ["id"] : []);
    }
  });
});
