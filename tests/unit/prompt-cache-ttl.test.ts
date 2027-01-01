/**
 * The prompt cache lifetime, end to end through createDeepAgent.
 *
 * `PROMPT_CACHE_TTL` applies to the whole agent: every breakpoint of every
 * request, the main agent's and a sub-agent's, asks for the same lifetime.
 * They must agree, because the Messages API refuses a request whose
 * request-level breakpoint and last block ask for different ones.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";

// The summarization model is constructed from the provider config at
// assembly time; stub the client so no key is needed.
jest.mock("@langchain/openrouter", () => ({
  ChatOpenRouter: class {
    constructor(_options: unknown) {}
  },
}));

import { HumanMessage } from "@langchain/core/messages";
import { createDeepAgent } from "../../src/agent.js";
import { resetConfig } from "../../src/config/index.js";
import { getProjectRoot } from "../../src/utils/path-utils.js";
import { fakeAnthropic } from "./helpers/fake-anthropic.js";

const QUESTION = "how many files?";
const SUBAGENT_TASK = "count the files";
const savedEnv = process.env;

/** Every `cache_control` value anywhere in a request body. */
function cacheControls(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value.flatMap(cacheControls);
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]) =>
    key === "cache_control"
      ? [inner as Record<string, unknown>]
      : cacheControls(inner),
  );
}

/** One run in which the main agent hands a task to a sub-agent. */
async function requestsOfOneRun(): Promise<Array<Record<string, any>>> {
  const { model, requests } = fakeAnthropic({
    replies: [
      {
        toolUse: {
          id: "toolu_1",
          name: "task",
          input: { description: SUBAGENT_TASK, subagent_type: "general-purpose" },
        },
      },
      { text: "three files" },
      { text: "done" },
    ],
  });
  const agent = await createDeepAgent({
    model: model as any,
    tools: [],
    projectRoot: getProjectRoot(),
  });
  await agent.invoke({ messages: [new HumanMessage(QUESTION)] } as any);
  return requests;
}

beforeEach(() => {
  process.env = {
    ...savedEnv,
    KNOWLEDGE_FORMATION_ENABLED: "false",
    OUTCOME_TRACKING_ENABLED: "false",
    MEMORY_AUGMENTATION_ENABLED: "false",
  };
  delete process.env.PROMPT_CACHE_TTL;
  resetConfig();
});

afterEach(() => {
  process.env = savedEnv;
  resetConfig();
});

describe("PROMPT_CACHE_TTL across the assembled agent", () => {
  it("puts one hour on every breakpoint of the main agent and a sub-agent", async () => {
    process.env.PROMPT_CACHE_TTL = "1h";
    resetConfig();

    const requests = await requestsOfOneRun();

    expect(requests).toHaveLength(3);
    // The middle one is the sub-agent's: its own task, not the question asked.
    const middle = JSON.stringify(requests[1].messages);
    expect(middle).toContain(SUBAGENT_TASK);
    expect(middle).not.toContain(QUESTION);
    for (const request of requests) {
      const controls = cacheControls(request);
      expect(controls.length).toBeGreaterThanOrEqual(2);
      expect(new Set(controls.map((control) => control.ttl))).toEqual(
        new Set(["1h"]),
      );
    }
  });

  it("asks for one hour nowhere by default", async () => {
    const requests = await requestsOfOneRun();

    expect(requests).toHaveLength(3);
    for (const request of requests) {
      const controls = cacheControls(request);
      expect(controls.length).toBeGreaterThanOrEqual(2);
      expect(controls.map((control) => control.ttl)).not.toContain("1h");
    }
  });
});
