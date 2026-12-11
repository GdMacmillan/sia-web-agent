/**
 * Tests for parseGrantedDirs: the host's list of granted folders is read
 * leniently, and nothing it did not state is ever granted.
 */

import { describe, expect, it } from "@jest/globals";

import { parseGrantedDirs } from "../../../src/config/granted-dirs.js";

const projects = {
  path: "/var/host/projects",
  access: "write",
  name: "projects",
} as const;

describe("parseGrantedDirs", () => {
  it("reads a well-formed list", () => {
    const notes = { path: "/home/me/notes", access: "read", name: "notes" };
    expect(parseGrantedDirs(JSON.stringify([projects, notes]))).toEqual([
      projects,
      notes,
    ]);
  });

  it("gives no folders when unset, blank or not a JSON array", () => {
    expect(parseGrantedDirs(undefined)).toEqual([]);
    expect(parseGrantedDirs("   ")).toEqual([]);
    expect(parseGrantedDirs("not json")).toEqual([]);
    expect(parseGrantedDirs(JSON.stringify(projects))).toEqual([]);
    expect(parseGrantedDirs("null")).toEqual([]);
  });

  it("trims the path and the name", () => {
    const raw = JSON.stringify([
      { path: " /var/host/projects ", access: "write", name: " projects " },
    ]);
    expect(parseGrantedDirs(raw)).toEqual([projects]);
  });

  it("skips a malformed entry and keeps the rest", () => {
    const raw = JSON.stringify([
      null,
      "/var/host/other",
      [projects],
      { path: "/var/host/a", name: "a" },
      { path: "/var/host/b", access: "execute", name: "b" },
      { path: "/var/host/c", access: "WRITE", name: "c" },
      { path: 42, access: "read", name: "d" },
      { path: "/var/host/e", access: "read", name: 7 },
      projects,
    ]);
    expect(parseGrantedDirs(raw)).toEqual([projects]);
  });

  it("skips a relative path or one with a control character", () => {
    const raw = JSON.stringify([
      { path: "projects", access: "write", name: "relative" },
      { path: "", access: "write", name: "empty" },
      { path: "/var/host/a\nb", access: "write", name: "newline" },
    ]);
    expect(parseGrantedDirs(raw)).toEqual([]);
  });

  it("skips a name that is not short and printable", () => {
    const raw = JSON.stringify([
      { path: "/var/a", access: "read", name: "" },
      { path: "/var/b", access: "read", name: "line\nbreak" },
      { path: "/var/c", access: "read", name: '"quoted"' },
      { path: "/var/d", access: "read", name: "x".repeat(65) },
      { path: "/var/e", access: "read", name: ".hidden" },
      { path: "/var/f", access: "read", name: "my notes_v2.1" },
    ]);
    expect(parseGrantedDirs(raw)).toEqual([
      { path: "/var/f", access: "read", name: "my notes_v2.1" },
    ]);
  });

  it("keeps the first entry for a path named twice", () => {
    const raw = JSON.stringify([
      projects,
      { ...projects, access: "read", name: "again" },
    ]);
    expect(parseGrantedDirs(raw)).toEqual([projects]);
  });

  it("reads at most 32 entries", () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      path: `/var/host/dir${i}`,
      access: "read",
      name: `dir${i}`,
    }));
    const dirs = parseGrantedDirs(JSON.stringify(many));
    expect(dirs).toHaveLength(32);
    expect(dirs[31]?.name).toBe("dir31");
  });
});
