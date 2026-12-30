/**
 * Bash Tool - One-shot Shell Command Execution
 *
 * Executes each command as a discrete child process via the platform shell.
 * There is no persistent session: state (working directory, environment
 * variables) does not carry between calls — compose with `cd x && …` when a
 * command needs a project subdirectory. This keeps the tool simple, robust, and
 * cross-platform (the shell is resolved per platform), and makes a
 * missing/broken shell fail fast instead of hanging.
 *
 * Features:
 * - Platform shell resolution (cmd.exe / sh) via `shell: true`
 * - Native exit-code reporting
 * - Timeout via AbortController (default 2min, clamp 1s–10min); a timed-out
 *   command returns the output it had produced
 * - A foreground command ends, with everything it started, when the run it
 *   belongs to is stopped; a background job is left running
 * - Output clipped to 30KB, keeping the start and the end
 * - `run_in_background` for commands that outlast the timeout (see
 *   bash-jobs.ts); `bash_output` and `bash_kill` read and stop them
 */

import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import { spawn } from "child_process";
import { tmpdir } from "node:os";
import type { RunnableConfig } from "@langchain/core/runnables";
import {
  clipOutput,
  createBashKillTool,
  createBashOutputTool,
  killProcessTree,
  MAX_CALL_MS,
  startBackgroundJob,
  threadIdFrom,
  truthy,
} from "./bash-jobs.js";
import { runStopSignal } from "../utils/run-signal.js";

/** Default command timeout (2 minutes). */
const DEFAULT_TIMEOUT_MS = 120000;
/** Minimum command timeout (1 second). */
const MIN_TIMEOUT_MS = 1000;
/** Maximum command timeout (10 minutes). */
const MAX_TIMEOUT_MS = MAX_CALL_MS;
/**
 * Combine stdout and stderr into a single output string
 */
function combineOutput(stdout: string, stderr: string): string {
  const parts: string[] = [];
  if (stdout) parts.push(stdout);
  if (stderr) parts.push(stderr);
  return parts.join("\n").trim();
}

/**
 * Run a single command to completion in a fresh shell process.
 *
 * Resolves with the combined output (prefixed with an exit-code line when
 * non-zero), a timeout message if the command exceeds `timeoutMs`, or an error
 * message if the shell fails to start — the last case resolves immediately
 * rather than hanging.
 *
 * When `stopSignal` aborts, the command and everything it started are ended
 * the way a timeout ends them, and the output so far is returned. A command
 * is not started at all under a signal that has already aborted.
 */
function runCommand(
  command: string,
  timeoutMs: number,
  cwd: string,
  stopSignal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve) => {
    if (stopSignal?.aborted) {
      resolve(
        "Command stopped: the run was stopped before the command started.",
      );
      return;
    }

    const controller = new AbortController();
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let stopped = false;

    const finish = (result: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopSignal?.removeEventListener("abort", onStop);
      resolve(result);
    };

    // `shell: true` resolves cmd.exe on Windows and /bin/sh elsewhere, so the
    // command string is interpreted natively on each platform. Running an
    // agent-authored shell command is this tool's explicit, documented
    // purpose — the shell interpretation is intended, not an injection sink.
    // This spawns an ordinary child process with the agent's own OS-level
    // privileges and environment; it has no sandboxing of its own. Any
    // confinement (container, restricted user, filesystem/network namespace)
    // has to come from whatever supervises the agent process.
    // nosemgrep: javascript.lang.security.audit.spawn-shell-true.spawn-shell-true,javascript.lang.security.detect-child-process.detect-child-process -- shell command execution is this tool's intended, documented purpose.
    const child = spawn(command, {
      cwd,
      env: { ...process.env },
      shell: true,
      signal: controller.signal,
      stdio: ["ignore", "pipe", "pipe"],
      // POSIX only: leads its own process group (pid === gid) so a timeout
      // can reap the whole tree, not just the shell. Meaningless on
      // Windows, where it would instead open a new console.
      detached: process.platform !== "win32",
    });

    const timer = setTimeout(() => {
      timedOut = true;
      // Node's own signal-to-spawn integration reaps the immediate shell
      // process and surfaces an AbortError on `child.on("error", ...)`
      // below; keeping it is harmless (the `settled` guard dedupes) and
      // preserves that path for anything relying on it. The explicit kill
      // below is what actually reaches the rest of a POSIX process group.
      controller.abort();
      killProcessTree(child);
    }, timeoutMs);
    timer.unref?.();

    // The run was stopped: end the command exactly as a timeout does.
    const onStop = () => {
      if (settled) return;
      stopped = true;
      controller.abort();
      killProcessTree(child);
    };
    stopSignal?.addEventListener("abort", onStop, { once: true });

    // A decoding stream keeps a multi-byte character that arrives split
    // across two chunks whole.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (data) => {
      stdout += data;
    });
    child.stderr?.on("data", (data) => {
      stderr += data;
    });

    // A timeout still returns what the command printed before it: the last
    // lines usually say how far it got.
    const timeoutResult = () =>
      `Command timed out after ${timeoutMs}ms\n\nOutput before the timeout:\n${
        clipOutput(combineOutput(stdout, stderr)) || "(no output)"
      }`;
    const stoppedResult = () =>
      `Command stopped: the run was stopped before the command finished\n\nOutput before the stop:\n${
        clipOutput(combineOutput(stdout, stderr)) || "(no output)"
      }`;

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (stopped) {
        finish(stoppedResult());
        return;
      }
      if (timedOut) {
        finish(timeoutResult());
        return;
      }
      // Shell missing / failed to spawn — fail fast with a clear message.
      finish(`Error executing command: ${error.message}`);
    });

    child.on("close", (code, signal) => {
      if (stopped) {
        finish(stoppedResult());
        return;
      }
      if (timedOut) {
        finish(timeoutResult());
        return;
      }
      const combined = clipOutput(combineOutput(stdout, stderr));
      if (code === 0) {
        finish(combined || "(no output)");
      } else if (code === null) {
        finish(
          `Command terminated by signal ${signal}\n\n${combined || "(no output)"}`,
        );
      } else {
        finish(
          `Command exited with code ${code}\n\n${combined || "(no output)"}`,
        );
      }
    });
  });
}

/**
 * Create the bash tool for command execution.
 *
 * Returns a DynamicStructuredTool that runs each command as a one-shot shell
 * process from the project root.
 *
 * @param projectRoot The project root directory (working directory for commands)
 * @param tempDir The writable directory for scratch files, named in the
 *   description and used for background jobs' log files. A confined process
 *   may be denied the system-wide temp directory, and an agent that never
 *   reads the environment block (a sub-agent) learns the usable one here.
 * @returns Configured bash tool
 */
export function createBashTool(
  projectRoot: string,
  tempDir: string = tmpdir(),
): DynamicStructuredTool & {
  cleanup?: () => void;
} {
  const tool = new DynamicStructuredTool({
    name: "bash",
    description: `Run a shell command in the project directory and return its output and exit code.

Use it for builds and tests, git inspection (status, diff, log), package management, and other commands that need a shell. To read, edit, write or search files, prefer read_file, edit_file, write_file, grep and search.

Each call runs in a fresh shell (cmd.exe on Windows, sh elsewhere): the working directory and exported variables do not persist, so prefix 'cd <dir> && ...' when a command needs a project subdirectory. For a file anywhere else, pass its absolute path and stay where you are: a shell can write temporary files where it runs (a heredoc may), which fails in a read-only directory. Chain dependent commands with &&. Output over 30,000 characters keeps its start and end.

A command that may run longer than 10 minutes (an install, a test suite, a build): set run_in_background. It returns a job id at once; read it with bash_output, stop it with bash_kill. A job ends within a few seconds after the agent stops, and none runs past 6 hours.

Working directory: ${projectRoot}
Temp directory (writable; put scratch files here, not in /tmp): ${tempDir}`,

    schema: z.object({
      command: z.string().describe("The command to run"),
      description: z
        .string()
        .optional()
        .describe("What the command does, in 5-10 words"),
      // No `.default()`: a defaulted field is advertised to the model as
      // required. The default is applied in `func`.
      timeout: z
        .number()
        .optional()
        .describe("Timeout in ms (default 120000, max 600000)"),
      // A string is accepted because models sometimes send "true"; it is
      // coerced in `func` (a transform would break the advertised schema).
      run_in_background: z
        .union([z.boolean(), z.string()])
        .optional()
        .describe("Start detached and return a job id; timeout is ignored"),
    }),

    func: async (
      {
        command,
        description: _description,
        timeout,
        run_in_background,
      }: {
        command: string;
        description?: string;
        timeout?: number;
        run_in_background?: boolean | string;
      },
      _runManager?: unknown,
      config?: RunnableConfig,
    ) => {
      try {
        if (truthy(run_in_background)) {
          return startBackgroundJob({
            command,
            cwd: projectRoot,
            tempDir,
            threadId: threadIdFrom(config),
          });
        }

        // Validate and clamp timeout
        const effectiveTimeout = Math.min(
          Math.max(timeout || DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS),
          MAX_TIMEOUT_MS,
        );

        // Output is clipped (start and end kept) inside runCommand.
        return await runCommand(
          command,
          effectiveTimeout,
          projectRoot,
          runStopSignal(config),
        );
      } catch (error: any) {
        return `Error executing bash command: ${error.message}`;
      }
    },
  });

  // No persistent sessions to tear down; keep a no-op cleanup for callers that
  // expect the previous session-based tool's shape.
  (tool as any).cleanup = () => {};

  return tool;
}

/**
 * The bash tool with the two tools that manage its background jobs.
 * Register all three together: a job started by `bash` is unreachable
 * without `bash_output` and `bash_kill`.
 */
export function createBashTools(
  projectRoot: string,
  tempDir: string = tmpdir(),
): DynamicStructuredTool[] {
  return [
    createBashTool(projectRoot, tempDir),
    createBashOutputTool(),
    createBashKillTool(),
  ];
}
