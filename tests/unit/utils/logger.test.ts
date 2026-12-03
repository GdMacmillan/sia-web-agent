/**
 * Tests the logger's output format selection.
 */

import { Writable } from "node:stream";
import pino from "pino";
import { buildLoggerOptions } from "../../../src/utils/logger.js";

/** Write through a logger built from these options and return the lines. */
function capture(options: pino.LoggerOptions, write: (l: pino.Logger) => void) {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk, _enc, done) {
      lines.push(...chunk.toString().split("\n").filter(Boolean));
      done();
    },
  });
  write(pino({ ...options, enabled: true }, sink));
  return lines;
}

describe("buildLoggerOptions", () => {
  it("uses pino-pretty for the pretty format", () => {
    const options = buildLoggerOptions({
      logLevel: "info",
      logFormat: "pretty",
    });

    expect(options.transport).toEqual(
      expect.objectContaining({ target: "pino-pretty" }),
    );
    expect(options.base).toBeUndefined();
  });

  it("writes one JSON object per entry for the json format", () => {
    const options = buildLoggerOptions({ logLevel: "info", logFormat: "json" });
    expect(options.transport).toBeUndefined();

    const lines = capture(options, (l) =>
      l.error(
        { err: new Error("boom\nsecond line"), title: "A learning" },
        "[Test] Storage error",
      ),
    );

    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!);
    expect(entry).toEqual(
      expect.objectContaining({
        level: "ERROR",
        msg: "[Test] Storage error",
        source: "agent",
        title: "A learning",
        err: expect.objectContaining({ message: "boom\nsecond line" }),
      }),
    );
    expect(new Date(entry.time).toISOString()).toBe(entry.time);
    expect(entry).not.toHaveProperty("pid");
    expect(entry).not.toHaveProperty("hostname");
  });

  it("honours the log level", () => {
    const options = buildLoggerOptions({ logLevel: "warn", logFormat: "json" });

    const lines = capture(options, (l) => {
      l.info("dropped");
      l.warn("kept");
    });

    expect(lines.map((line) => JSON.parse(line).msg)).toEqual(["kept"]);
  });
});
