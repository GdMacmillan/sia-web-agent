/**
 * Folders the host grants the agent beyond its project root, read from
 * `SIA_GRANTED_DIRS`: a JSON array of `{ "path", "access", "name" }`.
 *
 * Read leniently: a value that is not a JSON array gives no folders, and an
 * entry that is not well formed is skipped on its own, never guessed at. The
 * file tools may reach every folder listed. What the agent can do there is
 * the host's to enforce; `access` says what the host granted.
 */

import { isAbsolute } from "node:path";

import type { GrantedDir } from "./schema.js";

/** More entries than this is not a list a host meant to send. */
const MAX_GRANTED_DIRS = 32;

/** A short, printable name: it is stated in the system prompt. */
const NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Parses `SIA_GRANTED_DIRS`; unset, blank or malformed gives `[]`. */
export function parseGrantedDirs(raw: string | undefined): GrantedDir[] {
  const text = raw?.trim();
  if (!text) return [];

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];

  const dirs: GrantedDir[] = [];
  const seen = new Set<string>();
  for (const entry of value.slice(0, MAX_GRANTED_DIRS)) {
    const dir = parseEntry(entry);
    if (dir && !seen.has(dir.path)) {
      seen.add(dir.path);
      dirs.push(dir);
    }
  }
  return dirs;
}

function parseEntry(entry: unknown): GrantedDir | undefined {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return undefined;
  }
  const { path, access, name } = entry as Record<string, unknown>;
  if (typeof path !== "string" || typeof name !== "string") return undefined;
  if (access !== "read" && access !== "write") return undefined;

  const dirPath = path.trim();
  if (!dirPath || !isAbsolute(dirPath) || CONTROL_CHARS.test(dirPath)) {
    return undefined;
  }
  const dirName = name.trim();
  if (!NAME_PATTERN.test(dirName)) return undefined;

  return { path: dirPath, access, name: dirName };
}
