import { describe, it, expect, afterEach, jest } from "@jest/globals";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn, type ChildProcess } from "child_process";
import { createBashTool } from "../../../src/tools/bash-tool.js";
import {
  BACKGROUND_JOB_LIMITS,
  clipOutput,
  createBashKillTool,
  createBashOutputTool,
  killAllBackgroundJobs,
  killProcessTree,
  startBackgroundJob,
} from "../../../src/tools/bash-jobs.js";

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

async function waitFor(check: () => boolean, ms = 15000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(50);
  }
  return check();
}

describe("clipOutput", () => {
  it("returns short content unchanged", () => {
    expect(clipOutput("abc", 10)).toBe("abc");
  });

  it("keeps the start and the end within the limit and counts what it left out", () => {
    const content = "A".repeat(5000) + "B".repeat(5000) + "C".repeat(5000);
    const clipped = clipOutput(content, 3000);
    expect(clipped.length).toBeLessThanOrEqual(3000);
    expect(clipped.startsWith("AAAA")).toBe(true);
    expect(clipped.endsWith("CCCC")).toBe(true);
    const match = clipped.match(/\.\.\.\[(\d+) characters truncated/);
    expect(match).not.toBeNull();
    const kept = clipped.replace(/\n\n\.\.\.\[[^\]]*\]\.\.\.\n\n/, "");
    expect(kept.length + Number(match![1])).toBe(content.length);
  });

  it("favours the end, where errors usually are", () => {
    const clipped = clipOutput("x".repeat(10000), 2000);
    const [head, tail] = clipped.split(/\n\n\.\.\.\[[^\]]*\]\.\.\.\n\n/);
    expect(tail.length).toBeGreaterThan(head.length);
  });
});

describe("bash foreground output", () => {
  const bash = createBashTool(process.cwd());

  posix(
    "keeps the last lines of a long output",
    async () => {
      const result = await bash.func({ command: "seq 1 20000" });
      expect(result.length).toBeLessThanOrEqual(30000);
      expect(result.startsWith("1\n2\n")).toBe(true);
      expect(result.trimEnd().endsWith("\n20000")).toBe(true);
      expect(result).toContain("characters truncated from the middle");
    },
    30000,
  );

  posix(
    "returns the output produced before a timeout",
    async () => {
      const result = await bash.func({
        command: "echo step-one; echo step-two >&2; sleep 10",
        timeout: 1000,
      });
      expect(result).toContain("timed out after 1000ms");
      expect(result).toContain("step-one");
      expect(result).toContain("step-two");
    },
    8000,
  );

  posix(
    "says so when a timed-out command printed nothing",
    async () => {
      const result = await bash.func({ command: "sleep 10", timeout: 1000 });
      expect(result).toContain("timed out");
      expect(result).toContain("(no output)");
    },
    8000,
  );
});

describe("background jobs", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bash-jobs-test-"));
  const bash = createBashTool(process.cwd(), tempDir);
  const output = createBashOutputTool();
  const kill = createBashKillTool();
  const limits = { ...BACKGROUND_JOB_LIMITS };

  const defaultConfig = { configurable: { thread_id: "thread-default" } };
  const start = async (command: string, config: unknown = defaultConfig) =>
    (await (bash as any).func(
      { command, run_in_background: true },
      undefined,
      config,
    )) as string;
  const idOf = (started: string) => started.match(/job-[0-9a-f]+/)![0];
  const read = async (
    id: string,
    wait?: number,
    config: unknown = defaultConfig,
  ) =>
    (await (output as any).func(
      { job_id: id, wait_seconds: wait },
      undefined,
      config,
    )) as string;
  // A read returns on the first new output, so a job's end needs reads until
  // its status stops saying "running". Returns every read, joined.
  const readToEnd = async (id: string) => {
    let all = "";
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const text = await read(id, 5);
      all += `${text}\n`;
      if (!/^Job \S+: running/.test(text)) break;
    }
    return all;
  };
  const stop = async (id: string, config: unknown = defaultConfig) =>
    (await (kill as any).func({ job_id: id }, undefined, config)) as string;

  afterEach(() => {
    killAllBackgroundJobs();
    Object.assign(BACKGROUND_JOB_LIMITS, limits);
  });

  posix("returns at once with an id, a pid and a log path", async () => {
    const began = Date.now();
    const started = await start("sleep 60");
    // Returns well before the job could have ended.
    expect(Date.now() - began).toBeLessThan(30000);
    expect(started).toMatch(/job-[0-9a-f]+/);
    expect(started).toMatch(/pid \d+/);
    expect(started).toContain(path.join(tempDir, "sia-bash-jobs"));
  });

  posix("keeps the output and the exit code of a finished job", async () => {
    const started = await start("echo hello-job; echo oops >&2; exit 3");
    const id = idOf(started);
    const result = await readToEnd(id);
    expect(result).toContain("exited with code 3");
    expect(result).toContain("hello-job");
    expect(result).toContain("oops");
    const logPath = started.match(/Log: (.+)/)![1];
    expect(fs.readFileSync(logPath, "utf8")).toContain("hello-job");
    expect(
      fs.readFileSync(logPath.replace(/\.log$/, ".exit"), "utf8").trim(),
    ).toBe("3");
    expect(await read(id)).toContain("No new output since the last read");
  });

  posix(
    "waits for new output, then for the end",
    async () => {
      const id = idOf(await start("echo one; sleep 1; echo two"));
      const began = Date.now();
      const first = await read(id, 30);
      expect(first).toContain("one");
      expect(first).not.toContain("two");
      expect(first).toContain("running");
      // It returned on the first output, long before its 30 s wait ran out.
      expect(Date.now() - began).toBeLessThan(25000);

      const second = await read(id, 5);
      expect(second).toContain("two");
      expect(second).not.toContain("one");
    },
    30000,
  );

  posix("returns after the wait when nothing happens", async () => {
    const id = idOf(await start("sleep 60"));
    const began = Date.now();
    const result = await read(id, 1);
    const took = Date.now() - began;
    expect(took).toBeGreaterThanOrEqual(900);
    // Returned at the end of its wait, not at the end of the 60 s job.
    expect(took).toBeLessThan(30000);
    expect(result).toContain("running");
  });

  posix(
    "stops the whole process group",
    async () => {
      const pidFile = path.join(tempDir, "child.pid");
      const id = idOf(
        await start(`sleep 30 & echo $! > ${pidFile}; sleep 30; wait`),
      );
      expect(
        await waitFor(
          () =>
            fs.existsSync(pidFile) &&
            fs.readFileSync(pidFile, "utf8").trim() !== "",
        ),
      ).toBe(true);
      const childPid = parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
      expect(alive(childPid)).toBe(true);

      const result = await stop(id);
      expect(result).toContain("killed");
      expect(await waitFor(() => !alive(childPid), 15000)).toBe(true);
      expect(await read(id)).toContain("killed");
    },
    30000,
  );

  posix("refuses a new job past the cap and says why", async () => {
    BACKGROUND_JOB_LIMITS.maxRunningPerThread = 2;
    await start("sleep 10");
    const second = idOf(await start("sleep 10"));
    const refused = await start("echo no");
    expect(refused).toContain("Not started");
    expect(refused).toContain("limit is 2");
    // A finished or stopped job frees its place.
    await stop(second);
    expect(await start("echo yes")).toContain("Started background job");
  });

  posix("keeps a job to the thread that started it", async () => {
    const mine = { configurable: { thread_id: "thread-a" } };
    const theirs = { configurable: { thread_id: "thread-b" } };
    const id = idOf(await start("echo secret; sleep 10", mine));
    await sleep(300);

    expect(await read(id, 0, theirs)).toContain("No background job");
    expect(await read(id, 0, {})).toContain("No background job");
    expect(await stop(id, theirs)).toContain("No background job");
    expect(await read(id, 0, mine)).toContain("running");

    expect(await stop(id, mine)).toContain("killed");
  });

  posix(
    "stops a job at the lifetime cap",
    async () => {
      BACKGROUND_JOB_LIMITS.maxLifetimeMs = 400;
      const id = idOf(await start("sleep 30"));
      const result = await read(id, 5);
      expect(result).toMatch(/killed after reaching the/);
    },
    30000,
  );

  posix(
    "kills every running job when the cleanup runs",
    async () => {
      const pidFile = path.join(tempDir, "cleanup.pid");
      await start(`sleep 30 & echo $! > ${pidFile}; sleep 30; wait`);
      expect(
        await waitFor(
          () =>
            fs.existsSync(pidFile) &&
            fs.readFileSync(pidFile, "utf8").trim() !== "",
        ),
      ).toBe(true);
      const childPid = parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
      expect(alive(childPid)).toBe(true);

      killAllBackgroundJobs();
      expect(await waitFor(() => !alive(childPid), 15000)).toBe(true);
    },
    30000,
  );

  posix(
    "counts the cap per thread and lists only that thread's jobs",
    async () => {
      BACKGROUND_JOB_LIMITS.maxRunningPerThread = 1;
      const a = { configurable: { thread_id: "thread-a" } };
      const b = { configurable: { thread_id: "thread-b" } };
      const first = idOf(await start("sleep 10", a));
      const refused = await start("sleep 10", a);
      expect(refused).toContain("Not started");
      expect(refused).toContain(first);
      const other = await start("sleep 10", b);
      expect(other).toContain("Started background job");
      const refusedB = await start("sleep 10", b);
      expect(refusedB).not.toContain(first);
    },
  );

  posix("keeps the global cap across threads", async () => {
    BACKGROUND_JOB_LIMITS.maxRunning = 1;
    await start("sleep 10", { configurable: { thread_id: "thread-a" } });
    const refused = await start("sleep 10", {
      configurable: { thread_id: "thread-b" },
    });
    expect(refused).toContain("Not started");
  });

  posix("refuses a background job when the call has no thread id", async () => {
    const refused = await start("echo hi", {});
    expect(refused).toContain("Not started");
    expect(refused).not.toContain("Started background job");
  });

  posix("forgets old finished jobs and their files", async () => {
    BACKGROUND_JOB_LIMITS.maxFinished = 1;
    const first = await start("echo one");
    const firstId = idOf(first);
    await readToEnd(firstId);
    const logPath = first.match(/Log: (.+)/)![1];
    expect(fs.existsSync(logPath)).toBe(true);
    const second = idOf(await start("echo two"));
    await readToEnd(second);
    const third = idOf(await start("echo three"));
    await readToEnd(third);
    expect(await read(firstId)).toContain("No background job");
    expect(fs.existsSync(logPath)).toBe(false);
  });

  posix(
    "does not break a multi-byte character split across reads",
    async () => {
      const id = idOf(
        await start(
          "printf '\\346\\227'; sleep 1; printf '\\245\\346\\234\\254\\n'",
        ),
      );
      const first = await read(id, 0.5);
      expect(first).not.toContain("\uFFFD");
      const second = await read(id, 5);
      expect(second).not.toContain("\uFFFD");
      expect(second).toContain("日本");
    },
  );

  posix(
    "keeps one marker and stays within the limit for a huge unread output",
    async () => {
      const started = await start("head -c 3000000 /dev/zero | tr '\\0' x");
      const id = idOf(started);
      // A read returns on the first new output, so let the job finish first:
      // the whole 3 MB is then unread at once.
      const exitPath = started.match(/Log: (.+)/)![1].replace(/\.log$/, ".exit");
      expect(await waitFor(() => fs.existsSync(exitPath), 20000)).toBe(true);
      const result = await read(id, 10);
      const body = result.split("New output since the last read:\n")[1];
      expect(body.length).toBeLessThanOrEqual(30000);
      expect(body.match(/truncated from the middle/g)).toHaveLength(1);
    },
    30000,
  );

  it("answers an unknown id plainly", async () => {
    expect(await read("job-nope")).toContain("No background job");
    expect(await stop("job-nope")).toContain("No background job");
  });

  it('treats a string "true" as run_in_background', async () => {
    if (process.platform === "win32") return;
    const started = (await (bash as any).func(
      { command: "echo hi", run_in_background: "true" },
      undefined,
      { configurable: { thread_id: "thread-default" } },
    )) as string;
    expect(started).toContain("Started background job");
  });
});

describe("clipOutput surrogate pairs", () => {
  it("never splits a pair when cutting head and tail", () => {
    const content = "😀".repeat(5000);
    for (const max of [3001, 3002, 3003, 3004]) {
      const clipped = clipOutput(content, max);
      expect(clipped.length).toBeLessThanOrEqual(max);
      expect(clipped).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
      expect(clipped).not.toMatch(/(?<![\ud800-\udbff])[\udc00-\udfff]/);
    }
  });

  it("stays within the limit for a huge input", () => {
    const clipped = clipOutput("y".repeat(5_000_000));
    expect(clipped.length).toBeLessThanOrEqual(30000);
    expect(clipped).toContain("[4970");
  });
});

/**
 * Start the fixture parent, which starts a job running \`command\` (and stops
 * it through bash_kill when \`stop\` is set), wait for \`ready\`, kill the
 * parent outright, and report whether the job's process group is gone within
 * \`withinMs\`.
 */
async function groupGoneAfterParentKilled(
  command: string,
  stop: boolean,
  withinMs: number,
): Promise<boolean> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bash-watch-"));
  const fixture = path.resolve(__dirname, "../../fixtures/bash-job-parent.ts");
  const parent = spawn(
    process.execPath,
    ["--import", "tsx", fixture, tempDir, command, ...(stop ? ["stop"] : [])],
    {
      cwd: path.resolve(__dirname, "../../.."),
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  let out = "";
  parent.stdout!.on("data", (d) => (out += d));
  const ready = stop ? /STOPPING/ : /JOB \d+/;
  expect(await waitFor(() => ready.test(out), 15000)).toBe(true);
  const jobPid = parseInt(out.match(/JOB (\d+)/)![1], 10);
  // The shell that leads the group may be gone after a stop; the group is not.
  expect(() => process.kill(-jobPid, 0)).not.toThrow();

  parent.kill("SIGKILL");
  const gone = await waitFor(() => {
    try {
      process.kill(-jobPid, 0);
      return false;
    } catch {
      return true;
    }
  }, withinMs);
  if (!gone) {
    try {
      process.kill(-jobPid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  return gone;
}

describe("watchdog", () => {
  posix(
    "ends a job's process group within seconds after the agent is killed",
    async () => {
      expect(await groupGoneAfterParentKilled("sleep 300", false, 15000)).toBe(
        true,
      );
    },
    40000,
  );

  posix(
    "ends a job that ignores TERM within seconds after the agent is killed",
    async () => {
      expect(
        await groupGoneAfterParentKilled(
          "trap '' TERM; echo ready; sleep 300",
          false,
          12000,
        ),
      ).toBe(true);
    },
    40000,
  );

  posix(
    "still ends a job that ignores TERM when the agent dies during the grace after a stop",
    async () => {
      expect(
        await groupGoneAfterParentKilled(
          "trap '' TERM; echo ready; sleep 300",
          true,
          12000,
        ),
      ).toBe(true);
    },
    40000,
  );
});

describe("stop signals", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const fakeChild = (pid: number) =>
    ({ pid, kill: jest.fn() }) as unknown as ChildProcess;

  posix(
    "signals two different children that share a pid, and leaves nothing pending",
    () => {
      jest.useFakeTimers();
      const spy = jest.spyOn(process, "kill").mockImplementation(() => true);
      killProcessTree(fakeChild(424242));
      killProcessTree(fakeChild(424242));
      const terms = spy.mock.calls.filter(([, sig]) => sig === "SIGTERM");
      expect(terms).toEqual([
        [-424242, "SIGTERM"],
        [-424242, "SIGTERM"],
      ]);

      jest.advanceTimersByTime(2000);
      const kills = spy.mock.calls.filter(([, sig]) => sig === "SIGKILL");
      expect(kills).toHaveLength(2);

      // Nothing is pending any more: the exit hook sends no further signal.
      spy.mockClear();
      killAllBackgroundJobs();
      expect(spy).not.toHaveBeenCalled();
    },
  );

  posix("signals one child once, however often it is stopped", () => {
    jest.useFakeTimers();
    const spy = jest.spyOn(process, "kill").mockImplementation(() => true);
    const child = fakeChild(424243);
    killProcessTree(child);
    killProcessTree(child);
    jest.advanceTimersByTime(2000);
    killProcessTree(child);
    expect(spy.mock.calls).toEqual([
      [-424243, "SIGTERM"],
      [-424243, "SIGKILL"],
    ]);
  });

  posix(
    "the exit hook kills a pending escalation's group at once and removes every job's files",
    async () => {
      jest.useRealTimers();
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bash-exit-"));
      const begin = (command: string) => {
        const text = startBackgroundJob({
          command,
          cwd: process.cwd(),
          tempDir,
          threadId: "exit-thread",
        });
        const log = text.match(/Log: (.+)/)![1];
        return { pid: parseInt(text.match(/pid (\d+)/)![1], 10), log };
      };
      const ended = begin("true");
      const exitFile = (log: string) => log.replace(/\.log$/, ".exit");
      expect(await waitFor(() => fs.existsSync(exitFile(ended.log)))).toBe(
        true,
      );
      const live = begin("sleep 300");
      expect(fs.existsSync(live.log)).toBe(true);

      const real = process.kill.bind(process);
      const spy = jest
        .spyOn(process, "kill")
        .mockImplementation(((pid: number, sig?: string | number) =>
          pid === -424244 ? true : real(pid, sig as any)) as any);
      killProcessTree(fakeChild(424244));
      spy.mockClear();

      killAllBackgroundJobs();

      expect(spy).toHaveBeenCalledWith(-424244, "SIGKILL");
      expect(spy).toHaveBeenCalledWith(-live.pid, "SIGKILL");
      for (const job of [ended, live]) {
        expect(fs.existsSync(job.log)).toBe(false);
        expect(fs.existsSync(exitFile(job.log))).toBe(false);
      }
      // The pending timer was cleared: no second SIGKILL for the fake group.
      spy.mockClear();
      await sleep(1300);
      expect(spy).not.toHaveBeenCalled();
    },
  );

  posix(
    "a job forgotten by the exit hook leaves no exit file when its child exits later",
    async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bash-forgot-"));
      const text = startBackgroundJob({
        command: "sleep 300",
        cwd: process.cwd(),
        tempDir,
        threadId: "forgot-thread",
      });
      const log = text.match(/Log: (.+)/)![1];
      const pid = parseInt(text.match(/pid (\d+)/)![1], 10);
      killAllBackgroundJobs();
      // The group was killed; wait for the shell to be gone, then give its
      // exit event time to run.
      expect(await waitFor(() => !alive(pid))).toBe(true);
      await sleep(500);
      expect(fs.existsSync(log.replace(/\.log$/, ".exit"))).toBe(false);
      expect(fs.existsSync(log)).toBe(false);
    },
    30000,
  );
});

describe("schemas", () => {
  it("bash advertises only command as required", () => {
    const json = toJsonSchema(createBashTool(process.cwd()).schema) as {
      required?: string[];
      properties: Record<string, unknown>;
    };
    expect(json.required).toEqual(["command"]);
    expect(json.properties).toHaveProperty("run_in_background");
  });

  it("bash_output advertises only job_id as required", () => {
    const json = toJsonSchema(createBashOutputTool().schema) as {
      required?: string[];
      properties: Record<string, unknown>;
    };
    expect(json.required).toEqual(["job_id"]);
    expect(json.properties).toHaveProperty("wait_seconds");
  });

  it("bash_kill advertises only job_id as required", () => {
    const json = toJsonSchema(createBashKillTool().schema) as {
      required?: string[];
    };
    expect(json.required).toEqual(["job_id"]);
  });
});
