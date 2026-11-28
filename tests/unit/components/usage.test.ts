/**
 * `deps.usage`: what a report sends, what it refuses, and that it never
 * throws. The poster is injected, so nothing reaches a network.
 */
import { describe, it, expect, jest } from "@jest/globals";

import type { ComponentManifest } from "../../../src/components/manifest.js";
import {
  buildComponentDeps,
  buildInternals,
} from "../../../src/components/sdk.js";
import {
  MAX_REPORTED_COST_USD,
  checkUsageReport,
  createComponentUsage,
} from "../../../src/components/usage.js";

const gates = {
  eventsUrl: "http://127.0.0.1:9999/v1/agent/events/usage",
  localToken: "tok-123",
  agentId: "agent-abc",
  workspaceId: "ws-xyz",
  provider: "openrouter",
};

function setup(overrides: Record<string, unknown> = {}) {
  const httpPost = jest.fn<any>().mockResolvedValue(undefined);
  const warn = jest.fn();
  const usage = createComponentUsage({
    ...gates,
    ...overrides,
    httpPost,
    logger: { warn },
  });
  const sentBody = () =>
    (httpPost.mock.calls[0] as [string, Record<string, unknown>])[1];
  return { httpPost, warn, usage, sentBody };
}

const valid = { kind: "image", model: "a/image-model", costUsd: 0.04 };

describe("deps.usage.report", () => {
  it("sends the usage envelope with zero tokens, the kind and the cost", async () => {
    const { usage, httpPost, sentBody } = setup();
    const sent = await usage.report({ ...valid, threadId: "thread-1" });

    expect(sent).toBe(true);
    expect(httpPost).toHaveBeenCalledTimes(1);
    const [url, , headers, timeoutMs] = httpPost.mock.calls[0] as [
      string,
      unknown,
      Record<string, string>,
      number,
    ];
    expect(url).toBe(gates.eventsUrl);
    expect(headers.Authorization).toBe("Bearer tok-123");
    expect(timeoutMs).toBe(2000);
    const body = sentBody();
    expect(Object.keys(body)).toEqual([
      "agentId",
      "workspaceId",
      "timestamp",
      "provider",
      "model",
      "inputTokens",
      "outputTokens",
      "runId",
      "threadId",
      "kind",
      "reportedCostUsd",
    ]);
    expect(body).toMatchObject({
      agentId: "agent-abc",
      workspaceId: "ws-xyz",
      provider: "openrouter",
      model: "a/image-model",
      inputTokens: 0,
      outputTokens: 0,
      threadId: "thread-1",
      kind: "image",
      reportedCostUsd: 0.04,
    });
    expect(typeof body.timestamp).toBe("string");
    expect(typeof body.runId).toBe("string");
  });

  it("gives every report its own runId", async () => {
    const { usage, httpPost } = setup();
    await usage.report(valid);
    await usage.report(valid);
    const ids = httpPost.mock.calls.map(
      (call) => (call[1] as Record<string, unknown>).runId,
    );
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("trims the strings and leaves out an empty thread", async () => {
    const { usage, sentBody } = setup();
    await usage.report({
      kind: " image ",
      model: " a/image-model ",
      costUsd: 0,
      threadId: "  ",
    });
    const body = sentBody();
    expect(body.kind).toBe("image");
    expect(body.model).toBe("a/image-model");
    expect(body.reportedCostUsd).toBe(0);
    expect("threadId" in body).toBe(false);
  });

  it(`accepts a cost of exactly ${MAX_REPORTED_COST_USD}`, async () => {
    const { usage, httpPost } = setup();
    expect(await usage.report({ ...valid, costUsd: 1000 })).toBe(true);
    expect(httpPost).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no object", null],
    ["an array", []],
    ["an empty kind", { ...valid, kind: "" }],
    ["an uppercase kind", { ...valid, kind: "Image" }],
    ["a kind with a space", { ...valid, kind: "an image" }],
    ["a kind over 64 characters", { ...valid, kind: "a".repeat(65) }],
    ["a kind that is not a string", { ...valid, kind: 7 }],
    ["an empty model", { ...valid, model: "  " }],
    ["a model over 256 characters", { ...valid, model: "m".repeat(257) }],
    ["a negative cost", { ...valid, costUsd: -0.01 }],
    ["a cost over the ceiling", { ...valid, costUsd: 1000.01 }],
    ["a cost that is NaN", { ...valid, costUsd: Number.NaN }],
    ["an infinite cost", { ...valid, costUsd: Number.POSITIVE_INFINITY }],
    ["a cost given as a string", { ...valid, costUsd: "0.04" }],
    ["a missing cost", { kind: "image", model: "a/image-model" }],
    ["a thread that is not a string", { ...valid, threadId: 12 }],
  ])("drops %s with a warning and sends nothing", async (_label, input) => {
    const { usage, httpPost, warn } = setup();
    expect(await usage.report(input as never)).toBe(false);
    expect(httpPost).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the endpoint", { eventsUrl: undefined }],
    ["the token", { localToken: undefined }],
    ["the agent id", { agentId: undefined }],
    ["the workspace id", { workspaceId: undefined }],
  ])("does nothing without %s", async (_label, override) => {
    const { usage, httpPost, warn } = setup(override);
    expect(await usage.report(valid)).toBe(false);
    expect(httpPost).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("resolves false when sending fails, and never rejects", async () => {
    const { usage, httpPost } = setup();
    httpPost.mockRejectedValue(new Error("connection refused"));
    await expect(usage.report(valid)).resolves.toBe(false);
  });

  it("resolves false when the logger itself throws", async () => {
    const usage = createComponentUsage({
      ...gates,
      httpPost: jest.fn<any>(),
      logger: {
        warn: () => {
          throw new Error("logger down");
        },
      },
    });
    await expect(usage.report({ ...valid, costUsd: -1 })).resolves.toBe(
      false,
    );
  });

  it("is frozen", () => {
    const { usage } = setup();
    expect(Object.isFrozen(usage)).toBe(true);
  });
});

describe("checkUsageReport", () => {
  it("returns the cleaned report", () => {
    expect(checkUsageReport({ ...valid, threadId: " t " })).toEqual({
      ok: true,
      kind: "image",
      model: "a/image-model",
      costUsd: 0.04,
      threadId: "t",
    });
  });

  it("names what is wrong", () => {
    const checked = checkUsageReport({ ...valid, costUsd: 5000 });
    expect(checked.ok).toBe(false);
    expect(!checked.ok && checked.reason).toContain("costUsd");
  });
});

describe("buildComponentDeps", () => {
  const input = {
    manifest: { name: "x" } as ComponentManifest,
    componentDir: "/tmp/x",
    config: { agentId: "a", agentName: "A", projectRoot: "/tmp" },
    services: {},
    internals: buildInternals(),
  };

  it("hands every component a usage reporter", () => {
    const deps = buildComponentDeps(input);
    expect(typeof deps.usage.report).toBe("function");
  });

  it("uses an injected reporter as given", () => {
    const usage = { report: jest.fn<any>() };
    expect(buildComponentDeps({ ...input, usage }).usage).toBe(usage);
  });
});
