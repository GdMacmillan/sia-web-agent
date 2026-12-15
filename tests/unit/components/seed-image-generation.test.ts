/**
 * The seed `image-generation` component: when its tools are withheld, what
 * `generate_image` sends and saves, how each failure reads, when it reports
 * a cost through `deps.usage`, what `list_image_models` prints, and its
 * contract passing on the shipped version without a request.
 *
 * `fetch` is replaced throughout: nothing here reaches a network. Files go
 * under a temp project root.
 */
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from "@jest/globals";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { toJsonSchema } from "@langchain/core/utils/json_schema";

import { KNOWN_MIDDLEWARE_NAMES } from "../../../src/agent.js";
import { prepareComponentAssembly } from "../../../src/components/assemble.js";
import { runComponentContract } from "../../../src/components/contract.js";
import type { ComponentManifest } from "../../../src/components/manifest.js";
import { _resetComponentsForTests } from "../../../src/components/registry.js";
import {
  buildComponentDeps,
  buildInternals,
} from "../../../src/components/sdk.js";
import imageGeneration from "../../../src/components/seed/image-generation/entry.js";
import {
  createComponentUsage,
  type ComponentUsage,
} from "../../../src/components/usage.js";
import { measureTools } from "../../../src/tools/tool-budget.js";
import {
  clearAllowedPathRoots,
  getProjectRoot,
} from "../../../src/utils/path-utils.js";
import { plainImport } from "./fixtures.js";

const repoRoot = getProjectRoot();
const VERSION = "0.2.0";
const versionDir = path.join(
  repoRoot,
  "components",
  "image-generation",
  ".versions",
  VERSION,
);
const manifest = JSON.parse(
  readFileSync(path.join(versionDir, "component.json"), "utf-8"),
) as ComponentManifest;

const DEFAULT_MODEL = "black-forest-labs/flux-3-image-klein";
const ENV_KEYS = [
  "LLM_PROVIDER",
  "OPENROUTER_API_KEY",
  "OPENROUTER_BASE_URL",
  "SIA_INBOX_DIR",
  // Cleared so no default usage reporter can reach a real endpoint.
  "SIAD_EVENTS_URL",
  "SIAD_LOCAL_TOKEN",
] as const;

type ToolLike = {
  name: string;
  schema: unknown;
  invoke: (args: unknown, config?: unknown) => Promise<unknown>;
};

/** The start of a PNG: signature and an IHDR carrying the size. */
function fakePng(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "latin1");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

/** The start of a JPEG: an APP0 segment, then a baseline frame header. */
function fakeJpeg(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
  const frame = Buffer.alloc(12);
  frame.writeUInt16BE(0xffc0, 0);
  frame.writeUInt16BE(10, 2);
  frame.writeUInt8(8, 4);
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, frame]);
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** A successful generation. `cost: null` leaves the cost out. */
function imageResponse(bytes: Buffer, cost: number | null = 0.009) {
  return jsonResponse({
    created: 1,
    data: [{ b64_json: bytes.toString("base64"), media_type: "image/png" }],
    usage: cost === null ? {} : { cost },
  });
}

describe("seed image-generation component", () => {
  let projectRoot: string;
  let fetchMock: jest.Mock<typeof fetch>;
  const realFetch = globalThis.fetch;
  const saved: Record<string, string | undefined> = {};

  const config = () => ({ agentId: "a", agentName: "A", projectRoot });

  /** Stands in for `deps.usage`: records every report, sends nothing. */
  let report: jest.Mock<ComponentUsage["report"]>;

  const load = (usage?: ComponentUsage): ToolLike[] =>
    imageGeneration(
      buildComponentDeps({
        manifest,
        componentDir: versionDir,
        config: config(),
        services: {},
        internals: buildInternals(),
        usage: usage ?? { report },
      }),
    ) as unknown as ToolLike[];

  const toolNamed = (name: string): ToolLike => {
    const found = load().find((entry) => entry.name === name);
    if (!found) throw new Error(`no tool ${name}`);
    return found;
  };

  const generate = (args: Record<string, unknown>, threadId = "thread-1") =>
    toolNamed("generate_image").invoke(args, {
      configurable: { thread_id: threadId },
    }) as Promise<string>;

  const listModels = (args: Record<string, unknown> = {}) =>
    toolNamed("list_image_models").invoke(args) as Promise<string>;

  const imagesDir = (threadId = "thread-1") =>
    path.join(projectRoot, ".code-workspace", threadId, "images");

  /** The parsed JSON body of the nth request. */
  const sentBody = (call = 0): Record<string, any> =>
    JSON.parse(String((fetchMock.mock.calls[call][1] as RequestInit).body));

  beforeEach(() => {
    projectRoot = mkdtempSync(path.join(tmpdir(), "image-project-"));
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.OPENROUTER_API_KEY = "test-key";
    fetchMock = jest.fn<typeof fetch>();
    globalThis.fetch = fetchMock;
    report = jest.fn<ComponentUsage["report"]>().mockResolvedValue(true);
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    _resetComponentsForTests();
    clearAllowedPathRoots();
    rmSync(projectRoot, { recursive: true, force: true });
  });

  describe("when the tools are offered", () => {
    it("returns both tools with OpenRouter selected and a key set", () => {
      process.env.LLM_PROVIDER = "OpenRouter";
      expect(load().map((entry) => entry.name)).toEqual([
        "generate_image",
        "list_image_models",
      ]);
    });

    it("returns both tools when no provider is named", () => {
      expect(load()).toHaveLength(2);
    });

    it("returns no tools for another provider", () => {
      process.env.LLM_PROVIDER = "ollama";
      expect(load()).toEqual([]);
    });

    it("returns no tools when the provider is Anthropic, even with an OpenRouter key", () => {
      process.env.LLM_PROVIDER = "anthropic";
      expect(process.env.OPENROUTER_API_KEY).toBeTruthy();
      expect(load()).toEqual([]);
    });

    it("returns no tools without a key", () => {
      delete process.env.OPENROUTER_API_KEY;
      expect(load()).toEqual([]);
      process.env.OPENROUTER_API_KEY = "   ";
      expect(load()).toEqual([]);
    });
  });

  describe("the advertised schemas", () => {
    // The agent-wide budget test builds its pool with the production
    // importer, which loads no on-disk component under Jest, so these two
    // definitions are measured here.
    it("stay within the per-tool budget", () => {
      const over = measureTools(load() as never).tools.filter(
        (row) => row.overBudget,
      );
      expect(
        over.map((row) => `${row.name} ${row.chars} > ${row.budget}`),
      ).toEqual([]);
    });

    it("require only the prompt and carry no defaults", () => {
      const schema = toJsonSchema(
        toolNamed("generate_image").schema as never,
      ) as { required?: string[]; properties?: Record<string, unknown> };
      expect(schema.required).toEqual(["prompt"]);
      expect(Object.keys(schema.properties ?? {}).sort()).toEqual([
        "aspect_ratio",
        "background",
        "file_name",
        "input_images",
        "model",
        "output_format",
        "prompt",
        "resolution",
        "seed",
      ]);
      expect(JSON.stringify(schema)).not.toContain('"default"');
    });

    it("require nothing to list the models", () => {
      const schema = toJsonSchema(
        toolNamed("list_image_models").schema as never,
      ) as { required?: string[] };
      expect(schema.required ?? []).toEqual([]);
      expect(JSON.stringify(schema)).not.toContain('"default"');
    });
  });

  describe("generate_image", () => {
    it("sends the default model with its defaults and the key", async () => {
      fetchMock.mockResolvedValue(imageResponse(fakePng(3, 2)));
      await generate({ prompt: "  a red circle  " });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://openrouter.ai/api/v1/images");
      expect(init.method).toBe("POST");
      expect(init.headers).toMatchObject({
        Authorization: "Bearer test-key",
        "Content-Type": "application/json",
      });
      expect(sentBody()).toEqual({
        model: DEFAULT_MODEL,
        prompt: "a red circle",
        output_format: "png",
        resolution: "1K",
        aspect_ratio: "1:1",
      });
    });

    it("uses the configured base URL", async () => {
      process.env.OPENROUTER_BASE_URL = "http://127.0.0.1:9/proxy/v1/";
      fetchMock.mockResolvedValue(imageResponse(fakePng(3, 2)));
      await generate({ prompt: "a red circle" });
      expect(fetchMock.mock.calls[0][0]).toBe(
        "http://127.0.0.1:9/proxy/v1/images",
      );
    });

    it("lets the caller override the defaults", async () => {
      fetchMock.mockResolvedValue(imageResponse(fakePng(3, 2)));
      await generate({
        prompt: "a red circle",
        aspect_ratio: "16:9",
        resolution: 768,
        seed: "42",
      });
      expect(sentBody()).toEqual({
        model: DEFAULT_MODEL,
        prompt: "a red circle",
        output_format: "png",
        resolution: "768",
        aspect_ratio: "16:9",
        seed: 42,
      });
    });

    it("sends only what the caller passed for another model", async () => {
      fetchMock.mockResolvedValue(imageResponse(fakePng(3, 2)));
      await generate({
        prompt: "a logo",
        model: "openai/gpt-image-1-mini",
        background: "transparent",
      });
      expect(sentBody()).toEqual({
        model: "openai/gpt-image-1-mini",
        prompt: "a logo",
        background: "transparent",
      });
    });

    it("saves the image and reports path, size, model and cost", async () => {
      const png = fakePng(3, 2);
      fetchMock.mockResolvedValue(imageResponse(png));
      const result = await generate({ prompt: "a red circle" }, "thread:1");

      const dir = imagesDir("thread_1");
      const [line] = result.split("\n");
      const file = line.replace(/^Saved /, "");
      expect(path.dirname(file)).toBe(dir);
      expect(path.basename(file)).toMatch(/^image-\d{8}T\d{6}\.png$/);
      expect(readFileSync(file).equals(png)).toBe(true);
      expect(result).toContain("image/png, 3x2, 40 bytes");
      expect(result).toContain(`Model ${DEFAULT_MODEL}, cost $0.009`);
      expect(result).toContain("read_file");
      expect(result).not.toContain(png.toString("base64"));
    });

    it("names the file as asked and never overwrites one", async () => {
      fetchMock.mockImplementation(async () => imageResponse(fakePng(3, 2)));
      const first = await generate({
        prompt: "a",
        file_name: "../My Avatar.png",
      });
      const second = await generate({
        prompt: "a",
        file_name: "../My Avatar.png",
      });
      expect(first.split("\n")[0]).toBe(
        `Saved ${path.join(imagesDir(), "___My_Avatar.png")}`,
      );
      expect(second.split("\n")[0]).toBe(
        `Saved ${path.join(imagesDir(), "___My_Avatar-2.png")}`,
      );
    });

    it("takes the extension and size from the bytes, not the label", async () => {
      fetchMock.mockResolvedValue(imageResponse(fakeJpeg(640, 480)));
      const result = await generate({ prompt: "a photo", file_name: "photo" });
      expect(result).toContain(path.join(imagesDir(), "photo.jpg"));
      expect(result).toContain("image/jpeg, 640x480");
    });

    it("says so when the cost is not reported", async () => {
      fetchMock.mockResolvedValue(imageResponse(fakePng(3, 2), null));
      expect(await generate({ prompt: "a" })).toContain("cost not reported");
    });

    it("sends reference images as data URLs", async () => {
      const png = fakePng(8, 8);
      mkdirSync(path.join(projectRoot, "art"));
      writeFileSync(path.join(projectRoot, "art", "ref.png"), png);
      const inbox = mkdtempSync(path.join(tmpdir(), "image-inbox-"));
      writeFileSync(path.join(inbox, "photo.jpg"), fakeJpeg(4, 4));
      process.env.SIA_INBOX_DIR = inbox;
      fetchMock.mockResolvedValue(imageResponse(fakePng(3, 2)));

      try {
        await generate({
          prompt: "the same, in blue",
          input_images: ["art/ref.png", path.join(inbox, "photo.jpg")],
        });
      } finally {
        rmSync(inbox, { recursive: true, force: true });
      }
      const references = sentBody().input_references;
      expect(references).toHaveLength(2);
      expect(references[0]).toEqual({
        type: "image_url",
        image_url: { url: `data:image/png;base64,${png.toString("base64")}` },
      });
      expect(references[1].image_url.url).toMatch(/^data:image\/jpeg;base64,/);
    });

    it("accepts a single reference image given as a string", async () => {
      writeFileSync(path.join(projectRoot, "ref.png"), fakePng(8, 8));
      fetchMock.mockResolvedValue(imageResponse(fakePng(3, 2)));
      await generate({ prompt: "again", input_images: "ref.png" });
      expect(sentBody().input_references).toHaveLength(1);
    });

    it.each([
      ["an empty prompt", { prompt: "   " }, "prompt is required"],
      [
        "a model that is not an id",
        { prompt: "a", model: "../models" },
        "not an image model id",
      ],
      ["a seed that is not a number", { prompt: "a", seed: "soon" }, "seed"],
      [
        "a missing reference image",
        { prompt: "a", input_images: ["nowhere/none.png"] },
        "input image not found",
      ],
      [
        "a reference image outside the readable directories",
        { prompt: "a", input_images: [path.join(repoRoot, "package.json")] },
        "outside the directories",
      ],
      [
        "too many reference images",
        { prompt: "a", input_images: Array(17).fill("ref.png") },
        "at most 16",
      ],
    ])("refuses %s without a request", async (_label, args, expected) => {
      const result = await generate(args);
      expect(result).toMatch(/^Error: /);
      expect(result).toContain(expected);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("refuses a reference that is not an image", async () => {
      writeFileSync(path.join(projectRoot, "notes.txt"), "plain text");
      const result = await generate({
        prompt: "a",
        input_images: ["notes.txt"],
      });
      expect(result).toMatch(/^Error: not a PNG, JPEG, WebP or GIF image/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
      [
        "no credit",
        jsonResponse(
          {
            error: {
              message: "Insufficient credits",
              metadata: { limit_source: "openrouter_credits" },
            },
          },
          402,
        ),
        ["enough credit", "(402)", "Insufficient credits"],
      ],
      [
        "credit held by requests in flight",
        jsonResponse(
          {
            error: {
              message: "In-flight budget",
              metadata: { limit_source: "openrouter_in_flight_budget" },
            },
          },
          402,
          { "retry-after": "7" },
        ),
        ["in flight", "Try again in 7 seconds"],
      ],
      [
        "the key's spending limit",
        jsonResponse(
          {
            error: {
              message: "Key limit exceeded",
              metadata: { limit_source: "openrouter_key_limit" },
            },
          },
          403,
        ),
        ["spending limit", "(403)"],
      ],
      [
        "a failed generation",
        jsonResponse({ error: { message: "Provider returned error" } }, 502),
        ["(502)", "not billed"],
      ],
      [
        "an unsupported parameter",
        jsonResponse(
          { error: { message: "background is not supported" } },
          400,
        ),
        ["(400)", "background is not supported", "list_image_models"],
      ],
      [
        "a body that is not JSON",
        new Response("Bad gateway", { status: 504 }),
        ["(504)", "Bad gateway"],
      ],
    ])(
      "reports %s as text and saves nothing",
      async (_label, response, parts) => {
        fetchMock.mockResolvedValue(response);
        const result = await generate({ prompt: "a red circle" });
        expect(result).toMatch(/^Error: /);
        for (const part of parts) expect(result).toContain(part);
        expect(existsSync(imagesDir())).toBe(false);
      },
    );

    it("reports a timeout as text", async () => {
      fetchMock.mockRejectedValue(
        new DOMException("The operation timed out", "TimeoutError"),
      );
      const result = await generate({ prompt: "a red circle" });
      expect(result).toBe(
        "Error: No answer from OpenRouter after 120 seconds. No image was received.",
      );
    });

    it("reports an unreachable API as text", async () => {
      fetchMock.mockRejectedValue(new TypeError("fetch failed"));
      expect(await generate({ prompt: "a red circle" })).toBe(
        "Error: Could not reach OpenRouter: fetch failed",
      );
    });

    it("reports an answer with no image", async () => {
      fetchMock.mockResolvedValue(jsonResponse({ data: [] }));
      expect(await generate({ prompt: "a red circle" })).toMatch(
        /^Error: OpenRouter answered without an image/,
      );
    });

    it("reports a link in place of image data and saves nothing", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ data: [{ url: "https://example.com/i.png" }] }),
      );
      const result = await generate({ prompt: "a red circle" });
      expect(result).toMatch(/^Error: the model returned a link/);
      expect(result).toContain("https://example.com/i.png");
      expect(existsSync(imagesDir())).toBe(false);
    });
  });

  describe("reporting the cost", () => {
    it("reports a saved image's cost once, with the model and thread", async () => {
      fetchMock.mockResolvedValue(imageResponse(fakePng(3, 2), 0.04));
      await generate(
        { prompt: "a logo", model: "openai/gpt-image-1-mini" },
        "thread:1",
      );
      expect(report).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledWith({
        kind: "image",
        model: "openai/gpt-image-1-mini",
        costUsd: 0.04,
        threadId: "thread:1",
      });
    });

    it("reports the response's total once when several images come back", async () => {
      const png = fakePng(3, 2).toString("base64");
      fetchMock.mockResolvedValue(
        jsonResponse({
          data: [{ b64_json: png }, { b64_json: png }],
          usage: { cost: 0.018 },
        }),
      );
      await generate({ prompt: "two circles" });
      expect(report).toHaveBeenCalledTimes(1);
      expect(report.mock.calls[0][0]).toMatchObject({ costUsd: 0.018 });
    });

    it("reports a cost of zero", async () => {
      fetchMock.mockResolvedValue(imageResponse(fakePng(3, 2), 0));
      await generate({ prompt: "a" });
      expect(report.mock.calls[0][0]).toMatchObject({ costUsd: 0 });
    });

    it("leaves the thread out when the run carries none", async () => {
      fetchMock.mockResolvedValue(imageResponse(fakePng(3, 2)));
      await toolNamed("generate_image").invoke({ prompt: "a" });
      expect(report).toHaveBeenCalledTimes(1);
      expect("threadId" in report.mock.calls[0][0]).toBe(false);
    });

    it('never sends the fallback thread id "default"', async () => {
      fetchMock.mockResolvedValue(imageResponse(fakePng(3, 2)));
      await generate({ prompt: "a" }, "default");
      expect(report).toHaveBeenCalledTimes(1);
      expect("threadId" in report.mock.calls[0][0]).toBe(false);
    });

    it("reports nothing when the response carries no cost", async () => {
      fetchMock.mockResolvedValue(imageResponse(fakePng(3, 2), null));
      await generate({ prompt: "a" });
      expect(report).not.toHaveBeenCalled();
    });

    it.each([
      [
        "a failed generation",
        () => jsonResponse({ error: { message: "Provider error" } }, 502),
      ],
      [
        "an answer with no image",
        () => jsonResponse({ data: [], usage: { cost: 0.009 } }),
      ],
      ["a timeout", null],
    ])("reports nothing for %s", async (_label, response) => {
      if (response) fetchMock.mockResolvedValue(response());
      else
        fetchMock.mockRejectedValue(
          new DOMException("The operation timed out", "TimeoutError"),
        );
      expect(await generate({ prompt: "a" })).toMatch(/^Error: /);
      expect(report).not.toHaveBeenCalled();
    });

    it("reports nothing for a request refused before it is sent", async () => {
      await generate({ prompt: "   " });
      expect(report).not.toHaveBeenCalled();
    });

    it.each([
      [
        "rejects",
        () => Promise.reject(new Error("endpoint down")) as Promise<boolean>,
      ],
      [
        "throws",
        () => {
          throw new Error("broken reporter");
        },
      ],
      ["answers false", () => Promise.resolve(false)],
    ])(
      "returns the same result when the report %s",
      async (_label, impl) => {
        fetchMock.mockResolvedValue(imageResponse(fakePng(3, 2)));
        const quiet = await generate({ prompt: "a" }, "thread-q");
        report.mockImplementation(impl as never);
        fetchMock.mockResolvedValue(imageResponse(fakePng(3, 2)));
        const failing = await generate({ prompt: "a" }, "thread-q");
        const strip = (text: string) => text.split("\n").slice(1);
        expect(failing).not.toMatch(/^Error: /);
        expect(strip(failing)).toEqual(strip(quiet));
        expect(failing).toContain("cost $0.009");
      },
    );

    it("sends the usage envelope through the real reporter", async () => {
      const httpPost = jest.fn<any>().mockResolvedValue(undefined);
      const usage = createComponentUsage({
        eventsUrl: "http://127.0.0.1:9/v1/agent/events/usage",
        localToken: "tok",
        agentId: "agent-1",
        workspaceId: "ws-1",
        provider: "openrouter",
        httpPost,
      });
      fetchMock.mockResolvedValue(imageResponse(fakePng(3, 2), 0.009));
      const tool = load(usage).find((t) => t.name === "generate_image")!;
      await tool.invoke(
        { prompt: "a" },
        { configurable: { thread_id: "thread-9" } },
      );

      expect(httpPost).toHaveBeenCalledTimes(1);
      const [url, body, headers] = httpPost.mock.calls[0] as [
        string,
        Record<string, unknown>,
        Record<string, string>,
      ];
      expect(url).toBe("http://127.0.0.1:9/v1/agent/events/usage");
      expect(headers.Authorization).toBe("Bearer tok");
      expect(Object.keys(body).sort()).toEqual(
        [
          "agentId",
          "inputTokens",
          "kind",
          "model",
          "outputTokens",
          "provider",
          "reportedCostUsd",
          "runId",
          "threadId",
          "timestamp",
          "workspaceId",
        ].sort(),
      );
      expect(body).toMatchObject({
        agentId: "agent-1",
        workspaceId: "ws-1",
        provider: "openrouter",
        model: DEFAULT_MODEL,
        inputTokens: 0,
        outputTokens: 0,
        threadId: "thread-9",
        kind: "image",
        reportedCostUsd: 0.009,
      });
    });
  });

  describe("list_image_models", () => {
    it("prints one line per model", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          data: [
            {
              id: "a/one",
              supported_parameters: {
                output_format: { type: "enum", values: ["jpeg", "png"] },
                input_references: { type: "range", min: 0, max: 10 },
              },
            },
            {
              id: "b/two",
              supported_parameters: {
                background: { type: "enum", values: ["auto", "transparent"] },
                input_references: { type: "range", min: 0, max: 0 },
              },
            },
            { id: "c/three" },
          ],
        }),
      );
      const result = await listModels();
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://openrouter.ai/api/v1/images/models");
      expect(init.method).toBe("GET");
      expect(result.split("\n")).toEqual([
        "3 image models. Pass a model id to see its parameters and prices.",
        "a/one: jpeg/png; up to 10 reference images",
        "b/two: transparent background",
        "c/three",
      ]);
    });

    it("prints one model's parameters and prices", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          id: "a/one",
          endpoints: [
            {
              provider_name: "Acme",
              supported_parameters: {
                resolution: { type: "enum", values: ["1K", "2K"] },
                input_references: { type: "range", min: 0, max: 4 },
                seed: { type: "boolean" },
              },
              pricing: [
                {
                  billable: "output_image",
                  unit: "image",
                  cost_usd: 0.009,
                  variant: "1k",
                },
                { billable: "input_image", unit: "token", cost_usd: 3e-7 },
              ],
            },
          ],
        }),
      );
      const result = await listModels({ model: "a/one" });
      expect(fetchMock.mock.calls[0][0]).toBe(
        "https://openrouter.ai/api/v1/images/models/a/one/endpoints",
      );
      expect(result.split("\n")).toEqual([
        "a/one",
        "Provider: Acme",
        "  resolution: 1K, 2K",
        "  input_references: 0 to 4",
        "  seed: yes",
        "  price, output_image: $0.009 per image (1k)",
        "  price, input_image: $0.0000003 per token",
        "A parameter that is not listed is not accepted by this model.",
      ]);
    });

    it.each(["a/one/../../keys", "../models", "a/..", "./a", "a"])(
      "refuses %s as a model id without a request",
      async (model) => {
        const result = await listModels({ model });
        expect(result).toMatch(/^Error: .*not an image model id/);
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it("reports a failure as text", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ error: { message: "No such model" } }, 404),
      );
      const result = await listModels({ model: "a/none" });
      expect(result).toMatch(/^Error: /);
      expect(result).toContain("No such model");
    });
  });

  describe("as a shipped component", () => {
    const IMAGE_TOOLS = ["generate_image", "list_image_models"];
    const assemble = () =>
      prepareComponentAssembly({
        projectRoot: repoRoot,
        tools: [],
        knownMiddlewareNames: KNOWN_MIDDLEWARE_NAMES,
        config: config(),
        internals: buildInternals(),
        importModule: plainImport,
      });

    it("is discovered from the shipped root and adds its two tools", async () => {
      const assembly = await assemble();
      expect(assembly.loaded?.skipped).toEqual([]);
      expect(
        assembly.loaded?.components.map(
          (c) => `${c.manifest.name}@${c.manifest.version}:${c.manifest.kind}`,
        ),
      ).toContain(`image-generation@${VERSION}:tools`);
      // Other seeds add tools too; check only this component's, in order.
      const names = assembly.tools.map((entry) => entry.name);
      expect(names.filter((name) => IMAGE_TOOLS.includes(name))).toEqual(
        IMAGE_TOOLS,
      );
    });

    it("adds no tools when another provider is selected", async () => {
      process.env.LLM_PROVIDER = "ollama";
      const assembly = await assemble();
      expect(assembly.loaded?.skipped).toEqual([]);
      const names = assembly.tools.map((entry) => entry.name);
      expect(names.filter((name) => IMAGE_TOOLS.includes(name))).toEqual([]);
    });

    it("passes its own contract without a request", async () => {
      const result = await runComponentContract("image-generation", {
        importModule: plainImport,
        config: config(),
      });
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({ ok: true, version: VERSION });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("requires the SDK minor that added usage reporting", () => {
      expect(manifest.version).toBe(VERSION);
      expect(manifest.sdk).toBe("^1.3.0");
      expect(manifest.lineage.parent).toBe("image-generation@0.1.0");
    });

    it("keeps the previous version, so going back is a pointer flip", async () => {
      const result = await runComponentContract("image-generation", {
        importModule: plainImport,
        config: config(),
        version: "0.1.0",
      });
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({ ok: true, version: "0.1.0" });
    });

    it("passes its own contract when the tools are withheld", async () => {
      delete process.env.OPENROUTER_API_KEY;
      const result = await runComponentContract("image-generation", {
        importModule: plainImport,
        config: config(),
      });
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({ ok: true, version: VERSION });
    });
  });
});
