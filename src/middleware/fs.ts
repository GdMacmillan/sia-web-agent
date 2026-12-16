/**
 * Middleware for providing filesystem tools to an agent.
 *
 * Provides ls, read_file, write_file, edit_file, glob, and grep tools with support for:
 * - Pluggable backends (StateBackend, StoreBackend, FilesystemBackend, CompositeBackend)
 * - Tool result eviction for large outputs
 */

import { createMiddleware, tool, ToolMessage } from "langchain";
import { Command, isCommand, getCurrentTaskInput } from "@langchain/langgraph";
import { z } from "zod/v3";
import { withLangGraph } from "@langchain/langgraph/zod";
import type {
  BackendProtocol,
  BackendFactory,
  FileData,
  StateAndStore,
} from "../backends/protocol.js";
import { StateBackend } from "../backends/state.js";
import {
  extractPdfText,
  isSparsePdfText,
  pdfTextLines,
  pdfTextWindow,
} from "../utils/pdf-text.js";
import {
  IMAGE_MAX_BYTES,
  SCAN_MAX_BYTES,
  SCAN_MAX_PAGES,
  imageMarker,
  imageTooLargeMarker,
  scanMarker,
  scanTooLargeMarker,
  sniffImageType,
  type FileViewArtifact,
} from "../utils/file-view.js";
import {
  sanitizeToolCallId,
  formatContentWithLineNumbers,
} from "../backends/utils.js";
import { getActiveToolPool } from "../components/registry.js";
import {
  type FilesystemPermission,
  type FilesystemOperation,
  decidePathAccess,
  validatePath,
  validatePermissionPaths,
} from "../permissions/index.js";

/**
 * Tools that should be excluded from the large result eviction logic.
 *
 * This array contains tools that should NOT have their results evicted to the filesystem
 * when they exceed token limits. Tools are excluded for different reasons:
 *
 * 1. Tools with built-in truncation (ls, glob, grep):
 *    These tools truncate their own output when it becomes too large. When these tools
 *    produce truncated output due to many matches, it typically indicates the query
 *    needs refinement rather than full result preservation. In such cases, the truncated
 *    matches are potentially more like noise and the LLM should be prompted to narrow
 *    its search criteria instead.
 *
 * 2. Tools with problematic truncation behavior (read_file):
 *    read_file is tricky to handle as the failure mode here is single long lines
 *    (e.g., imagine a jsonl file with very long payloads on each line). If we try to
 *    truncate the result of read_file, the agent may then attempt to re-read the
 *    truncated file using read_file again, which won't help.
 *
 * 3. Tools that never exceed limits (edit_file, write_file):
 *    These tools return minimal confirmation messages and are never expected to produce
 *    output large enough to exceed token limits, so checking them would be unnecessary.
 */
export const TOOLS_EXCLUDED_FROM_EVICTION = [
  "ls",
  "glob",
  "grep",
  "read_file",
  "edit_file",
  "write_file",
] as const;

/**
 * The built-in filesystem tool names, in canonical (prompt/creation) order.
 * (The fork has no `execute` tool, unlike upstream.)
 */
export const FILESYSTEM_TOOL_NAMES = [
  "ls",
  "read_file",
  "write_file",
  "edit_file",
  "glob",
  "grep",
] as const;

/**
 * Built-in filesystem tool name accepted by `createFilesystemTools`'s
 * `enabledTools` allowlist.
 */
export type FsToolName = (typeof FILESYSTEM_TOOL_NAMES)[number];

/**
 * Check whether `path` is permitted under `rules` for `operation`, returning
 * an error string to surface to the model (or `undefined` when allowed).
 *
 * Never throws: an invalid path (non-absolute, or containing `..`/`~`) or a
 * denied path is a recoverable tool error, not a fatal one. Such paths are
 * rejected, never normalized, so they cannot bypass a deny rule or reach the
 * backend. Returns `undefined` immediately when there are no rules, so the
 * default (no permissions) is allow-all with zero behavior change.
 *
 * Ported near-verbatim from upstream deepagents
 * (libs/deepagents/src/middleware/fs.ts). Permission globs match the
 * pre-backend path namespace — i.e. the virtual absolute path the model
 * passes, before the backend resolves it (virtual paths under virtualMode).
 * This layer sits ABOVE `validatePathInProject` (the hard project-root
 * boundary in the backend), not in place of it.
 *
 * @internal
 */
function checkPermission(
  rules: readonly FilesystemPermission[],
  operation: FilesystemOperation,
  path: string,
): string | undefined {
  if (rules.length === 0) {
    return undefined;
  }

  let canonical: string;
  try {
    canonical = validatePath(path);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `Error: ${message}`;
  }

  if (decidePathAccess(rules, operation, canonical) === "deny") {
    return `Error: permission denied for ${operation} on ${canonical}`;
  }

  return undefined;
}

/**
 * Filter a list of filesystem entries to those the rules permit.
 *
 * `getPath` extracts the absolute path from each entry. Entries with
 * unparsable paths are kept (not silently dropped). Returns the original
 * array unchanged when `rules` is empty.
 *
 * Ported near-verbatim from upstream deepagents.
 *
 * @internal
 */
function filterByPermissions<T>(
  entries: T[],
  rules: readonly FilesystemPermission[],
  operation: FilesystemOperation,
  getPath: (entry: T) => string,
): T[] {
  if (rules.length === 0) {
    return entries;
  }

  return entries.filter((entry) => {
    try {
      const canonical = validatePath(getPath(entry));
      return decidePathAccess(rules, operation, canonical) !== "deny";
    } catch {
      return true;
    }
  });
}

/**
 * Approximate number of characters per token for truncation calculations.
 * Using 4 chars per token as a conservative approximation (actual ratio varies by content)
 * This errs on the high side to avoid premature eviction of content that might fit.
 */
export const NUM_CHARS_PER_TOKEN = 4;

/**
 * Create a preview of content showing head and tail with truncation marker.
 *
 * @param contentStr - The full content string to preview.
 * @param headLines - Number of lines to show from the start (default: 5).
 * @param tailLines - Number of lines to show from the end (default: 5).
 * @returns Formatted preview string with line numbers.
 */
export function createContentPreview(
  contentStr: string,
  headLines: number = 5,
  tailLines: number = 5,
): string {
  const lines = contentStr.split("\n");

  if (lines.length <= headLines + tailLines) {
    // If file is small enough, show all lines
    const previewLines = lines.map((line) => line.substring(0, 1000));
    return formatContentWithLineNumbers(previewLines, 1);
  }

  // Show head and tail with truncation marker
  const head = lines.slice(0, headLines).map((line) => line.substring(0, 1000));
  const tail = lines.slice(-tailLines).map((line) => line.substring(0, 1000));

  const headSample = formatContentWithLineNumbers(head, 1);
  const truncationNotice = `\n... [${lines.length - headLines - tailLines} lines truncated] ...\n`;
  const tailSample = formatContentWithLineNumbers(
    tail,
    lines.length - tailLines + 1,
  );

  return headSample + truncationNotice + tailSample;
}

/**
 * Message template for evicted tool results.
 */
const TOO_LARGE_TOOL_MSG = `Tool result too large, the result of this tool call {tool_call_id} was saved in the filesystem at
this path: {file_path} You can read the result from the filesystem by using the read_file tool, but
make sure to only read part of the result at a time. You can do this by specifying an offset and
limit in the read_file tool call. For example, to read the first 100 lines, you can use the
read_file tool with offset=0 and limit=100.

Here is a preview showing the head and tail of the result (lines of the form ... [N lines truncated]
... indicate omitted lines in the middle of the content):

{content_sample}`;

/**
 * Zod v4 schema for FileData (re-export from backends)
 */
const FileDataSchema = z.object({
  content: z.array(z.string()),
  created_at: z.string(),
  modified_at: z.string(),
});

export type { FileData };

/**
 * Merge file updates with support for deletions.
 */
function fileDataReducer(
  left: Record<string, FileData> | undefined,
  right: Record<string, FileData | null>,
): Record<string, FileData> {
  if (left === undefined) {
    const result: Record<string, FileData> = {};
    for (const [key, value] of Object.entries(right)) {
      if (value !== null) {
        result[key] = value;
      }
    }
    return result;
  }

  const result = { ...left };
  for (const [key, value] of Object.entries(right)) {
    if (value === null) {
      delete result[key];
    } else {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Shared filesystem state schema.
 * Defined at module level to ensure the same object identity is used across all agents,
 * preventing "Channel already exists with different type" errors when multiple agents
 * use createFilesystemMiddleware.
 */
const FilesystemStateSchema = z.object({
  files: withLangGraph(
    z.record(z.string(), FileDataSchema).default({}) as any,
    {
      reducer: {
        fn: fileDataReducer,
        schema: z.record(z.string(), FileDataSchema.nullable()),
      },
    },
  ) as any,
});

/**
 * Resolve backend from factory or instance.
 *
 * @param backend - Backend instance or factory function
 * @param stateAndStore - State and store container for backend initialization
 */
function getBackend(
  backend: BackendProtocol | BackendFactory,
  stateAndStore: StateAndStore,
): BackendProtocol {
  if (typeof backend === "function") {
    return backend(stateAndStore);
  }
  return backend;
}

/**
 * Resolve graph state and store from the tool-call config.
 *
 * Filesystem tools run both inside a graph run (where the current task input
 * is available) and outside one — e.g. invoked through the code-execution
 * bridge — where reading task input throws. State feeds backend factories
 * only; a disk-backed backend never reads it, so outside a graph we pass
 * `undefined` and let a state-dependent factory fail in its own terms.
 */
function tryGetStateAndStore(config: unknown): StateAndStore {
  let state: unknown;
  try {
    state = getCurrentTaskInput(config as any);
  } catch {
    state = undefined;
  }
  return { state, store: (config as any)?.store };
}

// System prompts
const FILESYSTEM_SYSTEM_PROMPT = `Your filesystem tools act on the real files on disk, not a copy: a write or edit persists at once.
Use absolute paths like /absolute/path/to/project/src/file.ts, or paths relative to the project root
like src/file.ts. Which of reading, writing and editing you may do is decided by the tools you have.`;

// Tool descriptions
export const LS_TOOL_DESCRIPTION = "List files and directories in a directory";
export const READ_FILE_TOOL_DESCRIPTION =
  "Read the contents of a file. A PDF is returned as its text, page by page; page through a long one with offset and limit. An image (PNG, JPEG, WebP, GIF) or a scanned PDF is shown to you right after the result";
export const WRITE_FILE_TOOL_DESCRIPTION =
  "Write content to a new file. Returns an error if the file already exists";
export const EDIT_FILE_TOOL_DESCRIPTION =
  "Edit a file by replacing a specific string with a new string";
export const GLOB_TOOL_DESCRIPTION =
  "Find files matching a glob pattern (e.g., '**/*.py' for all Python files)";
export const GREP_TOOL_DESCRIPTION =
  "Search for a regex pattern in files. Returns matching files and line numbers";

/**
 * Create ls tool using backend.
 */
function createLsTool(
  backend: BackendProtocol | BackendFactory,
  options: {
    customDescription: string | undefined;
    permissions?: readonly FilesystemPermission[];
  },
) {
  const { customDescription, permissions = [] } = options;
  return tool(
    async (input, config) => {
      try {
        const stateAndStore = tryGetStateAndStore(config);
        const resolvedBackend = getBackend(backend, stateAndStore);
        const path = input.path || "";
        const result = await resolvedBackend.ls(path);
        if (result.error) {
          return `Error: ${result.error}`;
        }
        const infos = filterByPermissions(
          result.files ?? [],
          permissions,
          "read",
          (info) => info.path,
        );

        if (infos.length === 0) {
          return `No files found in ${path}`;
        }

        // Format output
        const lines: string[] = [];
        for (const info of infos) {
          if (info.is_dir) {
            lines.push(`${info.path} (directory)`);
          } else {
            const size = info.size ? ` (${info.size} bytes)` : "";
            lines.push(`${info.path}${size}`);
          }
        }
        return lines.join("\n");
      } catch (error) {
        // Return errors as messages so the agent can recover
        const message = error instanceof Error ? error.message : String(error);
        return `Error: ${message}`;
      }
    },
    {
      name: "ls",
      description: customDescription || LS_TOOL_DESCRIPTION,
      schema: z.object({
        path: z
          .string()
          .optional()
          .describe("Directory path to list (defaults to the backend root)"),
      }),
    },
  );
}

/**
 * What `read_file` produces: the text the model reads, and, for a file that
 * has to be looked at instead, a small artifact naming it. The artifact is
 * set here and nowhere else, so nothing inside a file can produce one.
 */
interface ReadFileOutcome {
  text: string;
  artifact?: FileViewArtifact;
}

/**
 * Render a PDF for `read_file`. Its text layer is extracted on this machine
 * and paged by line like any text file, each page under its own separator.
 * A PDF with no text layer is a scan: it is named in an artifact so its
 * pages can be shown to the model instead.
 */
async function readPdf(
  filePath: string,
  bytes: Uint8Array,
  offset: number,
  limit: number,
): Promise<ReadFileOutcome> {
  const result = await extractPdfText(bytes);
  if (!result.ok) {
    return { text: `Error: Cannot read '${filePath}': ${result.error}` };
  }
  const { text } = result;
  if (isSparsePdfText(text)) {
    const pages = text.totalPages;
    if (pages > SCAN_MAX_PAGES || bytes.byteLength > SCAN_MAX_BYTES) {
      return { text: scanTooLargeMarker(filePath, pages) };
    }
    return {
      text: scanMarker(filePath, pages),
      artifact: {
        kind: "pdf-scan",
        path: filePath,
        mimeType: "application/pdf",
        size: bytes.byteLength,
        pages,
      },
    };
  }

  const lines = pdfTextLines(text);
  if (offset >= lines.length) {
    return {
      text: `Error: Line offset ${offset} exceeds file length (${lines.length} lines)`,
    };
  }
  const window = pdfTextWindow(lines, offset, limit);
  const body = formatContentWithLineNumbers(window.lines, window.start + 1);

  if (window.end < window.total) {
    return {
      text: `${body}\n\n[PDF text, lines ${window.start + 1}-${window.end} of ${window.total}. Continue with offset=${window.end}.]`,
    };
  }
  if (text.partial === "page-limit") {
    return {
      text: `${body}\n\n[Only the first ${text.pages.length} of ${text.totalPages} pages were extracted.]`,
    };
  }
  if (text.partial === "deadline") {
    return {
      text: `${body}\n\n[Extraction ran out of time after ${text.pages.length} of ${text.totalPages} pages.]`,
    };
  }
  return { text: body };
}

/**
 * Render an image for `read_file`. The type comes from the bytes, not the
 * file name. A viewable image within the size limit is named in an artifact
 * so it can be shown to the model; anything else gets a placeholder.
 */
function readImage(
  filePath: string,
  bytes: Uint8Array,
  namedType: string,
): ReadFileOutcome {
  const mimeType = sniffImageType(bytes);
  if (!mimeType) {
    return {
      text: `[binary file '${filePath}': ${namedType}, ${bytes.byteLength} bytes — not shown as text]`,
    };
  }
  if (bytes.byteLength > IMAGE_MAX_BYTES) {
    return { text: imageTooLargeMarker(filePath, mimeType, bytes.byteLength) };
  }
  return {
    text: imageMarker(filePath, mimeType, bytes.byteLength),
    artifact: {
      kind: "image",
      path: filePath,
      mimeType,
      size: bytes.byteLength,
    },
  };
}

/**
 * One more sentence for a video or audio file, saying what the agent can do
 * with it; empty for anything else. `watch_video` comes from a component,
 * present only when the model provider can watch video, so the sentence
 * follows the tool pool recorded at assembly.
 */
function mediaNote(mimeType: string): string {
  if (mimeType.startsWith("video/")) {
    const canWatch = getActiveToolPool().some(
      (entry) => entry.name === "watch_video",
    );
    return canWatch
      ? " Use watch_video with this path as source to ask about it."
      : " This agent can't watch video with its current model provider.";
  }
  if (mimeType.startsWith("audio/")) {
    return " This agent can't listen to audio.";
  }
  return "";
}

/**
 * Create read_file tool using backend.
 */
function createReadFileTool(
  backend: BackendProtocol | BackendFactory,
  options: {
    customDescription: string | undefined;
    permissions?: readonly FilesystemPermission[];
  },
) {
  const { customDescription, permissions = [] } = options;

  const readFile = async (
    input: { file_path: string; offset?: number; limit?: number },
    config: unknown,
  ): Promise<ReadFileOutcome> => {
    try {
      const { file_path, offset = 0, limit = 2000 } = input;
      // Deny before touching state/backend so a rejected path never reaches
      // the filesystem (matches upstream ordering).
      const permissionError = checkPermission(permissions, "read", file_path);
      if (permissionError) {
        return { text: permissionError };
      }
      const stateAndStore = tryGetStateAndStore(config);
      const resolvedBackend = getBackend(backend, stateAndStore);
      const result = await resolvedBackend.read(file_path, offset, limit);
      if (result.error) {
        return { text: `Error: ${result.error}` };
      }
      if (typeof result.content === "string") {
        return { text: result.content };
      }
      const mimeType = result.mimeType ?? "application/octet-stream";
      if (result.content === undefined) {
        // The backend declined to load it: report it, do not pretend to
        // have read it.
        return {
          text: `[binary file '${file_path}': ${mimeType}, ${result.size ?? 0} bytes — too large to read]${mediaNote(mimeType)}`,
        };
      }
      if (mimeType === "application/pdf") {
        return await readPdf(file_path, result.content, offset, limit);
      }
      if (mimeType.startsWith("image/")) {
        return readImage(file_path, result.content, mimeType);
      }
      // Any other binary: a safe, informative note, so the model knows the
      // file is binary rather than mis-reading bytes as text.
      return {
        text: `[binary file '${file_path}': ${mimeType}, ${result.content.byteLength} bytes — not shown as text]${mediaNote(mimeType)}`,
      };
    } catch (error) {
      // Return errors as messages so the agent can recover
      const message = error instanceof Error ? error.message : String(error);
      return { text: `Error: ${message}` };
    }
  };

  return tool(
    // The result is always text. A file that has to be looked at also
    // carries an artifact, which stays on the tool message and never reaches
    // a caller that invokes the tool directly: that caller gets the string.
    async (input, config): Promise<[string, FileViewArtifact | undefined]> => {
      const outcome = await readFile(input, config);
      return [outcome.text, outcome.artifact];
    },
    {
      name: "read_file",
      description: customDescription || READ_FILE_TOOL_DESCRIPTION,
      responseFormat: "content_and_artifact",
      schema: z.object({
        file_path: z.string().describe("Absolute path to the file to read"),
        offset: z
          .number({ coerce: true })
          .optional()
          .describe(
            "Line offset to start reading from (0-indexed, defaults to 0)",
          ),
        limit: z
          .number({ coerce: true })
          .optional()
          .describe("Maximum number of lines to read (defaults to 2000)"),
      }),
    },
  );
}

/**
 * Create write_file tool using backend.
 */
function createWriteFileTool(
  backend: BackendProtocol | BackendFactory,
  options: {
    customDescription: string | undefined;
    permissions?: readonly FilesystemPermission[];
  },
) {
  const { customDescription, permissions = [] } = options;
  return tool(
    async (input, config) => {
      try {
        const { file_path, content } = input;
        // Deny before touching state/backend (matches upstream ordering).
        const permissionError = checkPermission(
          permissions,
          "write",
          file_path,
        );
        if (permissionError) {
          return permissionError;
        }
        const stateAndStore = tryGetStateAndStore(config);
        const resolvedBackend = getBackend(backend, stateAndStore);
        const result = await resolvedBackend.write(file_path, content);

        if (result.error) {
          return result.error;
        }

        // If filesUpdate is present, return Command to update state
        const message = new ToolMessage({
          content: `Successfully wrote to '${file_path}'`,
          tool_call_id: config.toolCall?.id as string,
          name: "write_file",
          metadata: result.metadata,
        });

        if (result.filesUpdate) {
          return new Command({
            update: { files: result.filesUpdate, messages: [message] },
          });
        }

        return message;
      } catch (error) {
        // Return errors as messages so the agent can recover
        const message = error instanceof Error ? error.message : String(error);
        return `Error: ${message}`;
      }
    },
    {
      name: "write_file",
      description: customDescription || WRITE_FILE_TOOL_DESCRIPTION,
      schema: z.object({
        file_path: z.string().describe("Absolute path to the file to write"),
        content: z.string().describe("Content to write to the file"),
      }),
    },
  );
}

/**
 * Create edit_file tool using backend.
 */
function createEditFileTool(
  backend: BackendProtocol | BackendFactory,
  options: {
    customDescription: string | undefined;
    permissions?: readonly FilesystemPermission[];
  },
) {
  const { customDescription, permissions = [] } = options;
  return tool(
    async (input, config) => {
      try {
        const {
          file_path,
          old_string,
          new_string,
          replace_all = false,
        } = input;
        // Deny before touching state/backend (matches upstream ordering).
        const permissionError = checkPermission(
          permissions,
          "write",
          file_path,
        );
        if (permissionError) {
          return permissionError;
        }
        const stateAndStore = tryGetStateAndStore(config);
        const resolvedBackend = getBackend(backend, stateAndStore);
        const result = await resolvedBackend.edit(
          file_path,
          old_string,
          new_string,
          replace_all,
        );

        if (result.error) {
          return result.error;
        }

        const message = new ToolMessage({
          content: `Successfully replaced ${result.occurrences} occurrence(s) in '${file_path}'`,
          tool_call_id: config.toolCall?.id as string,
          name: "edit_file",
          metadata: result.metadata,
        });

        // If filesUpdate is present, return Command to update state
        if (result.filesUpdate) {
          return new Command({
            update: { files: result.filesUpdate, messages: [message] },
          });
        }

        return message;
      } catch (error) {
        // Return errors as messages so the agent can recover
        const message = error instanceof Error ? error.message : String(error);
        return `Error: ${message}`;
      }
    },
    {
      name: "edit_file",
      description: customDescription || EDIT_FILE_TOOL_DESCRIPTION,
      schema: z.object({
        file_path: z.string().describe("Absolute path to the file to edit"),
        old_string: z
          .string()
          .describe("String to be replaced (must match exactly)"),
        new_string: z.string().describe("String to replace with"),
        replace_all: z
          .boolean()
          .optional()
          .describe(
            "Whether to replace all occurrences (defaults to false: single replacement)",
          ),
      }),
    },
  );
}

/**
 * Create glob tool using backend.
 */
function createGlobTool(
  backend: BackendProtocol | BackendFactory,
  options: {
    customDescription: string | undefined;
    permissions?: readonly FilesystemPermission[];
  },
) {
  const { customDescription, permissions = [] } = options;

  return tool(
    async (input, config) => {
      try {
        const stateAndStore = tryGetStateAndStore(config);
        const resolvedBackend = getBackend(backend, stateAndStore);
        const { pattern, path } = input;
        const result = await resolvedBackend.glob(pattern, path);
        if (result.error) {
          return `Error: ${result.error}`;
        }
        const infos = filterByPermissions(
          result.files ?? [],
          permissions,
          "read",
          (info) => info.path,
        );

        if (infos.length === 0) {
          return `No files found matching pattern '${pattern}'`;
        }

        return infos.map((info) => info.path).join("\n");
      } catch (error) {
        // Return errors as messages so the agent can recover
        const message = error instanceof Error ? error.message : String(error);
        return `Error: ${message}`;
      }
    },
    {
      name: "glob",
      description: customDescription || GLOB_TOOL_DESCRIPTION,
      schema: z.object({
        pattern: z.string().describe("Glob pattern (e.g., '*.py', '**/*.ts')"),
        path: z
          .string()
          .describe("Base path to search from (use project root if unsure)"),
      }),
    },
  );
}

/**
 * Create standalone filesystem tools for use outside middleware.
 *
 * Useful for passing to code execution middleware which needs
 * direct access to tool instances.
 *
 * @param backend - Backend instance or factory function
 * @param options - Optional configuration including custom tool descriptions
 * @returns Array of filesystem tools (ls, read_file, write_file, edit_file, glob, grep)
 */
export function createFilesystemTools(
  backend: BackendProtocol | BackendFactory,
  options?: {
    customToolDescriptions?: Record<string, string> | null;
    /**
     * First-match-wins permission rules applied inside each tool handler.
     * Empty/omitted ⇒ allow-all (no behavior change). Rules sit above the
     * backend's hard `validatePathInProject` boundary, not in place of it.
     */
    permissions?: readonly FilesystemPermission[];
    /**
     * Allowlist of built-in filesystem tools to expose. Omitted ⇒ all six.
     * `read_file` is always included regardless (the agent must be able to
     * read before it edits). Named separately from `createFilesystemMiddleware`'s
     * `tools` option, which injects pre-created tool instances.
     */
    enabledTools?: readonly FsToolName[];
  },
) {
  const customToolDescriptions = options?.customToolDescriptions ?? null;
  const permissions = options?.permissions ?? [];

  const byName: Record<FsToolName, ReturnType<typeof tool>> = {
    ls: createLsTool(backend, {
      customDescription: customToolDescriptions?.ls,
      permissions,
    }),
    read_file: createReadFileTool(backend, {
      customDescription: customToolDescriptions?.read_file,
      permissions,
    }),
    write_file: createWriteFileTool(backend, {
      customDescription: customToolDescriptions?.write_file,
      permissions,
    }),
    edit_file: createEditFileTool(backend, {
      customDescription: customToolDescriptions?.edit_file,
      permissions,
    }),
    glob: createGlobTool(backend, {
      customDescription: customToolDescriptions?.glob,
      permissions,
    }),
    grep: createGrepTool(backend, {
      customDescription: customToolDescriptions?.grep,
      permissions,
    }),
  };

  // No allowlist ⇒ all six, in canonical order. With an allowlist, keep
  // canonical order but force-include read_file (mandatory capability).
  const enabled = options?.enabledTools
    ? new Set<FsToolName>([...options.enabledTools, "read_file"])
    : new Set<FsToolName>(FILESYSTEM_TOOL_NAMES);

  return FILESYSTEM_TOOL_NAMES.filter((name) => enabled.has(name)).map(
    (name) => byName[name],
  );
}

/**
 * Create grep tool using backend.
 */
function createGrepTool(
  backend: BackendProtocol | BackendFactory,
  options: {
    customDescription: string | undefined;
    permissions?: readonly FilesystemPermission[];
  },
) {
  const { customDescription, permissions = [] } = options;

  return tool(
    async (input, config) => {
      try {
        const stateAndStore = tryGetStateAndStore(config);
        const resolvedBackend = getBackend(backend, stateAndStore);
        const { pattern, path, glob } = input;
        // Treat a missing filter or "*" as no filter
        const globFilter = !glob || glob === "*" ? null : glob;
        const grepResult = await resolvedBackend.grep(
          pattern,
          path,
          globFilter,
        );

        if (grepResult.error) {
          return grepResult.error;
        }

        const result = filterByPermissions(
          grepResult.matches ?? [],
          permissions,
          "read",
          (match) => match.path,
        );

        if (result.length === 0) {
          return `No matches found for pattern '${pattern}'`;
        }

        // Format output: group by file
        const lines: string[] = [];
        let currentFile: string | null = null;
        for (const match of result) {
          if (match.path !== currentFile) {
            currentFile = match.path;
            lines.push(`\n${currentFile}:`);
          }
          lines.push(`  ${match.line}: ${match.text}`);
        }

        return lines.join("\n");
      } catch (error) {
        // Return errors as messages so the agent can recover
        const message = error instanceof Error ? error.message : String(error);
        return `Error: ${message}`;
      }
    },
    {
      name: "grep",
      description: customDescription || GREP_TOOL_DESCRIPTION,
      schema: z.object({
        pattern: z.string().describe("Regex pattern to search for"),
        path: z
          .string()
          .describe("Base path to search from (use project root if unsure)"),
        glob: z
          .string()
          .optional()
          .describe(
            "Glob pattern to filter files (e.g., '*.py'); omit or use '*' for all files",
          ),
      }),
    },
  );
}

/**
 * Options for creating filesystem middleware.
 */
export interface FilesystemMiddlewareOptions {
  /** Backend instance or factory (default: StateBackend) */
  backend?: BackendProtocol | BackendFactory;
  /** Optional custom system prompt override */
  systemPrompt?: string | null;
  /** Optional custom tool descriptions override */
  customToolDescriptions?: Record<string, string> | null;
  /** Optional token limit before evicting a tool result to the filesystem (default: 20000 tokens, ~80KB) */
  toolTokenLimitBeforeEvict?: number | null;
  /** Pre-created tools (if provided, skips internal tool creation) */
  tools?: ReturnType<typeof createFilesystemTools>;
  /**
   * First-match-wins filesystem permission rules. Empty/omitted ⇒ allow-all.
   * Validated at setup (paths must be absolute, no `..`/`~`). Enforced inside
   * the tool handlers, above the backend's `validatePathInProject` boundary.
   * Ignored when `tools` (pre-created instances) is supplied — bind permissions
   * when you create those tools instead.
   */
  permissions?: readonly FilesystemPermission[];
  /**
   * Allowlist of built-in filesystem tools to expose (`read_file` always
   * included). Omitted ⇒ all six. Ignored when `tools` is supplied.
   */
  enabledTools?: readonly FsToolName[];
}

/**
 * Create filesystem middleware with all tools and features.
 */
export function createFilesystemMiddleware(
  options: FilesystemMiddlewareOptions = {},
) {
  const {
    backend = (stateAndStore: StateAndStore) => new StateBackend(stateAndStore),
    systemPrompt: customSystemPrompt = null,
    customToolDescriptions = null,
    toolTokenLimitBeforeEvict = 20000,
    tools: preCreatedTools,
    permissions = [],
    enabledTools,
  } = options;

  // Fail fast on malformed rules (relative paths, `..`, `~`) before any tool runs.
  validatePermissionPaths([...permissions]);

  const systemPrompt = customSystemPrompt || FILESYSTEM_SYSTEM_PROMPT;

  // Use pre-created tools or create new ones
  const tools =
    preCreatedTools ??
    createFilesystemTools(backend, {
      customToolDescriptions,
      permissions,
      enabledTools,
    });

  return createMiddleware({
    name: "FilesystemMiddleware",
    stateSchema: FilesystemStateSchema as any,
    tools,
    wrapModelCall: systemPrompt
      ? async (request, handler: any) => {
          const currentSystemPrompt = request.systemPrompt || "";
          const newSystemPrompt = currentSystemPrompt
            ? `${currentSystemPrompt}\n\n${systemPrompt}`
            : systemPrompt;
          return handler({ ...request, systemPrompt: newSystemPrompt });
        }
      : undefined,
    wrapToolCall: toolTokenLimitBeforeEvict
      ? ((async (request: any, handler: any) => {
          // Check if this tool is excluded from eviction before calling handler
          const toolName = request.toolCall?.name;
          if (
            toolName &&
            TOOLS_EXCLUDED_FROM_EVICTION.includes(
              toolName as (typeof TOOLS_EXCLUDED_FROM_EVICTION)[number],
            )
          ) {
            return handler(request);
          }

          const result = await handler(request);

          async function processToolMessage(msg: ToolMessage) {
            if (
              typeof msg.content === "string" &&
              msg.content.length >
                toolTokenLimitBeforeEvict! * NUM_CHARS_PER_TOKEN
            ) {
              // Build StateAndStore from request
              const stateAndStore: StateAndStore = {
                state: request.state || {},
                store: request.config?.store,
              };
              const resolvedBackend = getBackend(backend, stateAndStore);
              const sanitizedId = sanitizeToolCallId(
                request.toolCall?.id || msg.tool_call_id,
              );
              const evictPath = `/large_tool_results/${sanitizedId}`;

              const writeResult = await resolvedBackend.write(
                evictPath,
                msg.content,
              );

              if (writeResult.error) {
                return { message: msg, filesUpdate: null };
              }

              // Create preview showing head and tail of the result
              const contentSample = createContentPreview(msg.content);
              const replacementText = TOO_LARGE_TOOL_MSG.replace(
                "{tool_call_id}",
                msg.tool_call_id,
              )
                .replace("{file_path}", evictPath)
                .replace("{content_sample}", contentSample);

              const truncatedMessage = new ToolMessage({
                content: replacementText,
                tool_call_id: msg.tool_call_id,
                name: msg.name,
              });

              return {
                message: truncatedMessage,
                filesUpdate: writeResult.filesUpdate,
              };
            }
            return { message: msg, filesUpdate: null };
          }

          if (result instanceof ToolMessage) {
            const processed = await processToolMessage(result);

            if (processed.filesUpdate) {
              return new Command({
                update: {
                  files: processed.filesUpdate,
                  messages: [processed.message],
                },
              });
            }

            return processed.message;
          }

          if (isCommand(result)) {
            const update = result.update as any;
            if (!update?.messages) {
              return result;
            }

            let hasLargeResults = false;
            const accumulatedFiles: Record<string, FileData> = {
              ...(update.files || {}),
            };
            const processedMessages: ToolMessage[] = [];

            for (const msg of update.messages) {
              if (msg instanceof ToolMessage) {
                const processed = await processToolMessage(msg);
                processedMessages.push(processed.message);

                if (processed.filesUpdate) {
                  hasLargeResults = true;
                  Object.assign(accumulatedFiles, processed.filesUpdate);
                }
              } else {
                processedMessages.push(msg);
              }
            }

            if (hasLargeResults) {
              return new Command({
                update: {
                  ...update,
                  messages: processedMessages,
                  files: accumulatedFiles,
                },
              });
            }
          }

          return result;
        }) as any)
      : undefined,
  });
}
