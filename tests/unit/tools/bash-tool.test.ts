import { describe, it, expect, beforeEach } from "@jest/globals";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import { createBashTool } from "../../../src/tools/bash-tool.js";
import {
  createBashKillTool,
  createBashOutputTool,
} from "../../../src/tools/bash-jobs.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

describe("Bash Tool (one-shot execution)", () => {
  let bashTool: ReturnType<typeof createBashTool>;
  const projectRoot = process.cwd();

  beforeEach(() => {
    bashTool = createBashTool(projectRoot);
  });

  describe("Description", () => {
    it("names the working directory and a writable temp directory", () => {
      const tool = createBashTool(projectRoot, "/var/host/tmp");
      expect(tool.description).toContain(`Working directory: ${projectRoot}`);
      expect(tool.description).toMatch(
        /Temp directory \(writable[^)]*\): \/var\/host\/tmp$/,
      );
    });

    it("falls back to the operating system's temp directory", () => {
      expect(bashTool.description).toContain(`: ${os.tmpdir()}`);
    });

    it("steers toward absolute paths over changing directory", () => {
      expect(bashTool.description).toMatch(/pass its absolute path/);
      expect(bashTool.description).toMatch(/read-only directory/);
    });
  });

  describe("Basic Command Execution", () => {
    it("should execute a simple echo command", async () => {
      const result = await bashTool.func({ command: "echo 'Hello, World!'" });
      expect(result).toContain("Hello, World!");
    });

    it("should run from the project root", async () => {
      const result = await bashTool.func({ command: "pwd" });
      expect(result).toContain(projectRoot);
    });

    it("should capture both stdout and stderr", async () => {
      const result = await bashTool.func({
        command: "echo 'stdout message' && echo 'stderr message' >&2",
      });
      expect(result).toContain("stdout message");
      expect(result).toContain("stderr message");
    });

    it("should handle multi-line output", async () => {
      const result = await bashTool.func({
        command: "echo 'Line 1' && echo 'Line 2' && echo 'Line 3'",
      });
      expect(result).toContain("Line 1");
      expect(result).toContain("Line 2");
      expect(result).toContain("Line 3");
    });
  });

  describe("Exit Code Handling", () => {
    it("should report a non-zero exit code from the native process", async () => {
      const result = await bashTool.func({ command: "exit 1" });
      expect(result).toContain("Command exited with code 1");
    });

    it("should report a specific exit code", async () => {
      const result = await bashTool.func({ command: "exit 42" });
      expect(result).toContain("Command exited with code 42");
    });

    it("should succeed with exit code 0 and not label it", async () => {
      const result = await bashTool.func({
        command: "echo 'success' && exit 0",
      });
      expect(result).toContain("success");
      expect(result).not.toContain("exited with code");
    });

    it("should stop a && chain on failure", async () => {
      const result = await bashTool.func({
        command: "exit 1 && echo 'should not appear'",
      });
      expect(result).not.toContain("should not appear");
      expect(result).toContain("Command exited with code 1");
    });
  });

  describe("No cross-call state", () => {
    it("should NOT persist working directory between calls", async () => {
      // cd in one call must not affect the next (one-shot model).
      await bashTool.func({ command: "cd /" });
      const result = await bashTool.func({ command: "pwd" });
      expect(result).toContain(projectRoot);
    });

    it("should NOT persist environment variables between calls", async () => {
      await bashTool.func({ command: "export TEST_VAR='persisted'" });
      const result = await bashTool.func({ command: 'echo "[$TEST_VAR]"' });
      expect(result).not.toContain("persisted");
      expect(result).toContain("[]");
    });

    it("should compose directory context within a single call", async () => {
      const result = await bashTool.func({ command: "cd / && pwd" });
      // Resolves to the filesystem root (drive root on Windows).
      expect(result.trim().length).toBeGreaterThan(0);
      expect(result).not.toContain("Command exited with code");
    });
  });

  describe("Timeout Handling (fail fast, no hang)", () => {
    it("should time out a long-running command quickly", async () => {
      const start = Date.now();
      const result = await bashTool.func({
        command: "sleep 10",
        timeout: 1000,
      });
      const elapsed = Date.now() - start;

      expect(result).toContain("timed out");
      // Must not hang anywhere near the 10s sleep or the 2min default.
      expect(elapsed).toBeLessThan(5000);
    }, 8000);

    it("should complete a fast command well under the default timeout", async () => {
      const start = Date.now();
      const result = await bashTool.func({ command: "echo 'quick'" });
      const elapsed = Date.now() - start;

      expect(result).toContain("quick");
      expect(elapsed).toBeLessThan(5000);
    });

    it("should accept a large timeout without waiting for it", async () => {
      const result = await bashTool.func({
        command: "echo 'quick command'",
        timeout: 999999999,
      });
      expect(result).toContain("quick command");
    });

    // Windows has no process-group semantics for `detached`/negative PIDs —
    // this exercises the POSIX-only process-group reap.
    (process.platform === "win32" ? it.skip : it)(
      "should kill a backgrounded descendant process on timeout, not just the shell",
      async () => {
        const pidFile = path.join(
          os.tmpdir(),
          `bash-tool-test-${process.pid}-${Date.now()}.pid`,
        );

        try {
          const result = await bashTool.func({
            command: `(sleep 30 & echo $! > ${pidFile}) ; sleep 30`,
            timeout: 400,
          });

          expect(result).toContain("timed out");

          const pid = parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
          expect(Number.isNaN(pid)).toBe(false);

          // The SIGKILL follow-up fires after a grace period, so poll
          // briefly instead of asserting immediately.
          const deadline = Date.now() + 1000;
          let alive = true;
          while (Date.now() < deadline) {
            try {
              process.kill(pid, 0);
              alive = true;
            } catch {
              alive = false;
              break;
            }
            await new Promise((r) => setTimeout(r, 100));
          }

          expect(alive).toBe(false);
        } finally {
          try {
            fs.unlinkSync(pidFile);
          } catch {
            // never written, or already cleaned up
          }
        }
      },
      5000,
    );
  });

  // A run can be stopped while a command is going. The run's signal reaches
  // the tool in its config.
  describe("A stopped run", () => {
    const posix = process.platform === "win32" ? it.skip : it;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const run = (args: Record<string, unknown>, config: unknown) =>
      (bashTool as any).func(args, undefined, config) as Promise<string>;

    it("ends the command and returns what it had printed", async () => {
      const stopped = new AbortController();
      const start = Date.now();
      const pending = run(
        { command: "echo started && sleep 30" },
        { signal: stopped.signal },
      );
      await sleep(400);

      stopped.abort();
      const result = await pending;

      expect(result).toContain("Command stopped");
      expect(result).toContain("started");
      expect(result).not.toContain("timed out");
      // Nowhere near the 30s sleep or the 2min default timeout.
      expect(Date.now() - start).toBeLessThan(5000);
    }, 8000);

    posix(
      "kills what the command started, not just the shell",
      async () => {
        const pidFile = path.join(
          os.tmpdir(),
          `bash-tool-stop-test-${process.pid}-${Date.now()}.pid`,
        );
        const stopped = new AbortController();
        try {
          const pending = run(
            { command: `(sleep 30 & echo $! > ${pidFile}) ; sleep 30` },
            { signal: stopped.signal },
          );
          await sleep(400);
          const pid = parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
          expect(isAlive(pid)).toBe(true);

          stopped.abort();
          expect(await pending).toContain("Command stopped");

          // The SIGKILL follow-up fires after a grace period.
          const deadline = Date.now() + 3000;
          while (Date.now() < deadline && isAlive(pid)) await sleep(100);
          expect(isAlive(pid)).toBe(false);
        } finally {
          try {
            fs.unlinkSync(pidFile);
          } catch {
            // never written, or already cleaned up
          }
        }
      },
      10000,
    );

    it("starts nothing when the run was already stopped", async () => {
      const marker = path.join(
        os.tmpdir(),
        `bash-tool-stop-marker-${process.pid}-${Date.now()}`,
      );
      const stopped = new AbortController();
      stopped.abort();

      const result = await run(
        { command: `echo ran > ${marker}` },
        { signal: stopped.signal },
      );
      await sleep(200);

      expect(result).toContain("Command stopped");
      expect(fs.existsSync(marker)).toBe(false);
    });

    it("leaves a command that finished before the stop as it was", async () => {
      const stopped = new AbortController();
      const result = await run(
        { command: "echo done" },
        { signal: stopped.signal },
      );
      stopped.abort();

      expect(result).toBe("done");
    });

    posix(
      "leaves a background job running",
      async () => {
        const config = {
          configurable: { thread_id: "thread-stop-test" },
          signal: undefined as AbortSignal | undefined,
        };
        const stopped = new AbortController();
        config.signal = stopped.signal;
        const started = await run(
          { command: "sleep 30", run_in_background: true },
          config,
        );
        const id = started.match(/job-[0-9a-f]+/)![0];
        try {
          stopped.abort();
          await sleep(1500);

          const status = (await (createBashOutputTool() as any).func(
            { job_id: id },
            undefined,
            config,
          )) as string;
          expect(status).toContain("running");
        } finally {
          await (createBashKillTool() as any).func(
            { job_id: id },
            undefined,
            config,
          );
        }
      },
      15000,
    );
  });

  describe("Output Truncation", () => {
    it("should truncate very large output", async () => {
      const result = await bashTool.func({
        command:
          "for i in $(seq 1 2000); do echo 'This is a line of text repeated many times to create large output'; done",
      });
      expect(result.length).toBeLessThanOrEqual(30000);
      expect(result).toContain("characters truncated from the middle");
    }, 10000);

    it("should not truncate normal-sized output", async () => {
      const result = await bashTool.func({ command: "echo 'short output'" });
      expect(result).not.toContain("truncated from the middle");
      expect(result).toContain("short output");
    });
  });

  describe("Error Handling", () => {
    it("should handle a bogus command quickly without hanging", async () => {
      const start = Date.now();
      const result = await bashTool.func({ command: "nonexistentcommand123" });
      const elapsed = Date.now() - start;

      // Shell reports command-not-found (non-zero exit); no 120s hang.
      expect(
        result.includes("not found") ||
          result.includes("Command exited with code"),
      ).toBe(true);
      expect(elapsed).toBeLessThan(5000);
    });

    it("should handle special characters", async () => {
      const result = await bashTool.func({
        command: "echo 'Test with $pecial ch@racters!'",
      });
      expect(result).toContain("Test with $pecial ch@racters!");
    });

    it("should handle an empty command without crashing", async () => {
      const result = await bashTool.func({ command: "" });
      expect(typeof result).toBe("string");
    });
  });

  describe("Tool contract", () => {
    it("should expose a stable name and no-op cleanup", () => {
      expect(bashTool.name).toBe("bash");
      expect(typeof bashTool.cleanup).toBe("function");
      expect(() => bashTool.cleanup?.()).not.toThrow();
    });

    it("advertises only command as required", () => {
      const json = toJsonSchema(bashTool.schema) as { required?: string[] };
      expect(json.required).toEqual(["command"]);
    });

    it("should accept an optional description parameter", async () => {
      const result = await bashTool.func({
        command: "echo 'test'",
        description: "Test command for verification",
      });
      expect(result).toContain("test");
    });
  });
});
