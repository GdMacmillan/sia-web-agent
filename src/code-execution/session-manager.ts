/**
 * Code Execution Session Manager
 *
 * Provides thread-isolated TypeScript execution sessions using tsx.
 * Follows the BashSessionManager pattern for consistency.
 *
 * Features:
 * - Persistent session state per thread
 * - Workspace directory isolation per session
 * - Timeout support (default 60s, max 5min)
 * - Output truncation (30KB limit)
 * - Clean process lifecycle management: a timeout, or a stop of the run the
 *   code belongs to, ends the code and everything it started
 */

import { spawn, type ChildProcess } from "child_process";
import { randomUUID } from "crypto";
import { mkdirSync, existsSync, rmSync, writeFileSync, unlinkSync } from "fs";
import { join } from "path";
import { sanitizePathSegment } from "../utils/fs-compat.js";
import { killProcessTree, watchedProgramArgs } from "../tools/bash-jobs.js";

/** Maximum output size in characters before truncation */
const MAX_OUTPUT_CHARS = 30000;

/** Strip ANSI escape sequences from a string */
// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1b\[[0-9;]*[a-zA-Z]|\x1b\].*?\x07/g;
function stripAnsi(str: string): string {
  return str.replace(ANSI_REGEX, "");
}

/** Default timeout for code execution (60 seconds) */
const DEFAULT_TIMEOUT_MS = 60000;

/** Maximum timeout for code execution (5 minutes) */
const MAX_TIMEOUT_MS = 300000;

/**
 * Clip long strings to prevent token overflow
 */
export function clipOutput(
  content: string,
  maxChars: number = MAX_OUTPUT_CHARS,
): string {
  if (content.length <= maxChars) return content;
  return content.slice(0, maxChars) + "\n\n...[output truncated at 30KB]...";
}

/**
 * Resolve how to invoke tsx on this machine.
 *
 * Prefers running tsx's CLI entry directly with the current Node binary. This
 * avoids the `.bin/tsx` shim (a `.cmd` batch file on Windows that cannot be
 * spawned without a shell — and routing `--eval` code through a shell would
 * corrupt it) and any reliance on `npx`/PATH. tsx is a direct dependency, so
 * its CLI is present once dependencies are installed on-device.
 *
 * @param projectRoot - The project root whose node_modules to resolve from
 * @returns The command + fixed leading args to spawn, or null if tsx is absent
 */
function resolveTsxCommand(
  projectRoot: string,
): { command: string; args: string[] } | null {
  // Fall back to cwd when no project root is given (mirrors the old spawn
  // cwd-default). Both are trusted host paths.
  const roots = [projectRoot, process.cwd()].filter(Boolean);
  for (const root of roots) {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- root is trusted host config, joined with a fixed literal path.
    const cliEntry = join(root, "node_modules", "tsx", "dist", "cli.mjs");
    if (existsSync(cliEntry)) {
      return { command: process.execPath, args: [cliEntry] };
    }
  }
  return null;
}

/**
 * Result of code execution
 */
export interface ExecutionResult {
  /** Combined stdout/stderr output */
  output: string;
  /** Exit code (0 = success) */
  exitCode: number | null;
  /** Whether execution timed out */
  timedOut: boolean;
  /** Set when the run the code belongs to was stopped before the code ended */
  stopped?: boolean;
  /** Error message if execution failed to start */
  error?: string;
}

/** What a stopped execution reports ahead of the output it had produced. */
const STOPPED_NOTE =
  "Execution stopped: the run was stopped before the code finished.";

/**
 * CodeExecutionSession manages TypeScript execution for a single thread
 *
 * Each session has its own workspace directory for file isolation.
 * Code is written to a temporary `.mts` script inside the workspace and run
 * with tsx, so relative import specifiers (like './tools-api/') resolve
 * against the workspace while cwd stays projectRoot for relative file paths.
 */
export class CodeExecutionSession {
  private workspaceDir: string;
  private projectRoot: string;
  private isExecuting = false;

  constructor(threadId: string, baseWorkspaceDir: string, projectRoot: string) {
    // Sanitize the thread id into a safe path segment: a LangGraph thread id
    // can contain characters that are invalid in a Windows directory name
    // (e.g. `:` from ISO timestamps) or traversal sequences (`..`).
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
    this.workspaceDir = join(baseWorkspaceDir, sanitizePathSegment(threadId));
    this.projectRoot = projectRoot;
    this.ensureWorkspaceDir();
  }

  /**
   * Get the workspace directory for this session
   */
  getWorkspaceDir(): string {
    return this.workspaceDir;
  }

  /**
   * Ensure workspace directory exists
   */
  private ensureWorkspaceDir(): void {
    if (!existsSync(this.workspaceDir)) {
      mkdirSync(this.workspaceDir, { recursive: true });
    }
  }

  /**
   * Execute TypeScript code in the session
   *
   * @param code The TypeScript code to execute
   * @param timeout Maximum execution time in milliseconds
   * @param stopSignal Ends the code, and everything it started, when it
   *   aborts: the stop signal of the run the code belongs to
   * @returns Execution result with output and exit code
   */
  async execute(
    code: string,
    timeout: number = DEFAULT_TIMEOUT_MS,
    stopSignal?: AbortSignal,
  ): Promise<ExecutionResult> {
    if (stopSignal?.aborted) {
      return {
        output: STOPPED_NOTE,
        exitCode: null,
        timedOut: false,
        stopped: true,
      };
    }

    // Prevent concurrent executions on the same session
    if (this.isExecuting) {
      return {
        output:
          "Error: Session is busy executing another command. Please wait.",
        exitCode: 1,
        timedOut: false,
        error: "Session busy",
      };
    }

    this.isExecuting = true;

    // A unique script name per execution avoids clashing with a lingering
    // killed process from an earlier run in the same workspace.
    const scriptPath = join(this.workspaceDir, `.exec-${randomUUID()}.mts`);

    try {
      // Validate and cap timeout
      const effectiveTimeout = Math.min(
        Math.max(timeout, 1000),
        MAX_TIMEOUT_MS,
      );

      // Write the code verbatim to a `.mts` script in the workspace: the
      // extension forces ESM regardless of any package.json on the host, and
      // running a real file gives relative import specifiers (like
      // './tools-api/') the workspace as their resolution base.
      writeFileSync(scriptPath, code);

      // Execute the script
      const result = await this.runTsx(
        scriptPath,
        effectiveTimeout,
        stopSignal,
      );
      return result;
    } finally {
      try {
        unlinkSync(scriptPath);
      } catch {
        // Ignore unlink errors (e.g. the write itself failed)
      }
      this.isExecuting = false;
    }
  }

  /**
   * Run a TypeScript script via tsx subprocess
   */
  private runTsx(
    scriptPath: string,
    timeout: number,
    stopSignal?: AbortSignal,
  ): Promise<ExecutionResult> {
    return new Promise((resolve) => {
      let outputBuffer = "";
      let errorBuffer = "";
      let timedOut = false;
      let stopped = false;
      let processExited = false;

      // Resolve tsx on-device (cross-platform, no npx/PATH/.cmd-shim reliance).
      const tsx = resolveTsxCommand(this.projectRoot);
      if (!tsx) {
        resolve({
          output:
            "Error: tsx runtime not found under node_modules. Install dependencies on this machine before using execute_code.",
          exitCode: 1,
          timedOut: false,
          error: "tsx not found",
        });
        return;
      }

      // Spawn tsx on the script file. The path is plain argv (no shell, no
      // import-specifier semantics), so this is Windows-safe as-is.
      // cwd is projectRoot so relative file paths (like ./data.csv) work naturally.
      //
      // On POSIX the code leads a process group of its own, so that a timeout
      // or a stop can end everything it started and not only the code. A
      // group of its own is no longer ended with the agent's, so it runs
      // under the watchdog that ends it when the agent is gone. Windows has
      // no process groups to signal; there the host ends the agent's
      // descendants with the agent.
      const ownGroup = process.platform !== "win32";
      const tsxArgs = [...tsx.args, scriptPath];
      const tsxProcess: ChildProcess = spawn(
        ownGroup ? "sh" : tsx.command,
        ownGroup ? watchedProgramArgs(tsx.command, tsxArgs) : tsxArgs,
        {
          detached: ownGroup,
          cwd: this.projectRoot,
          env: {
            ...process.env,
            // Ensure consistent behavior
            NODE_ENV: process.env.NODE_ENV || "development",
            // Prevent interactive prompts
            CI: "true",
            // Remove NODE_OPTIONS to prevent parent preloads (e.g. dotenv)
            // from injecting output into the subprocess
            NODE_OPTIONS: "",
            // Suppress ANSI color codes in subprocess output
            NO_COLOR: "1",
            FORCE_COLOR: "0",
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );

      // Unref so process doesn't keep Node alive
      tsxProcess.unref();

      // Collect stdout
      tsxProcess.stdout?.on("data", (data) => {
        outputBuffer += data.toString();
      });

      // Collect stderr
      tsxProcess.stderr?.on("data", (data) => {
        errorBuffer += data.toString();
      });

      // Set up timeout. The whole tree goes: SIGTERM, then SIGKILL after a
      // grace period for anything that ignored the first.
      const timeoutId = setTimeout(() => {
        if (!processExited) {
          timedOut = true;
          killProcessTree(tsxProcess);
        }
      }, timeout);
      timeoutId.unref();

      // The run was stopped: end the code the way a timeout does.
      const onStop = () => {
        if (processExited) return;
        stopped = true;
        killProcessTree(tsxProcess);
      };
      stopSignal?.addEventListener("abort", onStop, { once: true });

      // Handle process completion
      tsxProcess.on("exit", (exitCode) => {
        processExited = true;
        clearTimeout(timeoutId);
        stopSignal?.removeEventListener("abort", onStop);

        const combinedOutput = clipOutput(
          this.combineOutput(outputBuffer, errorBuffer),
        );

        resolve({
          output: stopped
            ? `${STOPPED_NOTE}\n\nOutput before the stop:\n${combinedOutput}`
            : combinedOutput,
          exitCode: exitCode,
          timedOut,
          ...(stopped ? { stopped: true } : {}),
        });
      });

      // Handle process error (e.g., tsx not found)
      tsxProcess.on("error", (error) => {
        processExited = true;
        clearTimeout(timeoutId);
        stopSignal?.removeEventListener("abort", onStop);

        resolve({
          output: `Error starting tsx: ${error.message}`,
          exitCode: 1,
          timedOut: false,
          error: error.message,
        });
      });

      // Close stdin as we're not sending input
      tsxProcess.stdin?.end();
    });
  }

  /**
   * Combine stdout and stderr into a single output string
   */
  private combineOutput(stdout: string, stderr: string): string {
    const parts: string[] = [];

    const cleanStdout = stripAnsi(stdout).trim();
    const cleanStderr = stripAnsi(stderr).trim();

    if (cleanStdout) {
      parts.push(cleanStdout);
    }

    if (cleanStderr) {
      // Prefix stderr to distinguish from stdout
      if (parts.length > 0) {
        parts.push("\n[stderr]:\n" + cleanStderr);
      } else {
        parts.push(cleanStderr);
      }
    }

    return parts.join("\n") || "(no output)";
  }

  /**
   * Check if the session is currently executing code
   */
  isBusy(): boolean {
    return this.isExecuting;
  }

  /**
   * Clean up the session's workspace directory
   */
  cleanup(): void {
    try {
      if (existsSync(this.workspaceDir)) {
        rmSync(this.workspaceDir, { recursive: true, force: true });
      }
    } catch {
      // Ignore cleanup errors
    }
  }
}

/**
 * CodeExecutionSessionManager manages multiple sessions by thread ID
 *
 * Each thread gets its own isolated workspace and execution session.
 * Code executes as a script inside the workspace, with cwd=projectRoot so
 * relative file paths work naturally.
 */
export class CodeExecutionSessionManager {
  private sessions: Map<string, CodeExecutionSession> = new Map();
  private baseWorkspaceDir: string;
  private projectRoot: string;

  /**
   * Create a new session manager
   *
   * @param projectRoot The project root directory
   * @param workspaceSubdir Subdirectory for workspaces (default: .code-workspace)
   */
  constructor(
    projectRoot: string,
    workspaceSubdir: string = ".code-workspace",
  ) {
    this.projectRoot = projectRoot;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
    this.baseWorkspaceDir = join(projectRoot, workspaceSubdir);
    this.ensureBaseWorkspaceDir();
  }

  /**
   * Ensure base workspace directory exists
   */
  private ensureBaseWorkspaceDir(): void {
    if (!existsSync(this.baseWorkspaceDir)) {
      mkdirSync(this.baseWorkspaceDir, { recursive: true });
    }
  }

  /**
   * Get or create a session for a given thread ID
   */
  getSession(threadId: string): CodeExecutionSession {
    if (!this.sessions.has(threadId)) {
      this.sessions.set(
        threadId,
        new CodeExecutionSession(
          threadId,
          this.baseWorkspaceDir,
          this.projectRoot,
        ),
      );
    }
    return this.sessions.get(threadId)!;
  }

  /**
   * Execute code in a session for a given thread
   *
   * @param threadId The thread ID to execute in
   * @param code The TypeScript code to execute
   * @param timeout Optional timeout in milliseconds
   * @param stopSignal Ends the code when it aborts (see the session)
   */
  async execute(
    threadId: string,
    code: string,
    timeout?: number,
    stopSignal?: AbortSignal,
  ): Promise<ExecutionResult> {
    const session = this.getSession(threadId);
    return session.execute(code, timeout, stopSignal);
  }

  /**
   * Clean up sessions
   *
   * @param threadId Optional thread ID to clean up specific session
   */
  async cleanup(threadId?: string): Promise<void> {
    if (threadId) {
      const session = this.sessions.get(threadId);
      if (session) {
        session.cleanup();
        this.sessions.delete(threadId);
      }
    } else {
      // Clean up all sessions
      for (const session of this.sessions.values()) {
        session.cleanup();
      }
      this.sessions.clear();
    }
  }

  /**
   * Get the base workspace directory
   */
  getBaseWorkspaceDir(): string {
    return this.baseWorkspaceDir;
  }

  /**
   * Get count of active sessions
   */
  getSessionCount(): number {
    return this.sessions.size;
  }
}
