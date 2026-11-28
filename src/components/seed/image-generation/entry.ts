/**
 * image-generation — the `generate_image` and `list_image_models` tools as
 * a component.
 *
 * Both tools call the OpenRouter Images API with the base URL and key the
 * agent's model calls already use (`OPENROUTER_BASE_URL`,
 * `OPENROUTER_API_KEY`), so an image is paid for by the same key. With
 * another provider selected, or with no key, the entry returns no tools and
 * nothing is advertised.
 *
 * `generate_image` writes the image into the conversation's code workspace
 * and returns the path, size and cost as text. It never returns image data:
 * looking at the result is `read_file`'s job. When the response carries a
 * cost, the tool also reports it once through `deps.usage` so the host can
 * record it; that report is best-effort and never changes the result.
 *
 * The only runtime imports are Node built-ins, which resolve from any
 * directory. Everything else arrives on `deps` (see `docs/COMPONENTS.md`
 * §5); the type-only import below is erased before execution.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

import type { ComponentDeps } from "../../../../src/components/sdk.js";

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

/** The model a call gets when it names none. */
const DEFAULT_MODEL = "black-forest-labs/flux-3-image-klein";

/**
 * Sent with the default model, which is known to accept them. A call that
 * names another model sends only what the caller passed, because the
 * accepted parameters differ from model to model.
 */
const DEFAULT_PARAMETERS = {
  output_format: "png",
  resolution: "1K",
  aspect_ratio: "1:1",
} as const;

const GENERATE_TIMEOUT_MS = 120_000;
const LIST_TIMEOUT_MS = 30_000;

/** The API's own ceiling on reference images; a model may accept fewer. */
const MAX_INPUT_IMAGES = 16;
const MAX_INPUT_IMAGE_BYTES = 10 * 1024 * 1024;

/** Fallback thread when the run carries no `thread_id`. */
const DEFAULT_THREAD_ID = "default";

/** `<author>/<slug>`; anything else never reaches a request path. */
// Each half starts with a letter or digit, so "." and ".." are never a
// segment: the id is also used as a URL path.
const MODEL_ID_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._:-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/;

const PASSED_THROUGH = [
  "aspect_ratio",
  "resolution",
  "output_format",
  "background",
] as const;

interface ImageKind {
  mime: string;
  ext: string;
}

/** Identify an image from its first bytes. */
function sniffImage(bytes: Buffer): ImageKind | null {
  if (bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47) {
    return { mime: "image/png", ext: "png" };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  if (
    bytes.length >= 12 &&
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP"
  ) {
    return { mime: "image/webp", ext: "webp" };
  }
  if (bytes.length >= 6 && bytes.toString("latin1", 0, 3) === "GIF") {
    return { mime: "image/gif", ext: "gif" };
  }
  const head = bytes.toString("utf8", 0, 512).trimStart();
  if (head.startsWith("<svg") || head.startsWith("<?xml")) {
    return { mime: "image/svg+xml", ext: "svg" };
  }
  return null;
}

/** `<width>x<height>` for a PNG or JPEG; null for anything else. */
function pixelSize(bytes: Buffer, kind: ImageKind | null): string | null {
  if (kind?.ext === "png") {
    return `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`;
  }
  if (kind?.ext !== "jpg") return null;
  // Walk the JPEG segments to the first start-of-frame marker.
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      offset += 2;
      continue;
    }
    const isFrame =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isFrame) {
      return `${bytes.readUInt16BE(offset + 7)}x${bytes.readUInt16BE(offset + 5)}`;
    }
    offset += 2 + bytes.readUInt16BE(offset + 2);
  }
  return null;
}

function formatBytes(count: number): string {
  if (count < 1024) return `${count} bytes`;
  if (count < 1024 * 1024) return `${(count / 1024).toFixed(1)} KB`;
  return `${(count / (1024 * 1024)).toFixed(2)} MB`;
}

/** A dollar amount without float noise or trailing zeros. */
function formatUsd(amount: number): string {
  const fixed = amount.toFixed(9).replace(/0+$/, "").replace(/\.$/, "");
  return `$${fixed}`;
}

/** Reduce a value to a safe single path segment. */
function safeSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9-_]/g, "_");
  return cleaned.length > 0 ? cleaned : "_";
}

/** `target` is `root` itself or a path beneath it. */
function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** A directory with its symlinks resolved, or as given when it is absent. */
function realDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || String(value).trim() === "";
}

/** One line per parameter a model accepts. */
function describeParameter(spec: any): string {
  if (spec?.type === "enum" && Array.isArray(spec.values)) {
    return spec.values.join(", ");
  }
  if (spec?.type === "range") return `${spec.min} to ${spec.max}`;
  if (spec?.type === "boolean") return "yes";
  return JSON.stringify(spec);
}

/** Turn a failed response into a sentence the model can act on. */
function describeFailure(
  status: number,
  bodyText: string,
  retryAfter: string | null,
): string {
  let message = bodyText.trim().slice(0, 400);
  let limitSource = "";
  try {
    const parsed = JSON.parse(bodyText);
    if (typeof parsed?.error?.message === "string") {
      message = parsed.error.message;
    }
    if (typeof parsed?.error?.metadata?.limit_source === "string") {
      limitSource = parsed.error.metadata.limit_source;
    }
  } catch {
    // Not JSON: the raw text is the message.
  }
  const detail = message ? ` OpenRouter said: ${message}` : "";

  if (status === 401) {
    return `OpenRouter rejected the API key (401).${detail}`;
  }
  if (status === 402 && limitSource === "openrouter_in_flight_budget") {
    const wait = retryAfter ? ` in ${retryAfter} seconds` : " shortly";
    return `OpenRouter is holding credit for requests still in flight (402). Nothing was generated. Try again${wait}.${detail}`;
  }
  if (status === 402) {
    return `The OpenRouter key does not have enough credit for this image (402). Nothing was generated. Tell the user; retrying will not help.${detail}`;
  }
  if (status === 403 && limitSource === "openrouter_key_limit") {
    return `The OpenRouter key has reached its spending limit (403). Nothing was generated. Tell the user; retrying will not help.${detail}`;
  }
  if (status === 429) {
    const wait = retryAfter ? ` in ${retryAfter} seconds` : " in a moment";
    return `OpenRouter is rate limiting this key (429). Try again${wait}.${detail}`;
  }
  if (status >= 500) {
    return `The image provider failed (${status}). A failed generation is not billed. Try again, or pick another model.${detail}`;
  }
  return `OpenRouter refused the request (${status}). Call list_image_models with the model id to see what it accepts.${detail}`;
}

export default function (deps: ComponentDeps) {
  const { z, tool, logger, config } = deps;

  const provider = (process.env.LLM_PROVIDER ?? "").trim().toLowerCase();
  const hasKey = (process.env.OPENROUTER_API_KEY ?? "").trim() !== "";
  if ((provider !== "" && provider !== "openrouter") || !hasKey) {
    // Nothing to call with: advertise no tools.
    return [];
  }

  const apiBase = () =>
    (process.env.OPENROUTER_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(
      /\/+$/,
      "",
    );

  type ApiResult = { ok: true; json: any } | { ok: false; message: string };

  const callApi = async (
    path: string,
    timeoutMs: number,
    body?: unknown,
  ): Promise<ApiResult> => {
    let response: Response;
    try {
      response = await fetch(`${apiBase()}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${process.env.OPENROUTER_API_KEY ?? ""}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // Read the fields directly: a timeout is a DOMException, which is not
      // always an instance of this module's Error.
      const thrown = error as { name?: unknown; message?: unknown } | null;
      if (thrown?.name === "TimeoutError" || thrown?.name === "AbortError") {
        return {
          ok: false,
          message: `No answer from OpenRouter after ${Math.round(timeoutMs / 1000)} seconds. No image was received.`,
        };
      }
      return {
        ok: false,
        message: `Could not reach OpenRouter: ${typeof thrown?.message === "string" ? thrown.message : String(error)}`,
      };
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return {
        ok: false,
        message: describeFailure(
          response.status,
          text,
          response.headers.get("retry-after"),
        ),
      };
    }
    try {
      return { ok: true, json: await response.json() };
    } catch {
      return {
        ok: false,
        message: "OpenRouter answered with something that is not JSON.",
      };
    }
  };

  /** Directories a reference image may be read from. */
  const readableRoots = (): string[] => {
    const roots = [config.projectRoot, tmpdir()];
    const inbox = process.env.SIA_INBOX_DIR?.trim();
    if (inbox) roots.push(inbox);
    return roots.map(realDir);
  };

  /** Read one reference image into a data URL. */
  const readReference = (
    raw: unknown,
    roots: string[],
  ): { url: string } | { error: string } => {
    const given = typeof raw === "string" ? raw.trim() : "";
    if (!given) return { error: "an input_images path is empty." };
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- resolved, then contained to the readable roots below.
    const absolute = isAbsolute(given)
      ? given
      : resolve(config.projectRoot, given);
    let real: string;
    let size: number;
    try {
      real = realpathSync(absolute);
      size = statSync(real).size;
    } catch {
      return { error: `input image not found: ${given}` };
    }
    if (!roots.some((root) => isWithin(root, real))) {
      return {
        error: `input image is outside the directories this agent reads from: ${given}`,
      };
    }
    if (size > MAX_INPUT_IMAGE_BYTES) {
      return {
        error: `input image is ${formatBytes(size)}, over the ${formatBytes(MAX_INPUT_IMAGE_BYTES)} limit: ${given}. Make a smaller copy first.`,
      };
    }
    const bytes = readFileSync(real);
    const kind = sniffImage(bytes);
    if (!kind || kind.ext === "svg") {
      return { error: `not a PNG, JPEG, WebP or GIF image: ${given}` };
    }
    return { url: `data:${kind.mime};base64,${bytes.toString("base64")}` };
  };

  /** Pick a path in the thread's image directory that does not exist yet. */
  const outputPath = (threadId: string, name: unknown, ext: string): string => {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- every non-literal segment is reduced by safeSegment.
    const dir = join(
      config.projectRoot,
      ".code-workspace",
      safeSegment(threadId),
      "images",
    );
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
    const base = isBlank(name)
      ? `image-${stamp}`
      : safeSegment(
          String(name)
            .trim()
            .replace(/\.[A-Za-z0-9]{1,5}$/, ""),
        ).slice(0, 80);
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- base is reduced by safeSegment and ext comes from a fixed set.
    let candidate = join(dir, `${base}.${ext}`);
    for (let n = 2; existsSync(candidate); n += 1) {
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- same segments as above.
      candidate = join(dir, `${base}-${n}.${ext}`);
    }
    return candidate;
  };

  /**
   * Tell the host what a generation cost. Best-effort: a failure here is
   * logged and never reaches the tool's result. The fallback thread id is
   * not a conversation, so it is never sent.
   */
  const reportCost = async (
    model: string,
    costUsd: number,
    threadId: unknown,
  ): Promise<void> => {
    try {
      const thread =
        typeof threadId === "string" &&
        threadId.trim() !== "" &&
        threadId !== DEFAULT_THREAD_ID
          ? threadId
          : undefined;
      await deps.usage?.report({
        kind: "image",
        model,
        costUsd,
        ...(thread !== undefined ? { threadId: thread } : {}),
      });
    } catch (error) {
      logger.debug(
        { error: error instanceof Error ? error.message : String(error) },
        "[image-generation] cost report failed",
      );
    }
  };

  const generateImage = tool(
    async (input, runConfig: any) => {
      try {
        const prompt =
          typeof input.prompt === "string" ? input.prompt.trim() : "";
        if (!prompt) {
          return "Error: prompt is required. Describe the image to generate.";
        }
        // Apply the default here, not in the schema: a defaulted schema
        // field is advertised to the model as required.
        const model = isBlank(input.model)
          ? DEFAULT_MODEL
          : String(input.model).trim();
        if (!MODEL_ID_PATTERN.test(model)) {
          return `Error: "${model}" is not an image model id. Ids look like "${DEFAULT_MODEL}"; list_image_models shows them.`;
        }

        const body: Record<string, unknown> = { model, prompt };
        if (model === DEFAULT_MODEL) Object.assign(body, DEFAULT_PARAMETERS);
        for (const key of PASSED_THROUGH) {
          if (!isBlank(input[key])) body[key] = String(input[key]).trim();
        }
        if (!isBlank(input.seed)) {
          const seed = Number(input.seed);
          if (!Number.isInteger(seed)) {
            return `Error: seed must be a whole number, got "${String(input.seed)}".`;
          }
          body.seed = seed;
        }

        const paths = isBlank(input.input_images)
          ? []
          : Array.isArray(input.input_images)
            ? input.input_images
            : [input.input_images];
        if (paths.length > MAX_INPUT_IMAGES) {
          return `Error: at most ${MAX_INPUT_IMAGES} input images, got ${paths.length}.`;
        }
        if (paths.length > 0) {
          const roots = readableRoots();
          const references: unknown[] = [];
          for (const path of paths) {
            const reference = readReference(path, roots);
            if ("error" in reference) return `Error: ${reference.error}`;
            references.push({
              type: "image_url",
              image_url: { url: reference.url },
            });
          }
          body.input_references = references;
        }

        const result = await callApi("/images", GENERATE_TIMEOUT_MS, body);
        if (!result.ok) return `Error: ${result.message}`;

        const first = result.json?.data?.[0];
        if (typeof first?.b64_json !== "string" || first.b64_json === "") {
          if (typeof first?.url === "string") {
            return `Error: the model returned a link, not image data, so nothing was saved: ${first.url}`;
          }
          return "Error: OpenRouter answered without an image. Try again, or pick another model.";
        }
        const bytes = Buffer.from(first.b64_json, "base64");
        const kind = sniffImage(bytes);
        const mediaType =
          kind?.mime ??
          (typeof first.media_type === "string"
            ? first.media_type
            : "unknown type");
        const threadId =
          runConfig?.configurable?.thread_id || DEFAULT_THREAD_ID;
        const path = outputPath(
          String(threadId),
          input.file_name,
          kind?.ext ?? "bin",
        );
        writeFileSync(path, bytes);

        // The response's cost covers the whole request, however many
        // images it carried.
        const cost = result.json?.usage?.cost;
        const size = pixelSize(bytes, kind);
        logger.info(
          {
            model,
            bytes: bytes.length,
            cost: typeof cost === "number" ? cost : null,
          },
          "[image-generation] image saved",
        );
        if (typeof cost === "number") {
          await reportCost(model, cost, runConfig?.configurable?.thread_id);
        }
        return [
          `Saved ${path}`,
          [mediaType, size, formatBytes(bytes.length)]
            .filter(Boolean)
            .join(", "),
          `Model ${model}, cost ${typeof cost === "number" ? formatUsd(cost) : "not reported"}`,
          "Use read_file on the path to look at it.",
        ].join("\n");
      } catch (error) {
        return `Error: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    {
      name: "generate_image",
      description:
        "Generate an image from a text prompt, or from a prompt plus reference images, with an OpenRouter image model. Saves the image to a file and returns its path, size and cost, not the image itself: use read_file on the path to look at it. Every call spends money on the OpenRouter key.",
      schema: z.object({
        prompt: z
          .string()
          .describe("What to show: subject, style, composition, colours."),
        model: z
          .string()
          .optional()
          .describe(
            "Model id from list_image_models. Omit for the default, which is cheap and returns a 1024px square PNG.",
          ),
        aspect_ratio: z
          .string()
          .optional()
          .describe('Such as "1:1", "16:9" or "9:16".'),
        resolution: z
          .union([z.string(), z.number()])
          .optional()
          .describe('Such as "1K", "2K" or "4K".'),
        output_format: z
          .string()
          .optional()
          .describe('"png", "jpeg" or "webp", where the model offers it.'),
        background: z
          .string()
          .optional()
          .describe('"transparent" or "opaque", where the model offers it.'),
        seed: z
          .union([z.number(), z.string()])
          .optional()
          .describe("Whole number. The same seed and prompt repeat a result."),
        input_images: z
          .union([z.array(z.string()), z.string()])
          .optional()
          .describe(
            "Paths of images to edit or use as references (PNG, JPEG, WebP or GIF).",
          ),
        file_name: z
          .string()
          .optional()
          .describe("Name for the saved file, without an extension."),
      }),
    },
  );

  const listImageModels = tool(
    async (input) => {
      try {
        if (isBlank(input.model)) {
          const result = await callApi("/images/models", LIST_TIMEOUT_MS);
          if (!result.ok) return `Error: ${result.message}`;
          const models: any[] = Array.isArray(result.json?.data)
            ? result.json.data
            : [];
          if (models.length === 0) return "OpenRouter listed no image models.";
          const lines = models.map((entry) => {
            const accepted = entry?.supported_parameters ?? {};
            const notes: string[] = [];
            const formats = accepted.output_format?.values;
            if (Array.isArray(formats)) notes.push(formats.join("/"));
            const references = accepted.input_references?.max;
            if (typeof references === "number" && references > 0) {
              notes.push(`up to ${references} reference images`);
            }
            const backgrounds = accepted.background?.values;
            if (
              Array.isArray(backgrounds) &&
              backgrounds.includes("transparent")
            ) {
              notes.push("transparent background");
            }
            return notes.length > 0
              ? `${entry?.id}: ${notes.join("; ")}`
              : String(entry?.id);
          });
          return [
            `${models.length} image models. Pass a model id to see its parameters and prices.`,
            ...lines,
          ].join("\n");
        }

        const model = String(input.model).trim();
        if (!MODEL_ID_PATTERN.test(model)) {
          return `Error: "${model}" is not an image model id. Call list_image_models with no model to see the ids.`;
        }
        const result = await callApi(
          `/images/models/${model.split("/").map(encodeURIComponent).join("/")}/endpoints`,
          LIST_TIMEOUT_MS,
        );
        if (!result.ok) return `Error: ${result.message}`;
        const endpoints: any[] = Array.isArray(result.json?.endpoints)
          ? result.json.endpoints
          : [];
        if (endpoints.length === 0) {
          return `OpenRouter lists no provider for ${model}.`;
        }
        const lines: string[] = [model];
        for (const endpoint of endpoints) {
          lines.push(`Provider: ${endpoint?.provider_name ?? "unnamed"}`);
          const accepted = endpoint?.supported_parameters ?? {};
          for (const [name, spec] of Object.entries(accepted)) {
            lines.push(`  ${name}: ${describeParameter(spec)}`);
          }
          const prices: any[] = Array.isArray(endpoint?.pricing)
            ? endpoint.pricing
            : [];
          for (const price of prices) {
            if (typeof price?.cost_usd !== "number") continue;
            const variant = price.variant ? ` (${price.variant})` : "";
            lines.push(
              `  price, ${price.billable}: ${formatUsd(price.cost_usd)} per ${price.unit}${variant}`,
            );
          }
        }
        lines.push(
          "A parameter that is not listed is not accepted by this model.",
        );
        return lines.join("\n");
      } catch (error) {
        return `Error: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    {
      name: "list_image_models",
      description:
        "List the image models generate_image can use. With no argument: every model id with its output formats, how many reference images it takes, and whether it can make a transparent background. With a model id: every parameter that model accepts and what it costs. Free to call.",
      schema: z.object({
        model: z
          .string()
          .optional()
          .describe("A model id, to see its parameters and prices."),
      }),
    },
  );

  return [generateImage, listImageModels];
}
