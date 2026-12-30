/**
 * IPC Bridge
 *
 * Provides IPC (Inter-Process Communication) between the code execution
 * subprocess and the parent process for tool calls.
 *
 * Protocol: JSON-RPC 2.0 over Unix domain socket
 * - Request: { id, method: "tool_call", params: { tool_name, input } }
 * - Response: { id, result } or { id, error: { code, message, data? } }
 */

import { createServer, type Server, type Socket } from "net";
import { mkdirSync, existsSync, unlinkSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { isCommand } from "@langchain/langgraph";
import { sanitizePathSegment } from "../utils/fs-compat.js";

/**
 * Normalize a tool result to the string contract of the generated tools API.
 *
 * Tools invoked through a graph may return rich values — a ToolMessage whose
 * content carries the human-readable result, or a Command that updates agent
 * state. The generated `callTool()` promises a plain string, and a Command
 * cannot take effect across the IPC boundary at all, so results are flattened
 * here rather than serialized wholesale.
 */
export function normalizeToolResult(result: unknown): string {
  if (typeof result === "string") {
    return result;
  }
  if (isCommand(result)) {
    return "Error: this tool updates agent state and is not supported via the tools API";
  }
  if (result && typeof result === "object" && "content" in result) {
    const content = (result as { content: unknown }).content;
    if (typeof content === "string") {
      return content;
    }
    return JSON.stringify(content) ?? String(content);
  }
  return JSON.stringify(result) ?? String(result);
}

/**
 * Whether an IPC address is a Windows named pipe (`\\.\pipe\…`).
 *
 * Named pipes live in a kernel namespace, not the filesystem, so the
 * directory-create / unlink management used for Unix domain sockets must be
 * skipped for them.
 */
function isNamedPipe(address: string): boolean {
  return (
    address.startsWith("\\\\.\\pipe\\") || address.startsWith("\\\\?\\pipe\\")
  );
}

/**
 * IPC Request structure (JSON-RPC 2.0 inspired)
 */
export interface IPCRequest {
  id: string;
  method: "tool_call";
  params: {
    tool_name: string;
    input: any;
  };
}

/**
 * IPC Response structure
 */
export interface IPCResponse {
  id: string;
  result?: any;
  error?: IPCError;
}

/**
 * IPC Error structure
 */
export interface IPCError {
  code: number;
  message: string;
  data?: any;
}

/**
 * Error codes for IPC communication
 */
export const IPCErrorCodes = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  TOOL_NOT_FOUND: -32000,
  TOOL_EXECUTION_ERROR: -32001,
} as const;

/**
 * Tool registry for IPC bridge
 */
export interface ToolRegistry {
  /** Get a tool by name */
  getTool(name: string): StructuredToolInterface | undefined;
  /** List all tool names */
  listTools(): string[];
}

/**
 * Simple in-memory tool registry
 */
export class SimpleToolRegistry implements ToolRegistry {
  private tools = new Map<string, StructuredToolInterface>();

  constructor(tools: StructuredToolInterface[]) {
    for (const tool of tools) {
      this.tools.set(tool.name, tool);
    }
  }

  getTool(name: string): StructuredToolInterface | undefined {
    return this.tools.get(name);
  }

  listTools(): string[] {
    return Array.from(this.tools.keys());
  }
}

/**
 * Options for creating an IPC bridge
 */
export interface IPCBridgeOptions {
  /** Path to the Unix domain socket */
  socketPath: string;
  /** Tool registry for handling tool calls */
  toolRegistry: ToolRegistry;
  /** Callback for logging (optional) */
  onLog?: (level: "debug" | "info" | "warn" | "error", message: string) => void;
}

/**
 * IPC Bridge Server
 *
 * Creates a Unix domain socket server that handles tool call requests
 * from code execution subprocesses.
 */
export class IPCBridge {
  private server: Server | null = null;
  private socketPath: string;
  private toolRegistry: ToolRegistry;
  private connections = new Set<Socket>();
  private isShuttingDown = false;
  private runSignal: AbortSignal | undefined;
  private onLog: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
  ) => void;

  constructor(options: IPCBridgeOptions) {
    this.socketPath = options.socketPath;
    this.toolRegistry = options.toolRegistry;
    this.onLog = options.onLog || (() => {});
  }

  /**
   * The stop signal of the run whose code is calling tools through this
   * bridge, handed to each tool call so a tool can end what it started when
   * that run is stopped. Undefined between executions.
   */
  setRunSignal(signal: AbortSignal | undefined): void {
    this.runSignal = signal;
  }

  /**
   * Start the IPC server
   */
  async start(): Promise<void> {
    if (this.server) {
      return;
    }

    // Unix domain sockets are filesystem entries: ensure the directory exists
    // and remove any stale socket file. Named pipes are not files, so skip.
    if (!isNamedPipe(this.socketPath)) {
      const socketDir = dirname(this.socketPath);
      if (!existsSync(socketDir)) {
        mkdirSync(socketDir, { recursive: true });
      }
      if (existsSync(this.socketPath)) {
        unlinkSync(this.socketPath);
      }
    }

    return new Promise((resolve, reject) => {
      this.server = createServer((socket) => {
        this.handleConnection(socket);
      });

      this.server.on("error", (err) => {
        this.onLog("error", `IPC server error: ${err.message}`);
        reject(err);
      });

      this.server.listen(this.socketPath, () => {
        this.onLog("info", `IPC bridge listening on ${this.socketPath}`);
        resolve();
      });
    });
  }

  /**
   * Handle a new client connection
   */
  private handleConnection(socket: Socket): void {
    this.connections.add(socket);
    this.onLog("debug", "IPC client connected");

    let messageBuffer = "";

    socket.on("data", (data) => {
      messageBuffer += data.toString();

      // Process complete messages (newline-delimited JSON)
      const lines = messageBuffer.split("\n");
      messageBuffer = lines.pop() || "";

      for (const line of lines) {
        if (!line.trim()) continue;

        // Handle async processing without blocking the event loop
        void (async () => {
          try {
            const request = JSON.parse(line) as IPCRequest;
            const response = await this.handleRequest(request);
            socket.write(JSON.stringify(response) + "\n");
          } catch (error) {
            const parseError: IPCResponse = {
              id: "unknown",
              error: {
                code: IPCErrorCodes.PARSE_ERROR,
                message: `Failed to parse request: ${error instanceof Error ? error.message : String(error)}`,
              },
            };
            socket.write(JSON.stringify(parseError) + "\n");
          }
        })();
      }
    });

    socket.on("close", () => {
      this.connections.delete(socket);
      this.onLog("debug", "IPC client disconnected");
    });

    socket.on("error", (err) => {
      this.onLog("warn", `IPC socket error: ${err.message}`);
      this.connections.delete(socket);
    });
  }

  /**
   * Handle an IPC request
   */
  private async handleRequest(request: IPCRequest): Promise<IPCResponse> {
    const { id, method, params } = request;

    // Validate request structure
    if (!id || typeof id !== "string") {
      return {
        id: id || "unknown",
        error: {
          code: IPCErrorCodes.INVALID_REQUEST,
          message: "Missing or invalid request id",
        },
      };
    }

    if (method !== "tool_call") {
      return {
        id,
        error: {
          code: IPCErrorCodes.METHOD_NOT_FOUND,
          message: `Unknown method: ${method}`,
        },
      };
    }

    if (!params || !params.tool_name) {
      return {
        id,
        error: {
          code: IPCErrorCodes.INVALID_PARAMS,
          message: "Missing tool_name in params",
        },
      };
    }

    const { tool_name, input } = params;

    // Find the tool
    const tool = this.toolRegistry.getTool(tool_name);
    if (!tool) {
      return {
        id,
        error: {
          code: IPCErrorCodes.TOOL_NOT_FOUND,
          message: `Tool not found: ${tool_name}. Available tools: ${this.toolRegistry.listTools().join(", ")}`,
        },
      };
    }

    // Execute the tool
    try {
      this.onLog("debug", `Executing tool: ${tool_name}`);
      const signal = this.runSignal;
      const result = await tool.invoke(input, signal ? { signal } : undefined);
      this.onLog("debug", `Tool ${tool_name} completed successfully`);

      return {
        id,
        result: normalizeToolResult(result),
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.onLog("warn", `Tool ${tool_name} failed: ${errorMessage}`);

      return {
        id,
        error: {
          code: IPCErrorCodes.TOOL_EXECUTION_ERROR,
          message: errorMessage,
          data:
            error instanceof Error
              ? {
                  name: error.name,
                  stack: error.stack,
                }
              : undefined,
        },
      };
    }
  }

  /**
   * Stop the IPC server
   */
  async stop(): Promise<void> {
    if (!this.server || this.isShuttingDown) {
      return;
    }

    this.isShuttingDown = true;
    this.onLog("info", "Stopping IPC bridge...");

    // Close all connections
    for (const socket of this.connections) {
      socket.destroy();
    }
    this.connections.clear();

    return new Promise((resolve) => {
      this.server!.close(() => {
        this.server = null;
        this.isShuttingDown = false;

        // Clean up socket file (named pipes have no filesystem entry to unlink)
        if (!isNamedPipe(this.socketPath) && existsSync(this.socketPath)) {
          try {
            unlinkSync(this.socketPath);
          } catch {
            // Ignore cleanup errors
          }
        }

        this.onLog("info", "IPC bridge stopped");
        resolve();
      });
    });
  }

  /**
   * Get the socket path
   */
  getSocketPath(): string {
    return this.socketPath;
  }

  /**
   * Check if the server is running
   */
  isRunning(): boolean {
    return this.server !== null && !this.isShuttingDown;
  }
}

/**
 * Generate a unique IPC address for a session.
 *
 * On Windows returns a named pipe (`\\.\pipe\…`); elsewhere returns a Unix
 * domain socket path under the OS temp dir. Unix domain sockets have a path
 * length limit (~104 chars on macOS), so a short hash of the base dir keeps the
 * path within limits.
 */
export function generateSocketPath(baseDir: string, threadId: string): string {
  // Sanitize thread ID for use in the address
  const sanitizedId = sanitizePathSegment(threadId);

  // Create a short hash from the base dir to keep path short
  let hash = 0;
  for (let i = 0; i < baseDir.length; i++) {
    hash = (hash << 5) - hash + baseDir.charCodeAt(i);
    hash = hash & hash; // Convert to 32-bit integer
  }
  const shortHash = Math.abs(hash).toString(36).slice(0, 6);

  if (process.platform === "win32") {
    // Named pipes are a flat kernel namespace (no directories to create).
    return `\\\\.\\pipe\\code-exec-${shortHash}-${sanitizedId}`;
  }

  // Use the OS temp dir for sockets to avoid long path issues.
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- OS temp dir joined with a derived short hash; not user input.
  const tmpDir = join(tmpdir(), `code-exec-${shortHash}`);
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- filename segment is sanitized via sanitizePathSegment above.
  return join(tmpDir, `${sanitizedId}.sock`);
}

/**
 * Create an IPC bridge for a set of tools
 */
export function createIPCBridge(
  socketPath: string,
  tools: StructuredToolInterface[],
  onLog?: (level: "debug" | "info" | "warn" | "error", message: string) => void,
): IPCBridge {
  return new IPCBridge({
    socketPath,
    toolRegistry: new SimpleToolRegistry(tools),
    onLog,
  });
}
