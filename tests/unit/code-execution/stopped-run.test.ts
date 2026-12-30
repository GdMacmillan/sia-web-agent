/**
 * Running code, a stopped run, and what the code started.
 *
 * Code the agent runs often starts programs of its own. When the run is
 * stopped, or the code runs past its timeout, the code and everything it
 * started must end, and none of it may outlive the agent either.
 */

import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { spawn } from "child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { z } from "zod";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { AsyncLocalStorageProviderSingleton } from "@langchain/core/singletons";
import { CodeExecutionSession } from "../../../src/code-execution/session-manager.js";
import { ToolEnabledExecutor } from "../../../src/code-execution/tool-enabled-executor.js";

const posix = process.platform === "win32" ? it.skip : it;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(50);
  }
  return check();
}

/** Code that starts `sleep 300`, writes its pid to `pidFile`, and waits. */
function codeThatStartsAProgram(pidFile: string): string {
  return [
    'import { spawn } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    'const child = spawn("sleep", ["300"], { stdio: "ignore" });',
    `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    'console.log("started");',
    "await new Promise((r) => setTimeout(r, 300000));",
  ].join("\n");
}

async function pidIn(pidFile: string): Promise<number> {
  expect(await waitFor(() => existsSync(pidFile), 20000)).toBe(true);
  // The file exists a moment before its content does.
  await waitFor(() => readFileSync(pidFile, "utf8").length > 0, 2000);
  return parseInt(readFileSync(pidFile, "utf8"), 10);
}

describe("code execution and a stopped run", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "code-exec-stop-"));
  });

  afterEach(async () => {
    await sleep(100);
    if (tmpDir && existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("ends the code when the run is stopped", async () => {
    const session = new CodeExecutionSession("stop-basic", tmpDir);
    const stopped = new AbortController();
    const started = Date.now();
    const pending = session.execute(
      'console.log("started"); await new Promise((r) => setTimeout(r, 300000));',
      120000,
      stopped.signal,
    );
    await sleep(1500);

    stopped.abort();
    const result = await pending;

    expect(result.stopped).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.output).toContain("stopped");
    expect(Date.now() - started).toBeLessThan(15000);
    expect(session.isBusy()).toBe(false);
    // The script file is removed, as after any execution.
    expect(
      readdirSync(session.getWorkspaceDir()).filter((f) =>
        f.startsWith(".exec-"),
      ),
    ).toEqual([]);

    session.cleanup();
  }, 30000);

  it("starts nothing when the run was already stopped", async () => {
    const session = new CodeExecutionSession("stop-before", tmpDir);
    const marker = join(tmpDir, "ran");
    const stopped = new AbortController();
    stopped.abort();

    const result = await session.execute(
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "x");`,
      120000,
      stopped.signal,
    );

    expect(result.stopped).toBe(true);
    expect(existsSync(marker)).toBe(false);

    session.cleanup();
  }, 30000);

  it("reports code that finished before the stop as usual", async () => {
    const session = new CodeExecutionSession("stop-after", tmpDir);
    const stopped = new AbortController();

    const result = await session.execute(
      'console.log("done")',
      120000,
      stopped.signal,
    );
    stopped.abort();

    expect(result.exitCode).toBe(0);
    expect(result.stopped).toBeUndefined();
    expect(result.output).toBe("done");

    session.cleanup();
  }, 30000);

  posix(
    "a stop ends what the code started, not just the code",
    async () => {
      const session = new CodeExecutionSession("stop-tree", tmpDir);
      const pidFile = join(tmpDir, "child.pid");
      const stopped = new AbortController();
      const pending = session.execute(
        codeThatStartsAProgram(pidFile),
        120000,
        stopped.signal,
      );
      const pid = await pidIn(pidFile);
      expect(alive(pid)).toBe(true);

      stopped.abort();
      expect((await pending).stopped).toBe(true);

      expect(await waitFor(() => !alive(pid), 5000)).toBe(true);
      session.cleanup();
    },
    40000,
  );

  posix(
    "a timeout ends what the code started, not just the code",
    async () => {
      const session = new CodeExecutionSession("timeout-tree", tmpDir);
      const pidFile = join(tmpDir, "child.pid");
      const pending = session.execute(codeThatStartsAProgram(pidFile), 4000);
      const pid = await pidIn(pidFile);

      const result = await pending;

      expect(result.timedOut).toBe(true);
      expect(result.output).toContain("started");
      expect(await waitFor(() => !alive(pid), 5000)).toBe(true);
      session.cleanup();
    },
    40000,
  );

  it("keeps the exit code of code that fails", async () => {
    const session = new CodeExecutionSession("exit-code", tmpDir);

    const result = await session.execute("process.exit(3)");

    expect(result.exitCode).toBe(3);
    expect(result.timedOut).toBe(false);
    session.cleanup();
  }, 30000);

  posix(
    "ends the code and what it started within seconds after the agent is killed",
    async () => {
      const pidFile = join(tmpDir, "child.pid");
      const fixture = resolve(__dirname, "../../fixtures/code-exec-parent.ts");
      const parent = spawn(
        process.execPath,
        ["--import", "tsx", fixture, tmpDir, pidFile],
        {
          cwd: resolve(__dirname, "../../.."),
          stdio: ["ignore", "ignore", "inherit"],
        },
      );
      try {
        const pid = await pidIn(pidFile);
        expect(alive(pid)).toBe(true);

        parent.kill("SIGKILL");

        expect(await waitFor(() => !alive(pid), 15000)).toBe(true);
      } finally {
        parent.kill("SIGKILL");
      }
    },
    60000,
  );
});

describe("the tool-enabled executor and a stopped run", () => {
  let tmpDir: string;
  let executor: ToolEnabledExecutor;
  let toolSignals: Array<AbortSignal | undefined>;
  let toolStarted: () => void;
  let toolStartedOnce: Promise<void>;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "code-exec-stop-tools-"));
    toolSignals = [];
    toolStartedOnce = new Promise((r) => {
      toolStarted = r;
    });
    const waitTool = new DynamicStructuredTool({
      name: "wait_long",
      description: "Wait until the run is stopped",
      schema: z.object({}),
      func: async (_input, _runManager, config) => {
        toolSignals.push(config?.signal);
        toolStarted();
        await new Promise<void>((r) => {
          if (config?.signal?.aborted) r();
          config?.signal?.addEventListener("abort", () => r());
          setTimeout(r, 20000).unref();
        });
        return "waited";
      },
    });
    executor = new ToolEnabledExecutor({
      projectRoot: tmpDir,
      tools: [waitTool],
    });
  });

  afterEach(async () => {
    await executor.cleanup();
    await sleep(100);
    if (tmpDir && existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("takes the stop from the run it is called in", async () => {
    const stopped = new AbortController();
    const started = Date.now();
    const pending = AsyncLocalStorageProviderSingleton.runWithConfig(
      { signal: stopped.signal },
      () =>
        executor.execute(
          "thread-stop",
          "await new Promise((r) => setTimeout(r, 300000));",
          120000,
        ),
    );
    await sleep(1500);

    stopped.abort();
    const result = await pending;

    expect(result.stopped).toBe(true);
    expect(Date.now() - started).toBeLessThan(15000);
  }, 30000);

  it("hands the stop to a tool the code is calling", async () => {
    const stopped = new AbortController();
    const pending = AsyncLocalStorageProviderSingleton.runWithConfig(
      { signal: stopped.signal },
      () =>
        executor.execute(
          "thread-stop-tool",
          [
            'import { waitLong } from "./tools-api/misc";',
            "await waitLong({});",
          ].join("\n"),
          120000,
        ),
    );
    await toolStartedOnce;
    expect(toolSignals).toEqual([stopped.signal]);

    stopped.abort();
    expect((await pending).stopped).toBe(true);
  }, 40000);

  it("runs code outside any run as before", async () => {
    const result = await executor.execute(
      "thread-plain",
      'console.log("plain")',
      30000,
    );

    expect(result.exitCode).toBe(0);
    expect(result.stopped).toBeUndefined();
    expect(result.output).toContain("plain");
  }, 30000);
});
