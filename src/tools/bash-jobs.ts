/**
 * Background shell jobs: the long-running half of the bash tool.
 *
 * `bash` with `run_in_background` starts a command detached, in its own
 * process group, with its output appended to a log file and its exit code
 * written to a file when it ends. `bash_output` reads what the job has said
 * since the last read; `bash_kill` stops it and everything it started.
 *
 * State lives in this module so the three tools share one registry however
 * many times they are constructed. A job belongs to the thread that started
 * it, and no other thread can read or stop it.
 *
 * A job ends within a few seconds after the agent stops, however the agent
 * stops. On POSIX each job's shell carries a watchdog (see `WATCHDOG_SCRIPT`)
 * that notices the agent is gone and ends the job's process group: it covers
 * a signal or a hard kill, which run no exit hook. The exit hook
 * (`killAllBackgroundJobs`) ends the groups at once on a normal exit. A job
 * is also bounded by a lifetime cap.
 */

import { DynamicStructuredTool } from "@langchain/core/tools";
import type { RunnableConfig } from "@langchain/core/runnables";
import { z } from "zod";
import { spawn, type ChildProcess } from "child_process";
import { randomBytes } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import * as fs from "node:fs";
import * as path from "node:path";

/** Largest foreground or background output returned in one result. */
export const MAX_OUTPUT_CHARS = 30000;
/** Longest one tool call may take, in milliseconds (the bash maximum). */
export const MAX_CALL_MS = 600000;
/**
 * Grace between SIGTERM and SIGKILL when stopping a process group on POSIX.
 */
export const PROCESS_GROUP_KILL_GRACE_MS = 1000;

/**
 * Limits on background jobs. Mutable so tests can shrink them; nothing else
 * changes them.
 *
 * - `maxRunningPerThread`: each job is a whole process tree on the user's own
 *   machine, and builds and test runs use every core they can get. Four is
 *   enough for a build, a test run, a server and a watcher at once, and it
 *   stops a loop of starts from exhausting the machine.
 * - `maxRunning`: the same limit across all threads, so many threads cannot
 *   together do what one may not.
 * - `maxFinished` and `finishedTtlMs`: an ended job's record and files are
 *   kept so its output can still be read, then removed once more than
 *   `maxFinished` have ended or one ended longer ago than the age limit.
 * - `maxLifetimeMs`: a job stops after six hours. The longest legitimate
 *   install, build or test run is far shorter; the cap exists so a forgotten
 *   server or a hung command cannot run for days, including after the agent
 *   was killed by a signal and could not clean up.
 */
export const BACKGROUND_JOB_LIMITS = {
  maxRunningPerThread: 4,
  maxRunning: 8,
  maxFinished: 20,
  finishedTtlMs: 60 * 60 * 1000,
  maxLifetimeMs: 6 * 60 * 60 * 1000,
};

/**
 * Clip long output, keeping the start and the end: most failures are
 * reported last, so the end matters more than the start. The result is never
 * longer than `maxChars`, marker included.
 */
export function clipOutput(
  content: string,
  maxChars: number = MAX_OUTPUT_CHARS,
): string {
  if (content.length <= maxChars) return content;
  const marker = (omitted: number) =>
    `\n\n...[${omitted} characters truncated from the middle]...\n\n`;
  // The marker is sized for the largest possible count, so the real one
  // (never longer) always fits.
  const budget = Math.max(0, maxChars - marker(content.length).length);
  let headEnd = Math.floor(budget * 0.4);
  let tailStart = content.length - (budget - headEnd);
  // Never cut a surrogate pair in two: move the cut inwards, which only
  // shortens what is kept.
  if (headEnd > 0 && isHighSurrogate(content.charCodeAt(headEnd - 1))) {
    headEnd -= 1;
  }
  if (
    tailStart < content.length &&
    isLowSurrogate(content.charCodeAt(tailStart))
  ) {
    tailStart += 1;
  }
  const omitted = tailStart - headEnd;
  return content.slice(0, headEnd) + marker(omitted) + content.slice(tailStart);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Children already sent a stop signal; each is signalled only once. Keyed by
 * the child object, never by pid: a pid is reused by the OS once its group is
 * gone, so a remembered pid could make a later job's group be skipped.
 */
const signalledChildren = new WeakSet<ChildProcess>();

/**
 * Children whose SIGKILL escalation has not fired yet, with the group to kill
 * and the timer that will do it. The escalation removes its entry when it
 * sends SIGKILL, so no pid is remembered after that.
 */
const pendingEscalations = new Map<
  ChildProcess,
  { pid: number; timer: NodeJS.Timeout }
>();

/**
 * Stop a detached command's whole process tree.
 *
 * On Windows `detached` means "own console", not "own process group", so
 * this is a plain `kill()`. On POSIX the child leads its own group (pid ===
 * pgid): SIGTERM the group, then SIGKILL it after a grace period for
 * anything that ignored the first. Both are best-effort.
 */
export function killProcessTree(child: ChildProcess): void {
  if (process.platform === "win32") {
    try {
      child.kill();
    } catch {
      // best effort
    }
    return;
  }
  const pid = child.pid;
  if (pid === undefined) return; // spawn never produced a pid
  // A child is signalled once: a second request for it changes nothing.
  // Tracking is by child object, so a later job whose pid the OS reused is
  // never mistaken for this one.
  if (signalledChildren.has(child)) return;
  signalledChildren.add(child);
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    // Group already gone (ESRCH).
  }
  const timer = setTimeout(() => {
    pendingEscalations.delete(child);
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }, PROCESS_GROUP_KILL_GRACE_MS);
  timer.unref?.();
  pendingEscalations.set(child, { pid, timer });
}

type EndReason = "killed" | "lifetime";

interface Job {
  id: string;
  threadId: string;
  command: string;
  child: ChildProcess;
  pid: number | undefined;
  logPath: string;
  exitPath: string;
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  endReason?: EndReason;
  spawnError?: string;
  /** Bytes of the log already returned by `bash_output`. */
  readOffset: number;
  /** Decodes the log across reads, so a split character stays whole. */
  decoder: StringDecoder;
  lifetimeTimer?: NodeJS.Timeout;
  ended: Promise<void>;
  markEnded: () => void;
}

const jobs = new Map<string, Job>();
let exitHookInstalled = false;

function threadIdFrom(config?: RunnableConfig): string | undefined {
  const id = config?.configurable?.thread_id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function truthy(value: unknown): boolean {
  return (
    value === true ||
    (typeof value === "string" && /^true$/i.test(value.trim()))
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function running(): Job[] {
  return [...jobs.values()].filter((j) => j.endedAt === undefined);
}

function snippet(command: string): string {
  const one = command.replace(/\s+/g, " ").trim();
  return one.length > 60 ? `${one.slice(0, 57)}...` : one;
}

/** The job, or undefined when it does not exist or belongs to another thread. */
function findJob(id: unknown, config?: RunnableConfig): Job | undefined {
  if (typeof id !== "string") return undefined;
  const job = jobs.get(id.trim());
  if (!job) return undefined;
  if (job.threadId !== threadIdFrom(config)) return undefined;
  return job;
}

function noSuchJob(id: unknown): string {
  return `No background job with id "${String(id)}". Ids come from a bash call with run_in_background.`;
}

function statusLine(job: Job): string {
  const end = job.endedAt ?? Date.now();
  const elapsed = formatDuration(end - job.startedAt);
  if (job.endedAt === undefined) {
    return `Job ${job.id}: running (${elapsed} elapsed, pid ${job.pid})`;
  }
  if (job.spawnError)
    return `Job ${job.id}: failed to start (${job.spawnError})`;
  if (job.endReason === "lifetime") {
    return `Job ${job.id}: killed after reaching the ${formatDuration(BACKGROUND_JOB_LIMITS.maxLifetimeMs)} limit (${elapsed} elapsed)`;
  }
  if (job.endReason === "killed") {
    return `Job ${job.id}: killed by bash_kill (${elapsed} elapsed)`;
  }
  if (job.exitCode === null || job.exitCode === undefined) {
    return `Job ${job.id}: killed by signal ${job.signal ?? "unknown"} (${elapsed} elapsed)`;
  }
  return `Job ${job.id}: exited with code ${job.exitCode} (${elapsed} elapsed)`;
}

function finishJob(
  job: Job,
  code: number | null,
  signal: NodeJS.Signals | null,
): void {
  // Every path that drops a job from the registry ends it first, so this
  // also keeps a late exit event from writing a removed job's status file.
  if (job.endedAt !== undefined) return;
  job.endedAt = Date.now();
  job.exitCode = code;
  job.signal = signal;
  if (job.lifetimeTimer) clearTimeout(job.lifetimeTimer);
  try {
    fs.writeFileSync(
      job.exitPath,
      code === null ? `signal ${signal ?? "unknown"}\n` : `${code}\n`,
    );
  } catch {
    // The status is still held in memory.
  }
  // A job is its shell. Whatever it left running in the group goes with it,
  // so nothing outlives the job it was started for.
  killProcessTree(job.child);
  job.markEnded();
  pruneFinishedJobs();
}

/** Remove one ended job's record and its files. */
function forgetJob(job: Job): void {
  jobs.delete(job.id);
  for (const file of [job.logPath, job.exitPath]) {
    try {
      fs.unlinkSync(file);
    } catch {
      // Already gone.
    }
  }
}

/**
 * Forget ended jobs that are too old, and the oldest ones beyond the count
 * limit.
 */
function pruneFinishedJobs(): void {
  const { maxFinished, finishedTtlMs } = BACKGROUND_JOB_LIMITS;
  const now = Date.now();
  const finished = [...jobs.values()]
    .filter((j) => j.endedAt !== undefined)
    .sort((a, b) => a.endedAt! - b.endedAt!);
  let count = finished.length;
  for (const job of finished) {
    if (count > maxFinished || now - job.endedAt! > finishedTtlMs) {
      forgetJob(job);
      count -= 1;
    }
  }
}

/**
 * Kill background jobs at once when the agent process exits, where no timer
 * can fire, so every signal here is SIGKILL sent directly:
 *
 * - every group whose escalation is still pending (its timer is cleared
 *   first, so it cannot fire later);
 * - every running job's group that was not signalled yet.
 *
 * It then removes the log and exit files of every job in the registry,
 * running or ended (nothing can read them through bash_output once the
 * process is gone), and clears the registry. Safe to call more than once.
 */
export function killAllBackgroundJobs(): void {
  for (const { pid, timer } of pendingEscalations.values()) {
    clearTimeout(timer);
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  pendingEscalations.clear();
  for (const job of running()) {
    if (job.lifetimeTimer) clearTimeout(job.lifetimeTimer);
    job.endReason = "killed";
    try {
      if (process.platform === "win32" || job.pid === undefined) {
        job.child.kill();
      } else if (!signalledChildren.has(job.child)) {
        signalledChildren.add(job.child);
        process.kill(-job.pid, "SIGKILL");
      }
    } catch {
      // Already gone.
    }
    job.endedAt = Date.now();
    job.markEnded();
  }
  for (const job of [...jobs.values()]) forgetJob(job);
  jobs.clear();
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Deliberately the "exit" event only. A SIGTERM or SIGINT listener would
  // replace Node's default exit on that signal and change how the process
  // stops. A signal that ends the process skips this hook, and so does a
  // hard kill; each job's watchdog covers those cases.
  process.on("exit", killAllBackgroundJobs);
}

export interface StartJobOptions {
  command: string;
  cwd: string;
  /** The writable directory the log and exit files go under. */
  tempDir: string;
  threadId: string | undefined;
}

/**
 * The script of the `sh` that runs a POSIX job: the job's own shell, with a
 * watchdog beside the command.
 *
 * A job leaves the agent's process group (it needs its own to be stopped as
 * a unit), so a signal sent to the agent's group never reaches it, and a
 * signal that ends the agent runs no cleanup. The watchdog is a background
 * subshell that ignores TERM from the start, so a TERM sent to the job's
 * group (by bash_kill, by the cleanup when the job ends, or by the lifetime
 * cap) does not stop it. It checks every 2 seconds that the agent's pid
 * still exists. When it does not, the watchdog sends TERM to its own process
 * group (the job's), waits 5 seconds, then sends KILL. When the command
 * ends, the shell stops the watchdog with KILL (TERM would be ignored) and
 * exits with the command's exit code. The `sleep` the killed watchdog may
 * leave behind also ignores TERM; it ends on its own within 2 seconds, or
 * sooner with the group's KILL.
 *
 * The agent counts as gone only once its pid is reaped: `kill -0` also
 * succeeds for a zombie that has exited but not been waited for. That is
 * enough: a dead process is reaped by its parent, or by init once the parent
 * is gone, within moments, and the next check then sees it missing.
 *
 * The agent's pid and the command are positional arguments ($1, $2), never
 * part of the script text.
 *
 * Windows has no process groups to signal; there the host's job object ends
 * every descendant of the agent, so the watchdog is POSIX-only.
 */
const WATCHDOG_SCRIPT = [
  "( trap '' TERM;",
  'while kill -0 "$1" 2>/dev/null; do sleep 2; done;',
  "kill -TERM 0; sleep 5; kill -KILL 0 ) &",
  "w=$!;",
  'sh -c "$2"; rc=$?;',
  'kill -KILL "$w" 2>/dev/null; exit $rc',
].join(" ");

function watchedShellArgs(command: string): string[] {
  return ["-c", WATCHDOG_SCRIPT, "sh", String(process.pid), command];
}

/**
 * The same watchdog around a program that is run by its arguments, so that
 * no shell interprets them. The watchdog's own output goes nowhere: it must
 * not hold open the pipes the program's output is read from.
 */
const WATCHDOG_PROGRAM_SCRIPT = [
  "( trap '' TERM;",
  'while kill -0 "$1" 2>/dev/null; do sleep 2; done;',
  "kill -TERM 0; sleep 5; kill -KILL 0 ) >/dev/null 2>&1 &",
  "w=$!; shift;",
  '"$@"; rc=$?;',
  'kill -KILL "$w" 2>/dev/null; exit $rc',
].join(" ");

/**
 * Arguments for `sh` that run `program` with `args` under the watchdog.
 * POSIX only. Spawn it `detached`, so that it leads a process group of its
 * own: the watchdog ends that group when the agent is gone, and
 * `killProcessTree` ends it on a timeout or a stop. The exit code is the
 * program's.
 */
export function watchedProgramArgs(program: string, args: string[]): string[] {
  return [
    "-c",
    WATCHDOG_PROGRAM_SCRIPT,
    "sh",
    String(process.pid),
    program,
    ...args,
  ];
}

/** Start a detached job and return the text the `bash` call answers with. */
export function startBackgroundJob(options: StartJobOptions): string {
  const threadId = options.threadId;
  if (threadId === undefined) {
    return "Not started: background jobs belong to a conversation, and this call has none. Run the command in the foreground, or raise the timeout.";
  }
  pruneFinishedJobs();
  const live = running();
  const mine = live.filter((j) => j.threadId === threadId);
  const { maxRunning, maxRunningPerThread } = BACKGROUND_JOB_LIMITS;
  if (mine.length >= maxRunningPerThread) {
    const list = mine.map((j) => `${j.id} (${snippet(j.command)})`).join("; ");
    return `Not started: ${mine.length} background jobs are already running (the limit is ${maxRunningPerThread}). Wait for one to finish with bash_output, or stop one with bash_kill. Running: ${list}`;
  }
  if (live.length >= maxRunning) {
    return `Not started: the machine is already running ${live.length} background jobs for all conversations (the limit is ${maxRunning}). Try again when one has finished.`;
  }

  let id = `job-${randomBytes(3).toString("hex")}`;
  while (jobs.has(id)) id = `job-${randomBytes(3).toString("hex")}`;

  const dir = path.join(options.tempDir, "sia-bash-jobs");
  const logPath = path.join(dir, `${id}.log`);
  const exitPath = path.join(dir, `${id}.exit`);

  let fd: number;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fd = fs.openSync(logPath, "a", 0o600);
  } catch (error: any) {
    return `Not started: cannot write the job's log under ${dir}: ${error.message}`;
  }

  let child: ChildProcess;
  try {
    // The command string is run by a shell: running an agent-authored
    // command is this tool's documented purpose, with the agent's own
    // privileges (see bash-tool.ts). On POSIX it runs under the watchdog
    // shell; on Windows it runs through cmd.exe.
    // nosemgrep: javascript.lang.security.audit.spawn-shell-true.spawn-shell-true,javascript.lang.security.detect-child-process.detect-child-process -- shell command execution is this tool's intended, documented purpose.
    child =
      process.platform === "win32"
        ? spawn(options.command, {
            cwd: options.cwd,
            env: { ...process.env },
            shell: true,
            stdio: ["ignore", fd, fd],
            windowsHide: true,
          })
        : spawn("sh", watchedShellArgs(options.command), {
            cwd: options.cwd,
            env: { ...process.env },
            stdio: ["ignore", fd, fd],
            detached: true,
          });
  } catch (error: any) {
    fs.closeSync(fd);
    return `Not started: ${error.message}`;
  }
  // The child holds its own copy of the descriptor.
  fs.closeSync(fd);

  let markEnded!: () => void;
  const ended = new Promise<void>((resolve) => {
    markEnded = resolve;
  });
  const job: Job = {
    id,
    threadId,
    command: options.command,
    child,
    pid: child.pid,
    logPath,
    exitPath,
    startedAt: Date.now(),
    readOffset: 0,
    decoder: new StringDecoder("utf8"),
    ended,
    markEnded,
  };
  jobs.set(id, job);

  child.on("error", (error) => {
    job.spawnError = error.message;
    finishJob(job, null, null);
  });
  child.on("exit", (code, signal) => finishJob(job, code, signal));
  // The agent must not be kept alive by its jobs.
  child.unref();

  job.lifetimeTimer = setTimeout(() => {
    if (job.endedAt !== undefined) return;
    job.endReason = "lifetime";
    killProcessTree(job.child);
  }, BACKGROUND_JOB_LIMITS.maxLifetimeMs);
  job.lifetimeTimer.unref?.();

  installExitHook();

  return [
    `Started background job ${id} (pid ${job.pid}).`,
    `Log: ${logPath}`,
    `Read it with bash_output (job_id "${id}"); stop it with bash_kill.`,
  ].join("\n");
}

/** Unread bytes above which only the two ends of them are read. */
const READ_ALL_BYTES = 120_000;
/**
 * The two ends read when more than that is unread. Bytes are never fewer
 * than the characters they decode to, so the two ends and their marker stay
 * under `MAX_OUTPUT_CHARS`.
 */
const HEAD_BYTES = 12_000;
const TAIL_BYTES = 16_000;

function readNew(job: Job): string {
  let size: number;
  try {
    size = fs.statSync(job.logPath).size;
  } catch {
    return "";
  }
  const unread = size - job.readOffset;
  if (unread <= 0) return "";
  let fd: number;
  try {
    fd = fs.openSync(job.logPath, "r");
  } catch {
    return "";
  }
  try {
    const readRange = (start: number, length: number): Buffer => {
      const buf = Buffer.alloc(length);
      const n = fs.readSync(fd, buf, 0, length, start);
      return buf.subarray(0, n);
    };
    let text: string;
    if (unread <= READ_ALL_BYTES) {
      // The decoder holds back the bytes of a character not yet fully
      // written, and returns them with the rest on the next read.
      text = job.decoder.write(readRange(job.readOffset, unread));
    } else {
      // Far more than will be shown: read only the two ends.
      const head = job.decoder.write(readRange(job.readOffset, HEAD_BYTES));
      // Start the tail on a character boundary.
      let tailBuf = readRange(size - TAIL_BYTES, TAIL_BYTES);
      let skip = 0;
      while (skip < tailBuf.length && (tailBuf[skip] & 0xc0) === 0x80) skip++;
      tailBuf = tailBuf.subarray(skip);
      job.decoder = new StringDecoder("utf8");
      const tail = job.decoder.write(tailBuf);
      const skipped = unread - HEAD_BYTES - TAIL_BYTES + skip;
      text = `${head}\n\n...[${skipped} bytes truncated from the middle]...\n\n${tail}`;
    }
    job.readOffset = size;
    return clipOutput(text.trim());
  } finally {
    fs.closeSync(fd);
  }
}

function unreadBytes(job: Job): number {
  try {
    return fs.statSync(job.logPath).size - job.readOffset;
  } catch {
    return 0;
  }
}

function coerceNumber(value: unknown): number | undefined {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

export function createBashOutputTool(): DynamicStructuredTool {
  return new DynamicStructuredTool({
    name: "bash_output",
    description:
      "Read a background job's status and the output added since your last read (the start and end are kept if it is long; the log file holds all of it). wait_seconds (up to 600) waits for the job to end or for new output, so you need not poll.",
    schema: z.object({
      job_id: z.string().describe("The id bash returned"),
      wait_seconds: z
        .union([z.number(), z.string()])
        .optional()
        .describe("Wait up to this long for the job to end or print more"),
    }),
    func: async (
      { job_id, wait_seconds }: { job_id: string; wait_seconds?: unknown },
      _runManager?: unknown,
      config?: RunnableConfig,
    ) => {
      try {
        const job = findJob(job_id, config);
        if (!job) return noSuchJob(job_id);

        const waitMs = Math.min(
          Math.max(coerceNumber(wait_seconds) ?? 0, 0) * 1000,
          MAX_CALL_MS,
        );
        const deadline = Date.now() + waitMs;
        while (
          job.endedAt === undefined &&
          unreadBytes(job) <= 0 &&
          Date.now() < deadline &&
          !config?.signal?.aborted
        ) {
          await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
        }

        const output = readNew(job);
        return [
          statusLine(job),
          `Log (all output): ${job.logPath}`,
          output
            ? `New output since the last read:\n${output}`
            : "No new output since the last read.",
        ].join("\n");
      } catch (error: any) {
        return `Error reading background job: ${error.message}`;
      }
    },
  });
}

export function createBashKillTool(): DynamicStructuredTool {
  return new DynamicStructuredTool({
    name: "bash_kill",
    description: "Stop a background job and everything it started.",
    schema: z.object({
      job_id: z.string().describe("The id bash returned"),
    }),
    func: async (
      { job_id }: { job_id: string },
      _runManager?: unknown,
      config?: RunnableConfig,
    ) => {
      try {
        const job = findJob(job_id, config);
        if (!job) return noSuchJob(job_id);
        if (job.endedAt !== undefined) {
          return `Already ended. ${statusLine(job)}`;
        }
        job.endReason = "killed";
        killProcessTree(job.child);
        let giveUp: NodeJS.Timeout | undefined;
        await Promise.race([
          job.ended,
          new Promise<void>((resolve) => {
            giveUp = setTimeout(resolve, PROCESS_GROUP_KILL_GRACE_MS + 2000);
          }),
        ]);
        clearTimeout(giveUp);
        return job.endedAt !== undefined
          ? statusLine(job)
          : `Stop signal sent to job ${job.id}; it has not ended yet. Check with bash_output.`;
      } catch (error: any) {
        return `Error stopping background job: ${error.message}`;
      }
    },
  });
}

export { threadIdFrom, truthy };
