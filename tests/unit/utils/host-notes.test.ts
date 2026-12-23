/**
 * Host notes: a note is stored once, against the message it followed, and put
 * back in that place on every later request.
 */

import { describe, it, expect } from "@jest/globals";
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import {
  insertHostNotes,
  recordHostNote,
  type HostNote,
} from "../../../src/utils/host-notes.js";

const human = (id: string) => new HumanMessage({ content: id, id });
const reply = (id: string) => new AIMessage({ content: id, id });
const calls = (id: string) =>
  new AIMessage({
    id,
    content: "",
    tool_calls: [{ id: `${id}-call`, name: "ls", args: {} }],
  });
const result = (id: string, call: string) =>
  new ToolMessage({ id, content: id, tool_call_id: `${call}-call` });
const build = (text: string) => new HumanMessage(`note:${text}`);
const texts = (messages: BaseMessage[]) => messages.map((m) => m.text || m.id);

describe("recordHostNote", () => {
  it("stores a note after the last message", () => {
    expect(recordHostNote({ messages: [human("h1")] }, "date", "mon")).toEqual([
      { after: "h1", kind: "date", text: "mon" },
    ]);
  });

  it("stores nothing while the latest note of that kind still says it", () => {
    const hostNotes: HostNote[] = [
      { after: "h1", kind: "date", text: "mon" },
      { after: "h1", kind: "situation", text: "ok" },
    ];
    const messages = [human("h1"), calls("a1"), result("t1", "a1")];
    expect(recordHostNote({ messages, hostNotes }, "date", "mon")).toBeUndefined();
  });

  it("adds a changed note further down and keeps the earlier ones", () => {
    const hostNotes: HostNote[] = [{ after: "h1", kind: "date", text: "mon" }];
    const messages = [human("h1"), reply("a1"), human("h2")];
    expect(recordHostNote({ messages, hostNotes }, "date", "tue")).toEqual([
      hostNotes[0],
      { after: "h2", kind: "date", text: "tue" },
    ]);
  });

  it("stores a value again when it comes back after another", () => {
    const hostNotes: HostNote[] = [
      { after: "h1", kind: "situation", text: "a" },
      { after: "h2", kind: "situation", text: "b" },
    ];
    const messages = [human("h1"), human("h2"), human("h3")];
    expect(recordHostNote({ messages, hostNotes }, "situation", "a")).toHaveLength(3);
  });

  it("sends a note again, and drops the old one, once its message is summarized away", () => {
    const hostNotes: HostNote[] = [{ after: "h1", kind: "date", text: "mon" }];
    const messages = [human("summary"), human("h2")];
    expect(recordHostNote({ messages, hostNotes }, "date", "mon")).toEqual([
      { after: "h2", kind: "date", text: "mon" },
    ]);
  });

  it("stores nothing against a message without an id, or an open tool call", () => {
    expect(
      recordHostNote({ messages: [new HumanMessage("x")] }, "date", "mon"),
    ).toBeUndefined();
    expect(
      recordHostNote({ messages: [human("h1"), calls("a1")] }, "date", "mon"),
    ).toBeUndefined();
    expect(recordHostNote({ messages: [] }, "date", "mon")).toBeUndefined();
  });
});

describe("insertHostNotes", () => {
  it("puts each note of its kind back after its message", () => {
    const messages = [human("h1"), calls("a1"), result("t1", "a1")];
    const notes: HostNote[] = [
      { after: "h1", kind: "date", text: "mon" },
      { after: "h1", kind: "situation", text: "ok" },
      { after: "t1", kind: "date", text: "tue" },
    ];
    expect(texts(insertHostNotes(messages, notes, "date", build))).toEqual([
      "h1",
      "note:mon",
      "a1",
      "t1",
      "note:tue",
    ]);
  });

  it("leaves out a note whose message is gone", () => {
    const messages = [human("h2")];
    const notes: HostNote[] = [{ after: "h1", kind: "date", text: "mon" }];
    expect(texts(insertHostNotes(messages, notes, "date", build))).toEqual(["h2"]);
  });

  it("returns the same array when there is nothing to insert", () => {
    const messages = [human("h1")];
    expect(insertHostNotes(messages, undefined, "date", build)).toBe(messages);
  });
});
