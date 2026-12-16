/**
 * Video kit: reach a device on the owner's network through a grant, save a
 * snapshot or a clip, and read a few frames from an MJPEG stream. Node
 * built-ins only, so it loads from any directory.
 *
 *   const kit = await import("<this directory>/kit.ts");
 *   console.log(await kit.listGrants());
 *   const url = kit.egressUrl("front-door", "/stream.mjpg");
 *   const frames = await kit.readFrames(url, {
 *     count: 6, windowSeconds: 20, dir: "/abs/thread/look-1",
 *   });
 *
 * A grant is reached at `<SIA_DAEMON_URL>/egress/<name>/<path>`. The host adds
 * the device's own login, if it has one; this file adds only the agent's host
 * token (`SIA_DAEMON_TOKEN`), and only to requests for the host's own origin.
 * Nothing here prints that token, no redirect is followed, and no error
 * carries the body of an answer: errors name the HTTP status and the content
 * type.
 */
import { mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Where the host listens when `SIA_DAEMON_URL` is unset. */
const DEFAULT_HOST_URL = "http://127.0.0.1:7700";

/** Largest file `download()` saves unless told otherwise: 50 MiB. */
export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;

/** Largest single frame `readFrames()` holds: 16 MiB. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/** A device or service the host will reach for this agent. */
export interface Grant {
  name: string;
  /** `host[:port]` the grant is pinned to. */
  host: string;
}

/** A file `download()` saved. */
export interface Saved {
  path: string;
  bytes: number;
  contentType: string;
}

/** A frame `readFrames()` saved, and when it arrived after the stream opened. */
export interface Frame {
  path: string;
  atMs: number;
}

/** One part of a multipart stream. Header names are lower case. */
export interface Part {
  headers: Record<string, string>;
  body: Buffer;
}

export type MediaKind = "image" | "video";

export interface DownloadOptions {
  /** Stop and delete the file past this many bytes. Default 50 MiB. */
  maxBytes?: number;
  /** Give up after this long. Default 60 s. */
  timeoutMs?: number;
  /** What the answer may be. Default both: `["image", "video"]`. */
  accept?: MediaKind[];
}

export interface FrameOptions {
  /** How many frames to keep. */
  count: number;
  /**
   * Spread the frames over this many seconds: the first at once, the last at
   * the end. 0 (the default) keeps the next `count` frames as they come.
   */
  windowSeconds?: number;
  /** A new or empty folder for the frames, `frame-01.jpg` and on. */
  dir: string;
  /** Give up after this long. Default the window plus 20 s. */
  timeoutMs?: number;
  /** Largest frame to accept. Default 16 MiB. */
  maxFrameBytes?: number;
}

// ---------------------------------------------------------------------------
// The host and its grants
// ---------------------------------------------------------------------------

function hostBase(): string {
  const url = (process.env.SIA_DAEMON_URL ?? "").trim() || DEFAULT_HOST_URL;
  return url.replace(/\/+$/, "");
}

function hostToken(): string {
  return (process.env.SIA_DAEMON_TOKEN ?? "").trim();
}

function isHostOrigin(url: URL): boolean {
  return url.origin === new URL(hostBase()).origin;
}

function isDotSegment(segment: string): boolean {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // Not valid percent-encoding: judge it as written.
  }
  return decoded.split("\\").some((part) => part === "." || part === "..");
}

/**
 * The URL of `path` (with any query) on the device granted as `name`.
 * Refuses a path with `.` or `..` segments, which could leave the grant.
 */
export function egressUrl(name: string, path: string): string {
  if (typeof name !== "string" || name.trim() === "") {
    throw new Error("egressUrl: a grant name is required");
  }
  const raw = typeof path === "string" ? path : "";
  const cut = raw.search(/[?#]/);
  const pathname = cut < 0 ? raw : raw.slice(0, cut);
  const suffix = cut < 0 ? "" : raw.slice(cut);
  const segments = pathname.replace(/^\/+/, "").split("/");
  if (segments.some(isDotSegment)) {
    throw new Error(
      `egressUrl: path ${JSON.stringify(raw)} must not contain "." or ".." segments`,
    );
  }
  return `${hostBase()}/egress/${encodeURIComponent(name.trim())}/${segments.join("/")}${suffix}`;
}

/** How an error names a URL: the grant and path, never the query. */
function where(url: URL): string {
  if (isHostOrigin(url) && url.pathname.startsWith("/egress/")) {
    const [, , name = "", ...rest] = url.pathname.split("/");
    let shown = name;
    try {
      shown = decodeURIComponent(name);
    } catch {
      // Show it as written.
    }
    return `grant "${shown}" at /${rest.join("/")}`;
  }
  return `${url.origin}${url.pathname}`;
}

function parseTarget(url: string | URL): URL {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new Error(`not a URL: ${JSON.stringify(String(url))}`);
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new Error(
      `only http and https are supported, not ${target.protocol.replace(/:$/, "")}`,
    );
  }
  return target;
}

/**
 * A request through a grant, as `fetch` would make it, for what the other
 * functions do not cover (a recorder's list of clips, say). The host token
 * is added only for the host's own origin, and a redirect is returned as it
 * is, never followed. Check `ok` and the content type yourself.
 */
export async function fetchDevice(
  url: string | URL,
  init: RequestInit = {},
): Promise<Response> {
  const target = parseTarget(url);
  const headers = new Headers(init.headers);
  if (isHostOrigin(target)) {
    const token = hostToken();
    if (!token) {
      throw new Error(
        "this agent has no host token (SIA_DAEMON_TOKEN), so it cannot use a grant",
      );
    }
    headers.set("authorization", `Bearer ${token}`);
  }
  try {
    return await fetch(target, { ...init, headers, redirect: "manual" });
  } catch (error) {
    if (isAbort(error)) throw error;
    const cause = (error as { cause?: { code?: unknown } }).cause;
    const code = typeof cause?.code === "string" ? ` (${cause.code})` : "";
    throw new Error(`could not reach ${where(target)}${code}`, {
      cause: error,
    });
  }
}

function isAbort(error: unknown): boolean {
  const name = (error as { name?: unknown })?.name;
  return name === "AbortError" || name === "TimeoutError";
}

/** Close an answer we will not read, so its connection is not left open. */
async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Already closed.
  }
}

/** An error for an answer that is not a 2xx: status and type, no body. */
function refusal(res: Response, url: URL): Error {
  const type = res.headers.get("content-type") || "no content type";
  let hint = "";
  if (res.status >= 300 && res.status < 400) {
    hint = ": a redirect, often to a login page; it is not followed";
  } else if (res.status === 401 || res.status === 403) {
    hint =
      ": refused; a login the device needs is set on the grant by its owner";
  } else if (res.status === 404 && isHostOrigin(url)) {
    hint = ": no such grant, or no such path on the device";
  }
  return new Error(
    `${where(url)} answered HTTP ${res.status} (${type})${hint}`,
  );
}

/**
 * The devices and services this agent has a grant for. Throws when the host
 * does not list them: then which grants exist is unknown, not none.
 */
export async function listGrants(timeoutMs = 10_000): Promise<Grant[]> {
  const target = new URL(`${hostBase()}/egress`);
  let res: Response;
  try {
    res = await fetchDevice(target, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (isAbort(error)) {
      throw new Error(`the host did not answer within ${timeoutMs / 1000} s`, {
        cause: error,
      });
    }
    throw error;
  }
  if (res.status === 404 || res.status === 405) {
    await discard(res);
    throw new Error(
      `this host does not list grants (HTTP ${res.status}), so which ones you have is unknown`,
    );
  }
  if (!res.ok) {
    await discard(res);
    throw refusal(res, target);
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new Error("the host's list of grants is not JSON");
  }
  const list =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).upstreams
      : undefined;
  if (!Array.isArray(list)) {
    throw new Error("the host's list of grants has no upstreams array");
  }
  const grants: Grant[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const { name, host } = entry as Record<string, unknown>;
    if (typeof name === "string" && name !== "") {
      grants.push({ name, host: typeof host === "string" ? host : "" });
    }
  }
  return grants;
}

// ---------------------------------------------------------------------------
// Snapshots and clips
// ---------------------------------------------------------------------------

/** The media type without parameters, lower case; "" when there is none. */
function mediaType(header: string | null): string {
  return (header ?? "").split(";")[0].trim().toLowerCase();
}

const startsWith = (bytes: Uint8Array, prefix: number[], at = 0): boolean =>
  bytes.length >= at + prefix.length &&
  prefix.every((byte, i) => bytes[at + i] === byte);

const ascii = (text: string): number[] =>
  Array.from(text, (c) => c.charCodeAt(0));

/** What the first bytes of a file say it is, when the answer did not. */
function sniff(
  head: Uint8Array,
): { kind: MediaKind; type: string } | undefined {
  if (startsWith(head, [0xff, 0xd8, 0xff])) {
    return { kind: "image", type: "image/jpeg" };
  }
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47])) {
    return { kind: "image", type: "image/png" };
  }
  if (startsWith(head, ascii("RIFF")) && startsWith(head, ascii("WEBP"), 8)) {
    return { kind: "image", type: "image/webp" };
  }
  if (startsWith(head, ascii("ftyp"), 4)) {
    return { kind: "video", type: "video/mp4" };
  }
  if (startsWith(head, [0x1a, 0x45, 0xdf, 0xa3])) {
    return { kind: "video", type: "video/webm" };
  }
  return undefined;
}

function checkPositive(value: number, what: string): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${what} must be a number above 0, got ${value}`);
  }
}

/**
 * Save a snapshot or a clip to `file`, streamed to disk. Refuses an answer
 * that is not a picture or a video (a login page), and stops and deletes the
 * file past `maxBytes`.
 */
export async function download(
  url: string | URL,
  file: string,
  options: DownloadOptions = {},
): Promise<Saved> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const accept = options.accept ?? ["image", "video"];
  checkPositive(maxBytes, "maxBytes");
  checkPositive(timeoutMs, "timeoutMs");
  if (typeof file !== "string" || file === "") {
    throw new Error("download: a file path is required");
  }
  const target = parseTarget(url);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let written = 0;
  try {
    const res = await fetchDevice(target, { signal: controller.signal });
    if (!res.ok) {
      await discard(res);
      throw refusal(res, target);
    }
    const declared = mediaType(res.headers.get("content-type"));
    const length = Number(res.headers.get("content-length"));
    if (Number.isFinite(length) && length > maxBytes) {
      await discard(res);
      throw new Error(
        `${where(target)} is ${length} bytes, over the ${maxBytes} byte limit (pass a larger maxBytes, or ask for a shorter clip)`,
      );
    }
    const untyped =
      declared === "" ||
      declared === "application/octet-stream" ||
      declared === "binary/octet-stream";
    const refuse = (kind: MediaKind | undefined): Error => {
      const hint = declared.startsWith("multipart/")
        ? ": a live stream, so use readFrames()"
        : kind === undefined
          ? " (a login or error page?)"
          : "";
      return new Error(
        `${where(target)} answered ${declared || "no content type"}, not ${accept.join(" or ")}${hint}`,
      );
    };
    let kind: MediaKind | undefined = declared.startsWith("image/")
      ? "image"
      : declared.startsWith("video/")
        ? "video"
        : undefined;
    if (!untyped && (kind === undefined || !accept.includes(kind))) {
      await discard(res);
      throw refuse(kind);
    }
    if (!res.body) {
      throw new Error(`${where(target)} answered with no body`);
    }
    reader = res.body.getReader();

    // An untyped answer is judged by its first bytes.
    const held: Uint8Array[] = [];
    let ended = false;
    let contentType = declared;
    if (untyped) {
      let heldBytes = 0;
      while (heldBytes < 16) {
        const { done, value } = await reader.read();
        if (done) {
          ended = true;
          break;
        }
        held.push(value);
        heldBytes += value.length;
      }
      const sniffed = sniff(Buffer.concat(held));
      kind = sniffed?.kind;
      if (kind === undefined || !accept.includes(kind)) throw refuse(kind);
      contentType = sniffed!.type;
    }

    await mkdir(dirname(file), { recursive: true });
    handle = await open(file, "w");
    const take = async (chunk: Uint8Array): Promise<void> => {
      written += chunk.length;
      if (written > maxBytes) {
        throw new Error(
          `${where(target)} sent more than ${maxBytes} bytes, so the download stopped (pass a larger maxBytes, or ask for a shorter clip)`,
        );
      }
      await handle!.write(chunk);
    };
    for (const chunk of held) await take(chunk);
    while (!ended) {
      const { done, value } = await reader.read();
      if (done) break;
      await take(value);
    }
    await handle.close();
    handle = undefined;
    return { path: file, bytes: written, contentType };
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined);
      handle = undefined;
      await rm(file, { force: true });
    }
    if (timedOut) {
      throw new Error(
        `${where(target)} took longer than ${timeoutMs / 1000} s, so the download stopped`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
    await reader?.cancel().catch(() => undefined);
    controller.abort();
  }
}

// ---------------------------------------------------------------------------
// MJPEG streams (multipart/x-mixed-replace)
// ---------------------------------------------------------------------------

const DASH = 0x2d;
const CR = 0x0d;
const LF = 0x0a;
const MAX_HEADER_BYTES = 64 * 1024;

/**
 * The boundary named in a multipart content type, without leading dashes;
 * `undefined` when it names none. Quoted or bare, with or without `--`.
 */
export function boundaryOf(contentType: string | null): string | undefined {
  const match = (contentType ?? "").match(
    /boundary\s*=\s*(?:"([^"]*)"|([^;,\s]+))/i,
  );
  const value = (match?.[1] ?? match?.[2] ?? "").trim().replace(/^-+/, "");
  return value === "" ? undefined : value;
}

/**
 * Splits a multipart stream into parts as its bytes arrive, in chunks of any
 * size. Takes what cameras send: a boundary line with or without its `--`,
 * CRLF or LF line endings, a `Content-Length` per part or none (the part then
 * ends at the next boundary, trimmed to its JPEG markers), and parts with no
 * headers. With no boundary given, it takes the first `--` line it sees.
 */
export class MultipartReader {
  private buffer: Buffer = Buffer.alloc(0);
  private token: Buffer | undefined;
  private state: "boundary" | "headers" | "body" | "done" = "boundary";
  private headers: Record<string, string> = {};
  private length = -1;
  /** Whether the buffer's first byte starts a line. */
  private zeroIsLineStart = true;
  /** Where a body's search for the next boundary picks up. */
  private searchFrom = 0;
  private readonly maxPartBytes: number;

  constructor(boundary?: string, maxPartBytes: number = MAX_FRAME_BYTES) {
    const value = (boundary ?? "").trim().replace(/^-+/, "");
    this.token = value === "" ? undefined : Buffer.from(value, "latin1");
    this.maxPartBytes = maxPartBytes;
  }

  /** Add bytes; returns every part they complete. */
  push(chunk: Uint8Array): Part[] {
    const parts: Part[] = [];
    if (this.state === "done") return parts;
    this.buffer =
      this.buffer.length === 0
        ? Buffer.from(chunk)
        : Buffer.concat([this.buffer, chunk]);
    while (this.step(parts)) {
      // Keep going while a step makes progress.
    }
    if (this.buffer.length > this.maxPartBytes + MAX_HEADER_BYTES) {
      throw new Error(
        `no part ended within ${this.maxPartBytes} bytes: is this an MJPEG stream?`,
      );
    }
    return parts;
  }

  private step(parts: Part[]): boolean {
    switch (this.state) {
      case "boundary":
        return this.readBoundary();
      case "headers":
        return this.readHeaders();
      case "body":
        return this.readBody(parts);
      default:
        return false;
    }
  }

  /**
   * Where the next boundary line starts at or after `from` (its dashes
   * included), and where its token ends; `undefined` when none has fully
   * arrived. A token counts when it has two dashes before it or starts a
   * line, and is followed by a line end, dashes or white space.
   */
  private findDelimiter(
    from: number,
  ): { start: number; end: number } | undefined {
    const token = this.token!;
    let at = from;
    for (;;) {
      const i = this.buffer.indexOf(token, at);
      if (i < 0) return undefined;
      const end = i + token.length;
      if (end >= this.buffer.length) return undefined;
      let start = i;
      while (start > 0 && this.buffer[start - 1] === DASH) start--;
      const dashes = i - start;
      const atLineStart =
        start === 0 ? this.zeroIsLineStart : this.buffer[start - 1] === LF;
      const next = this.buffer[end];
      const ends =
        next === CR ||
        next === LF ||
        next === DASH ||
        next === 0x20 ||
        next === 0x09;
      if ((dashes >= 2 || atLineStart) && ends) {
        return { start, end };
      }
      at = i + 1;
    }
  }

  private readBoundary(): boolean {
    if (this.token === undefined && !this.learnToken()) return false;
    const found = this.findDelimiter(0);
    if (found === undefined) {
      // Drop what cannot hold a boundary yet; keep a tail that might.
      const cut = this.buffer.length - (this.token!.length + 8);
      if (cut > 0) {
        this.zeroIsLineStart = this.buffer[cut - 1] === LF;
        this.buffer = this.buffer.subarray(cut);
      }
      return false;
    }
    const eol = this.buffer.indexOf(LF, found.end);
    if (eol < 0) return false;
    const closing =
      this.buffer[found.end] === DASH && this.buffer[found.end + 1] === DASH;
    this.buffer = this.buffer.subarray(eol + 1);
    this.zeroIsLineStart = true;
    if (closing) {
      this.state = "done";
      this.buffer = Buffer.alloc(0);
      return false;
    }
    this.state = "headers";
    return true;
  }

  /** Take the boundary from the first line that starts with `--`. */
  private learnToken(): boolean {
    for (let p = 0; p + 1 < this.buffer.length; p++) {
      const lineStart = p === 0 || this.buffer[p - 1] === LF;
      if (
        !lineStart ||
        this.buffer[p] !== DASH ||
        this.buffer[p + 1] !== DASH
      ) {
        continue;
      }
      const eol = this.buffer.indexOf(LF, p);
      if (eol < 0) return false;
      const value = this.buffer
        .toString("latin1", p, eol)
        .trim()
        .replace(/^-+/, "");
      if (value !== "") {
        this.token = Buffer.from(value, "latin1");
        return true;
      }
    }
    return false;
  }

  private readHeaders(): boolean {
    this.headers = {};
    this.length = -1;
    // A part that starts straight with a JPEG has no headers.
    if (this.buffer.length < 2) return false;
    if (this.buffer[0] === 0xff && this.buffer[1] === 0xd8) {
      this.searchFrom = 0;
      this.state = "body";
      return true;
    }
    const headers: Record<string, string> = {};
    let pos = 0;
    for (;;) {
      const eol = this.buffer.indexOf(LF, pos);
      if (eol < 0) {
        if (this.buffer.length > MAX_HEADER_BYTES) {
          throw new Error(
            "a part's headers did not end: is this an MJPEG stream?",
          );
        }
        return false;
      }
      let line = this.buffer.toString("latin1", pos, eol);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      pos = eol + 1;
      if (line.trim() === "") break;
      const colon = line.indexOf(":");
      if (colon > 0) {
        headers[line.slice(0, colon).trim().toLowerCase()] = line
          .slice(colon + 1)
          .trim();
      }
    }
    this.buffer = this.buffer.subarray(pos);
    this.zeroIsLineStart = true;
    this.searchFrom = 0;
    this.headers = headers;
    const declared = headers["content-length"];
    const length = declared === undefined ? NaN : Number(declared);
    if (Number.isInteger(length) && length >= 0) {
      if (length > this.maxPartBytes) {
        throw new Error(
          `a part of ${length} bytes is over the ${this.maxPartBytes} byte limit`,
        );
      }
      this.length = length;
    }
    this.state = "body";
    return true;
  }

  private readBody(parts: Part[]): boolean {
    if (this.length >= 0) {
      if (this.buffer.length < this.length) return false;
      parts.push({
        headers: this.headers,
        body: Buffer.from(this.buffer.subarray(0, this.length)),
      });
      this.buffer = this.buffer.subarray(this.length);
      this.state = "boundary";
      return true;
    }
    if (this.token === undefined) return false;
    const found = this.findDelimiter(this.searchFrom);
    if (found === undefined) {
      // Search again only where a boundary could still start.
      this.searchFrom = Math.max(0, this.buffer.length - this.token.length - 1);
      return false;
    }
    let end = found.start;
    if (end > 0 && this.buffer[end - 1] === LF) end--;
    if (end > 0 && this.buffer[end - 1] === CR) end--;
    let body = this.buffer.subarray(0, end);
    const soi = body.indexOf(Buffer.from([0xff, 0xd8]));
    const eoi = body.lastIndexOf(Buffer.from([0xff, 0xd9]));
    if (soi >= 0 && eoi > soi) body = body.subarray(soi, eoi + 2);
    parts.push({ headers: this.headers, body: Buffer.from(body) });
    this.buffer = this.buffer.subarray(found.start);
    this.searchFrom = 0;
    this.state = "boundary";
    return true;
  }
}

function extensionOf(part: Part): string {
  const type = mediaType(part.headers["content-type"] ?? null);
  if (type === "image/png") return "png";
  if (type === "image/jpeg" || type === "image/jpg") return "jpg";
  const sniffed = sniff(part.body);
  return sniffed?.type === "image/png" ? "png" : "jpg";
}

/**
 * Read `count` frames from an MJPEG stream into `dir`, spread over
 * `windowSeconds`, then close the connection. Returns each frame's path and
 * when it arrived, in order; fewer than `count` when the stream ended or the
 * time ran out first. Set the `execute_code` timeout above the window.
 */
export async function readFrames(
  url: string | URL,
  options: FrameOptions,
): Promise<Frame[]> {
  const { count, dir } = options;
  const windowSeconds = options.windowSeconds ?? 0;
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`count must be a whole number of at least 1, got ${count}`);
  }
  if (
    typeof windowSeconds !== "number" ||
    !Number.isFinite(windowSeconds) ||
    windowSeconds < 0
  ) {
    throw new Error(`windowSeconds must be 0 or more, got ${windowSeconds}`);
  }
  if (typeof dir !== "string" || dir === "") {
    throw new Error("readFrames: a dir for the frames is required");
  }
  const windowMs = windowSeconds * 1000;
  const timeoutMs = options.timeoutMs ?? windowMs + 20_000;
  checkPositive(timeoutMs, "timeoutMs");
  const target = parseTarget(url);

  const existing = await readdir(dir).catch(() => [] as string[]);
  if (existing.length > 0) {
    throw new Error(
      `${dir} already holds files: use a new folder for each look, so only this look's frames are in it`,
    );
  }
  await mkdir(dir, { recursive: true });

  const ticks = Array.from({ length: count }, (_, i) =>
    count === 1 ? 0 : (i * windowMs) / (count - 1),
  );
  const width = Math.max(2, String(count).length);
  const frames: Frame[] = [];
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const res = await fetchDevice(target, { signal: controller.signal });
    if (!res.ok) {
      await discard(res);
      throw refusal(res, target);
    }
    const type = res.headers.get("content-type") ?? "";
    if (!/^\s*multipart\//i.test(type)) {
      await discard(res);
      const hint = /^\s*image\//i.test(type)
        ? ": it is one picture, so use download()"
        : "";
      throw new Error(
        `${where(target)} answered ${mediaType(type) || "no content type"}, not a multipart (MJPEG) stream${hint}`,
      );
    }
    if (!res.body) {
      throw new Error(`${where(target)} answered with no body`);
    }
    const parts = new MultipartReader(
      boundaryOf(type),
      options.maxFrameBytes ?? MAX_FRAME_BYTES,
    );
    const started = Date.now();
    reader = res.body.getReader();
    reading: while (frames.length < count) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const part of parts.push(value)) {
        const atMs = Date.now() - started;
        if (atMs < ticks[frames.length] || part.body.length === 0) continue;
        const name = `frame-${String(frames.length + 1).padStart(width, "0")}.${extensionOf(part)}`;
        const path = join(dir, name);
        await writeFile(path, part.body);
        frames.push({ path, atMs });
        if (frames.length === count) break reading;
      }
    }
  } catch (error) {
    if (!timedOut) throw error;
    if (frames.length === 0) {
      throw new Error(
        `no frame came from ${where(target)} within ${timeoutMs / 1000} s`,
        { cause: error },
      );
    }
  } finally {
    clearTimeout(timer);
    await reader?.cancel().catch(() => undefined);
    controller.abort();
  }
  if (frames.length === 0) {
    throw new Error(`${where(target)} ended before it sent a frame`);
  }
  return frames;
}
