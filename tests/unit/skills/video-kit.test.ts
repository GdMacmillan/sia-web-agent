/**
 * The video skill's kit, against two loopback servers started here: one
 * stands in for the host (its `/egress` list and a granted camera behind
 * `/egress/cam/`), the other is any other origin. Covers snapshots and clips,
 * MJPEG streams in the framings cameras send, the reader closing the
 * connection once it has its frames, and where the host token goes.
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import * as kit from "../../../skills/video/kit.js";
import { getProjectRoot } from "../../../src/utils/path-utils.js";

const TOKEN = "test-token";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A stand-in JPEG: its markers, a sequence number at byte 4, filler. */
function jpeg(seq: number, extra: Buffer = Buffer.alloc(0)): Buffer {
  const id = Buffer.alloc(4);
  id.writeUInt32BE(seq);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    id,
    extra,
    Buffer.alloc(24, 0x11),
    Buffer.from([0xff, 0xd9]),
  ]);
}

const seqOf = (body: Buffer): number => body.readUInt32BE(4);

/** A stand-in PNG: its signature, then a sequence number and filler. */
function png(seq: number): Buffer {
  const id = Buffer.alloc(4);
  id.writeUInt32BE(seq);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    id,
    Buffer.alloc(16, 0x22),
  ]);
}

/** A boundary line inside a frame, which a Content-Length must step over. */
const FAKE_BOUNDARY = Buffer.from("\r\n--frame\r\n");

function withLength(
  delimiter: string,
  eol: string,
  type: string,
  body: Buffer,
): Buffer {
  return Buffer.concat([
    Buffer.from(
      `${delimiter}${eol}Content-Type: ${type}${eol}Content-Length: ${body.length}${eol}${eol}`,
    ),
    body,
    Buffer.from(eol),
  ]);
}

function withoutLength(delimiter: string, eol: string, body: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`${delimiter}${eol}Content-Type: image/jpeg${eol}${eol}`),
    body,
    Buffer.from(eol),
  ]);
}

interface Variant {
  contentType: string;
  /** What a frame's file should hold. */
  payload(seq: number): Buffer;
  /** The bytes of one part on the wire. */
  part(seq: number): Buffer;
  close: string;
}

const MIXED = "multipart/x-mixed-replace";

const VARIANTS: Record<string, Variant> = {
  standard: {
    contentType: `${MIXED}; boundary=frame`,
    payload: (n) => jpeg(n, FAKE_BOUNDARY),
    part: (n) =>
      withLength("--frame", "\r\n", "image/jpeg", jpeg(n, FAKE_BOUNDARY)),
    close: "--frame--\r\n",
  },
  quoted: {
    contentType: `${MIXED};boundary="--myboundary"`,
    payload: (n) => jpeg(n),
    part: (n) => withoutLength("--myboundary", "\r\n", jpeg(n)),
    close: "--myboundary--\r\n",
  },
  dashedParameter: {
    contentType: `${MIXED}; boundary=--frame`,
    payload: (n) => jpeg(n, FAKE_BOUNDARY),
    part: (n) =>
      withLength("----frame", "\r\n", "image/jpeg", jpeg(n, FAKE_BOUNDARY)),
    close: "----frame--\r\n",
  },
  lineFeeds: {
    contentType: `${MIXED}; boundary=frame`,
    payload: (n) => jpeg(n, FAKE_BOUNDARY),
    part: (n) =>
      withLength("--frame", "\n", "image/jpeg", jpeg(n, FAKE_BOUNDARY)),
    close: "--frame--\n",
  },
  noLength: {
    contentType: `${MIXED}; boundary=frame`,
    payload: (n) => jpeg(n),
    part: (n) => withoutLength("--frame", "\r\n", jpeg(n)),
    close: "--frame--\r\n",
  },
  noLengthLineFeeds: {
    contentType: `${MIXED}; boundary=frame`,
    payload: (n) => jpeg(n),
    part: (n) => withoutLength("--frame", "\n", jpeg(n)),
    close: "--frame--\n",
  },
  bareBoundary: {
    contentType: `${MIXED}; boundary=frame`,
    payload: (n) => jpeg(n),
    part: (n) => withoutLength("frame", "\r\n", jpeg(n)),
    close: "frame--\r\n",
  },
  emptyHeaders: {
    contentType: `${MIXED}; boundary=frame`,
    payload: (n) => jpeg(n),
    part: (n) =>
      Buffer.concat([
        Buffer.from("--frame\r\n\r\n"),
        jpeg(n),
        Buffer.from("\r\n"),
      ]),
    close: "--frame--\r\n",
  },
  noHeaders: {
    contentType: `${MIXED}; boundary=frame`,
    payload: (n) => jpeg(n),
    part: (n) =>
      Buffer.concat([Buffer.from("--frame\r\n"), jpeg(n), Buffer.from("\r\n")]),
    close: "--frame--\r\n",
  },
  noBoundaryParameter: {
    contentType: MIXED,
    payload: (n) => jpeg(n, FAKE_BOUNDARY),
    part: (n) =>
      withLength("--frame", "\r\n", "image/jpeg", jpeg(n, FAKE_BOUNDARY)),
    close: "--frame--\r\n",
  },
  png: {
    contentType: `${MIXED}; boundary=frame`,
    payload: (n) => png(n),
    part: (n) => withLength("--frame", "\r\n", "image/png", png(n)),
    close: "--frame--\r\n",
  },
};

/** A stand-in MP4: `ftyp` at byte 4, then a byte pattern. */
const CLIP = Buffer.alloc(200_000);
CLIP.write("ftypisom", 4, "latin1");
for (let i = 12; i < CLIP.length; i++) CLIP[i] = i % 251;

// ---------------------------------------------------------------------------
// Loopback servers
// ---------------------------------------------------------------------------

/** One request a server saw, and whether its connection has closed. */
interface Seen {
  path: string;
  authorization?: string;
  closed: boolean;
  /** Frames or chunks sent so far, for the streaming routes. */
  sent: number;
}

type Handler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  seen: Seen,
) => void;

interface Running {
  server: Server;
  base: string;
  seen: Seen[];
}

async function start(handler: Handler): Promise<Running> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://loopback");
    const entry: Seen = {
      path: url.pathname,
      authorization: req.headers.authorization,
      closed: false,
      sent: 0,
    };
    seen.push(entry);
    res.on("close", () => {
      entry.closed = true;
    });
    handler(req, res, url, entry);
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}`, seen };
}

async function stop(running: Running): Promise<void> {
  running.server.closeAllConnections();
  await new Promise((resolve) => running.server.close(resolve));
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const nextTurn = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(10);
  }
}

/** Send a variant's parts until the reader leaves or `limit` is reached. */
async function serveStream(
  res: ServerResponse,
  url: URL,
  seen: Seen,
): Promise<void> {
  const variant = VARIANTS[url.searchParams.get("v") ?? "standard"];
  const every = Number(url.searchParams.get("every") ?? "10");
  const step = Number(url.searchParams.get("chunk") ?? "0");
  const limit = Number(url.searchParams.get("limit") ?? "100000");
  res.writeHead(200, {
    "content-type": variant.contentType,
    "cache-control": "no-cache",
  });
  let seq = 0;
  while (!seen.closed && seq < limit) {
    const bytes = variant.part(seq++);
    const size = step > 0 ? step : bytes.length;
    for (let i = 0; i < bytes.length && !seen.closed; i += size) {
      res.write(bytes.subarray(i, i + size));
      if (size < bytes.length) await nextTurn();
    }
    seen.sent = seq;
    await sleep(every);
  }
  if (!seen.closed) res.end(variant.close);
}

let grantsAnswer: "list" | "missing" = "list";

const camera: Handler = (req, res, url, seen) => {
  const route = url.pathname;
  if (route === "/egress") {
    if (grantsAnswer === "missing") {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        upstreams: [
          { name: "cam", host: "192.168.1.20:80" },
          { name: "", host: "nameless" },
          "not an entry",
        ],
      }),
    );
    return;
  }
  const at = route.replace(/^\/egress\/cam/, "");
  switch (at) {
    case "/snapshot.jpg": {
      const body = jpeg(7);
      res.writeHead(200, {
        "content-type": "image/jpeg",
        "content-length": body.length,
      });
      res.end(body);
      return;
    }
    case "/clip.mp4": {
      res.writeHead(200, {
        "content-type": "video/mp4",
        "content-length": CLIP.length,
      });
      void (async () => {
        for (let i = 0; i < CLIP.length && !seen.closed; i += 16_384) {
          res.write(CLIP.subarray(i, i + 16_384));
          await nextTurn();
        }
        res.end();
      })();
      return;
    }
    case "/untyped.jpg":
      res.writeHead(200).end(jpeg(3));
      return;
    case "/untyped.txt":
      res.writeHead(200).end("hello, this is not a picture");
      return;
    case "/login":
      res
        .writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end("<html>SECRET-BODY</html>");
      return;
    case "/error":
      res
        .writeHead(500, { "content-type": "text/html" })
        .end("<html>SECRET-BODY</html>");
      return;
    case "/private":
      res
        .writeHead(401, {
          "content-type": "text/plain",
          "www-authenticate": 'Basic realm="camera"',
        })
        .end("SECRET-BODY");
      return;
    case "/redirect":
      res
        .writeHead(302, { location: `${other.base}/landing.jpg` })
        .end("SECRET-BODY");
      return;
    case "/endless.mp4": {
      res.writeHead(200, { "content-type": "video/mp4" });
      const chunk = Buffer.concat([CLIP.subarray(0, 12), Buffer.alloc(8_180)]);
      void (async () => {
        while (!seen.closed) {
          res.write(chunk);
          seen.sent++;
          await nextTurn();
        }
      })();
      return;
    }
    case "/hang.mp4":
      res.writeHead(200, { "content-type": "video/mp4" });
      res.flushHeaders();
      return;
    case "/hang-stream":
      res.writeHead(200, { "content-type": `${MIXED}; boundary=frame` });
      res.flushHeaders();
      return;
    case "/stream":
      void serveStream(res, url, seen);
      return;
    default:
      res.writeHead(404, { "content-type": "text/plain" }).end("no route");
  }
};

let host: Running;
let other: Running;
let dir: string;
const savedEnv = {
  url: process.env.SIA_DAEMON_URL,
  token: process.env.SIA_DAEMON_TOKEN,
};
let looks = 0;

/** A new folder for one look. */
const lookDir = (): string => path.join(dir, `look-${++looks}`);

const cam = (route: string): string => kit.egressUrl("cam", route);

const lastSeen = (running: Running, route: string): Seen => {
  const matches = running.seen.filter((s) => s.path === route);
  if (matches.length === 0) throw new Error(`no request for ${route}`);
  return matches[matches.length - 1];
};

/** The message a promise rejects with. */
async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected a rejection");
}

beforeAll(async () => {
  host = await start(camera);
  other = await start((_req, res) => {
    const body = jpeg(1);
    res.writeHead(200, { "content-type": "image/jpeg" }).end(body);
  });
  process.env.SIA_DAEMON_URL = `${host.base}/`;
  process.env.SIA_DAEMON_TOKEN = ` ${TOKEN} `;
  dir = mkdtempSync(path.join(tmpdir(), "video-kit-"));
});

afterAll(async () => {
  await stop(host);
  await stop(other);
  rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of [
    ["SIA_DAEMON_URL", savedEnv.url],
    ["SIA_DAEMON_TOKEN", savedEnv.token],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("video kit", () => {
  describe("the file itself", () => {
    // The code without its block comments (the header shows a usage example).
    const source = readFileSync(
      path.join(getProjectRoot(), "skills", "video", "kit.ts"),
      "utf-8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");

    it("imports only Node built-ins, so it loads from any directory", () => {
      const specifiers = [...source.matchAll(/from "([^"]+)"/g)].map(
        (m) => m[1],
      );
      expect(specifiers.length).toBeGreaterThan(0);
      expect(specifiers.filter((s) => !s.startsWith("node:"))).toEqual([]);
      expect(source).not.toMatch(/\bimport\(/);
      expect(source).not.toMatch(/\brequire\(/);
    });
  });

  describe("egressUrl", () => {
    it("builds a grant's URL on the host, keeping the query", () => {
      expect(kit.egressUrl("cam", "/snapshot.jpg")).toBe(
        `${host.base}/egress/cam/snapshot.jpg`,
      );
      expect(kit.egressUrl("cam", "stream?fps=2")).toBe(
        `${host.base}/egress/cam/stream?fps=2`,
      );
      expect(kit.egressUrl("front door", "")).toBe(
        `${host.base}/egress/front%20door/`,
      );
    });

    it("uses the default host address when none is set", () => {
      const before = process.env.SIA_DAEMON_URL;
      delete process.env.SIA_DAEMON_URL;
      try {
        expect(kit.egressUrl("cam", "/a")).toBe(
          "http://127.0.0.1:7700/egress/cam/a",
        );
      } finally {
        process.env.SIA_DAEMON_URL = before;
      }
    });

    it.each(["../admin", "/a/../b", "%2e%2e/x", "a/.", "..\\x"])(
      "refuses a path that could leave the grant: %s",
      (route) => {
        expect(() => kit.egressUrl("cam", route)).toThrow(/"\." or "\.\."/);
      },
    );

    it("requires a grant name", () => {
      expect(() => kit.egressUrl(" ", "/x")).toThrow(/grant name/);
    });
  });

  describe("listGrants", () => {
    it("returns the host's grants, skipping malformed entries", async () => {
      await expect(kit.listGrants()).resolves.toEqual([
        { name: "cam", host: "192.168.1.20:80" },
      ]);
      expect(lastSeen(host, "/egress").authorization).toBe(`Bearer ${TOKEN}`);
    });

    it("says the list is unknown, not empty, when the host has none", async () => {
      grantsAnswer = "missing";
      try {
        await expect(kit.listGrants()).rejects.toThrow(/unknown/);
      } finally {
        grantsAnswer = "list";
      }
    });

    it("refuses to call the host without a token, before any request", async () => {
      const before = host.seen.length;
      process.env.SIA_DAEMON_TOKEN = "  ";
      try {
        await expect(kit.listGrants()).rejects.toThrow(/no host token/);
      } finally {
        process.env.SIA_DAEMON_TOKEN = TOKEN;
      }
      expect(host.seen.length).toBe(before);
    });
  });

  describe("the host token", () => {
    it("goes to the host only, and replaces a caller's own", async () => {
      const res = await kit.fetchDevice(cam("/snapshot.jpg"), {
        headers: { authorization: "Basic c29tZW9uZQ==" },
      });
      await res.arrayBuffer();
      expect(lastSeen(host, "/egress/cam/snapshot.jpg").authorization).toBe(
        `Bearer ${TOKEN}`,
      );

      const away = await kit.fetchDevice(`${other.base}/elsewhere.jpg`);
      await away.arrayBuffer();
      expect(lastSeen(other, "/elsewhere.jpg").authorization).toBeUndefined();
    });

    it("never appears in an error", async () => {
      const messages = await Promise.all([
        failure(kit.download(cam("/error"), path.join(dir, "e1.jpg"))),
        failure(kit.download(cam("/private"), path.join(dir, "e2.jpg"))),
        failure(kit.download(cam("/redirect"), path.join(dir, "e3.jpg"))),
        failure(kit.readFrames(cam("/login"), { count: 1, dir: lookDir() })),
      ]);
      for (const message of messages) {
        expect(message).not.toContain(TOKEN);
        expect(message).not.toContain("SECRET-BODY");
      }
    });
  });

  describe("download", () => {
    it("saves a snapshot", async () => {
      const file = path.join(dir, "snap", "front.jpg");
      const saved = await kit.download(cam("/snapshot.jpg"), file);
      expect(saved).toEqual({
        path: file,
        bytes: jpeg(7).length,
        contentType: "image/jpeg",
      });
      expect(readFileSync(file).equals(jpeg(7))).toBe(true);
    });

    it("streams a clip to disk whole", async () => {
      const file = path.join(dir, "clip.mp4");
      const saved = await kit.download(cam("/clip.mp4"), file);
      expect(saved.bytes).toBe(CLIP.length);
      expect(saved.contentType).toBe("video/mp4");
      expect(readFileSync(file).equals(CLIP)).toBe(true);
    });

    it("judges an untyped answer by its first bytes", async () => {
      const file = path.join(dir, "untyped.jpg");
      const saved = await kit.download(cam("/untyped.jpg"), file);
      expect(saved.contentType).toBe("image/jpeg");
      expect(readFileSync(file).equals(jpeg(3))).toBe(true);

      const text = path.join(dir, "untyped.txt");
      const message = await failure(kit.download(cam("/untyped.txt"), text));
      expect(message).toMatch(/no content type, not image or video/);
      expect(existsSync(text)).toBe(false);
    });

    it("refuses a login page with its type, never its body", async () => {
      const file = path.join(dir, "login.jpg");
      const message = await failure(kit.download(cam("/login"), file));
      expect(message).toBe(
        'grant "cam" at /login answered text/html, not image or video (a login or error page?)',
      );
      expect(existsSync(file)).toBe(false);
    });

    it("names the status and type of a refusal, with a hint", async () => {
      const file = path.join(dir, "refused.jpg");
      expect(await failure(kit.download(cam("/error"), file))).toBe(
        'grant "cam" at /error answered HTTP 500 (text/html)',
      );
      expect(await failure(kit.download(cam("/private"), file))).toMatch(
        /HTTP 401 \(text\/plain\): refused; a login the device needs is set on the grant/,
      );
      expect(await failure(kit.download(cam("/missing"), file))).toMatch(
        /HTTP 404 .*no such grant, or no such path/,
      );
      expect(existsSync(file)).toBe(false);
    });

    it("does not follow a redirect", async () => {
      const before = other.seen.length;
      const message = await failure(
        kit.download(cam("/redirect"), path.join(dir, "moved.jpg")),
      );
      expect(message).toMatch(/HTTP 302 .*redirect.*not followed/);
      expect(other.seen.length).toBe(before);
    });

    it("sends a live stream to readFrames and closes it", async () => {
      const message = await failure(
        kit.download(cam("/stream?every=5"), path.join(dir, "live.jpg")),
      );
      expect(message).toMatch(/multipart\/x-mixed-replace.*use readFrames\(\)/);
      await waitFor(() => lastSeen(host, "/egress/cam/stream").closed);
    });

    it("keeps to what it was asked for", async () => {
      const message = await failure(
        kit.download(cam("/snapshot.jpg"), path.join(dir, "only.mp4"), {
          accept: ["video"],
        }),
      );
      expect(message).toMatch(/answered image\/jpeg, not video$/);
    });

    it("refuses a declared size over the limit before reading", async () => {
      const file = path.join(dir, "big.mp4");
      const message = await failure(
        kit.download(cam("/clip.mp4"), file, { maxBytes: 1000 }),
      );
      expect(message).toMatch(/is 200000 bytes, over the 1000 byte limit/);
      expect(existsSync(file)).toBe(false);
    });

    it("stops past the limit, deletes the file and closes the connection", async () => {
      const file = path.join(dir, "endless.mp4");
      const message = await failure(
        kit.download(cam("/endless.mp4"), file, { maxBytes: 65_536 }),
      );
      expect(message).toMatch(/sent more than 65536 bytes/);
      expect(existsSync(file)).toBe(false);
      const seen = lastSeen(host, "/egress/cam/endless.mp4");
      await waitFor(() => seen.closed);
      const sent = seen.sent;
      await sleep(50);
      expect(seen.sent).toBe(sent);
    });

    it("gives up after its timeout and deletes the file", async () => {
      const file = path.join(dir, "hang.mp4");
      const message = await failure(
        kit.download(cam("/hang.mp4"), file, { timeoutMs: 200 }),
      );
      expect(message).toMatch(/took longer than 0.2 s/);
      expect(existsSync(file)).toBe(false);
      await waitFor(() => lastSeen(host, "/egress/cam/hang.mp4").closed);
    });
  });

  describe("readFrames", () => {
    it("reads its frames, then closes the connection", async () => {
      const look = lookDir();
      const frames = await kit.readFrames(cam("/stream?every=10"), {
        count: 3,
        dir: look,
      });
      expect(frames.map((f) => path.basename(f.path))).toEqual([
        "frame-01.jpg",
        "frame-02.jpg",
        "frame-03.jpg",
      ]);
      const bodies = frames.map((f) => readFileSync(f.path));
      expect(bodies.map(seqOf)).toEqual([0, 1, 2]);
      expect(bodies[0].equals(jpeg(0, FAKE_BOUNDARY))).toBe(true);
      expect(readdirSync(look).sort()).toEqual([
        "frame-01.jpg",
        "frame-02.jpg",
        "frame-03.jpg",
      ]);

      // The camera would stream for ever; the reader left once it had three.
      const seen = lastSeen(host, "/egress/cam/stream");
      await waitFor(() => seen.closed);
      const sent = seen.sent;
      await sleep(60);
      expect(seen.sent).toBe(sent);
    });

    it("spreads its frames over the window", async () => {
      const frames = await kit.readFrames(cam("/stream?every=20"), {
        count: 3,
        windowSeconds: 0.3,
        dir: lookDir(),
      });
      expect(frames).toHaveLength(3);
      expect(frames[0].atMs).toBeGreaterThanOrEqual(0);
      expect(frames[1].atMs).toBeGreaterThanOrEqual(150);
      expect(frames[2].atMs).toBeGreaterThanOrEqual(300);
      const seqs = frames.map((f) => seqOf(readFileSync(f.path)));
      expect(seqs[0]).toBe(0);
      expect(seqs[1] - seqs[0]).toBeGreaterThan(1);
      expect(seqs[2] - seqs[1]).toBeGreaterThan(1);
      await waitFor(() => lastSeen(host, "/egress/cam/stream").closed);
    });

    it.each(Object.keys(VARIANTS))(
      "reads a stream framed as %s, in small pieces",
      async (name) => {
        const variant = VARIANTS[name];
        const frames = await kit.readFrames(
          cam(`/stream?v=${name}&every=5&chunk=7`),
          { count: 2, dir: lookDir() },
        );
        expect(frames).toHaveLength(2);
        frames.forEach((frame, i) => {
          expect(readFileSync(frame.path).equals(variant.payload(i))).toBe(
            true,
          );
          expect(path.extname(frame.path)).toBe(
            name === "png" ? ".png" : ".jpg",
          );
        });
        await waitFor(() => lastSeen(host, "/egress/cam/stream").closed);
      },
    );

    it("returns what it got when the stream ends early", async () => {
      const frames = await kit.readFrames(cam("/stream?every=5&limit=2"), {
        count: 5,
        dir: lookDir(),
      });
      expect(frames).toHaveLength(2);
    });

    it("refuses an answer that is not a stream, pointing to download", async () => {
      expect(
        await failure(
          kit.readFrames(cam("/snapshot.jpg"), { count: 1, dir: lookDir() }),
        ),
      ).toBe(
        'grant "cam" at /snapshot.jpg answered image/jpeg, not a multipart (MJPEG) stream: it is one picture, so use download()',
      );
      expect(
        await failure(
          kit.readFrames(cam("/clip.mp4"), { count: 1, dir: lookDir() }),
        ),
      ).toMatch(/answered video\/mp4, not a multipart \(MJPEG\) stream$/);
    });

    it("gives up when no frame comes, and closes the connection", async () => {
      const message = await failure(
        kit.readFrames(cam("/hang-stream"), {
          count: 1,
          dir: lookDir(),
          timeoutMs: 200,
        }),
      );
      expect(message).toMatch(
        /no frame came from grant "cam" at \/hang-stream within 0.2 s/,
      );
      await waitFor(() => lastSeen(host, "/egress/cam/hang-stream").closed);
    });

    it("wants a new folder for each look, and asks nothing of the camera first", async () => {
      const look = lookDir();
      mkdirSync(look, { recursive: true });
      writeFileSync(path.join(look, "frame-01.jpg"), jpeg(9));
      const before = host.seen.length;
      expect(
        await failure(kit.readFrames(cam("/stream"), { count: 1, dir: look })),
      ).toMatch(/already holds files: use a new folder for each look/);
      expect(host.seen.length).toBe(before);
    });

    it("checks its count", async () => {
      for (const count of [0, 1.5, -1]) {
        expect(
          await failure(
            kit.readFrames(cam("/stream"), { count, dir: lookDir() }),
          ),
        ).toMatch(/count must be a whole number/);
      }
    });
  });

  describe("MultipartReader", () => {
    it.each(Object.keys(VARIANTS))(
      "splits %s fed one byte at a time",
      (name) => {
        const variant = VARIANTS[name];
        const wire = Buffer.concat([
          variant.part(0),
          variant.part(1),
          variant.part(2),
          Buffer.from(variant.close),
        ]);
        const reader = new kit.MultipartReader(
          kit.boundaryOf(variant.contentType),
        );
        const parts: kit.Part[] = [];
        for (let i = 0; i < wire.length; i++) {
          parts.push(...reader.push(wire.subarray(i, i + 1)));
        }
        expect(parts.map((p, i) => p.body.equals(variant.payload(i)))).toEqual([
          true,
          true,
          true,
        ]);
        // Nothing after the closing boundary counts.
        expect(reader.push(variant.part(3))).toEqual([]);
      },
    );

    it("keeps a part's headers, with lower-case names", () => {
      const reader = new kit.MultipartReader("frame");
      const [part] = reader.push(VARIANTS.standard.part(0));
      expect(part.headers["content-type"]).toBe("image/jpeg");
      expect(part.headers["content-length"]).toBe(
        String(jpeg(0, FAKE_BOUNDARY).length),
      );
    });

    it("skips a preamble before the first boundary", () => {
      const reader = new kit.MultipartReader("frame");
      const parts = reader.push(
        Buffer.concat([
          Buffer.from("some words before frame\r\nthe first part\r\n"),
          VARIANTS.standard.part(4),
        ]),
      );
      expect(parts).toHaveLength(1);
      expect(seqOf(parts[0].body)).toBe(4);
    });

    it("refuses a part over its limit", () => {
      const declared = new kit.MultipartReader("frame", 100);
      expect(() =>
        declared.push(Buffer.from("--frame\r\nContent-Length: 1000\r\n\r\n")),
      ).toThrow(/1000 bytes is over the 100 byte limit/);

      const undeclared = new kit.MultipartReader("frame", 100);
      expect(() =>
        undeclared.push(
          Buffer.concat([
            Buffer.from("--frame\r\n\r\n"),
            Buffer.alloc(70_000, 0x11),
          ]),
        ),
      ).toThrow(/is this an MJPEG stream/);
    });
  });

  describe("boundaryOf", () => {
    it.each([
      [`${MIXED}; boundary=frame`, "frame"],
      [`${MIXED};boundary="--myboundary"`, "myboundary"],
      [`${MIXED}; boundary=--frame`, "frame"],
      [`${MIXED}; Boundary = "a b"; charset=x`, "a b"],
      [MIXED, undefined],
      [null, undefined],
    ])("reads %s", (contentType, expected) => {
      expect(kit.boundaryOf(contentType)).toBe(expected);
    });
  });
});
