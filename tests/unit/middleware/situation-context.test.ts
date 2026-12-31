/**
 * Situation Context Middleware Tests
 *
 * The middleware adds one tagged message with what the host reports about the
 * agent's own process (source drift and the upstreams it offers), read in the
 * background, reused while fresh, and never allowed to hold up or fail a
 * model call. The report stays where it was first sent.
 */

import { describe, it, expect } from "@jest/globals";
import { HumanMessage, type BaseMessage } from "@langchain/core/messages";
import {
  BUDGET_ROOM_AGAIN_NOTE,
  createSituationCache,
  formatBudgetNote,
  createSituationContextMiddleware,
  formatAgentSourceLine,
  formatSituation,
  formatUpstreamsLine,
  situationContextMessage,
  type SituationFacts,
} from "../../../src/middleware/situation-context.js";
import type { HostAgentSourceView } from "../../../src/components/lineage-host.js";
import { HOST_CONTEXT_TRUST } from "../../../src/utils/host-context.js";
import { sendThrough } from "../helpers/host-notes.js";

async function capture(
  middleware: ReturnType<typeof createSituationContextMiddleware>,
  messages: BaseMessage[] = [new HumanMessage({ content: "hello", id: "h1" })],
): Promise<BaseMessage[]> {
  return (await sendThrough(middleware, { messages })).messages;
}

function source(over: Partial<HostAgentSourceView> = {}): HostAgentSourceView {
  return { baseline: "ok", modified: [], added: [], removed: [], truncated: 0, ...over };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("formatAgentSourceLine", () => {
  it("says the tree is unchanged, naming the staged version and not when it was checked", () => {
    expect(
      formatAgentSourceLine(source({ version: "0.13.0", checkedAt: "2026-10-14T10:02:11Z" })),
    ).toBe(
      "Agent source: unchanged from version 0.13.0 as the host staged it.",
    );
  });

  it("counts and lists drifted files by kind", () => {
    expect(
      formatAgentSourceLine(
        source({
          version: "0.13.0",
          modified: ["src/a.ts", "src/b.ts"],
          added: ["notes/x.md"],
          checkedAt: "2026-10-14T10:02:11Z",
        }),
      ),
    ).toBe(
      "Agent source: 3 files differ from version 0.13.0 as the host staged it " +
        "(modified: src/a.ts, src/b.ts; added: notes/x.md).",
    );
  });

  it("caps each kind at ten paths and counts what the host left off", () => {
    const modified = Array.from({ length: 13 }, (_, i) => `f${i}.ts`);
    const line = formatAgentSourceLine(source({ modified, removed: ["gone.md"], truncated: 4 }))!;
    expect(line.startsWith("Agent source: 18 files differ from the version the host staged (")).toBe(true);
    expect(line).toContain("f9.ts (+3 more)");
    expect(line).not.toContain("f10.ts");
    expect(line).toContain("removed: gone.md; 4 more not listed");
  });

  it("uses the singular for one file", () => {
    expect(formatAgentSourceLine(source({ removed: ["x"] }))).toBe(
      "Agent source: 1 file differs from the version the host staged (removed: x).",
    );
  });

  it("says nothing when the host could not compare against its baseline", () => {
    expect(formatAgentSourceLine(source({ baseline: "missing", modified: ["x"] }))).toBeUndefined();
    expect(formatAgentSourceLine(undefined)).toBeUndefined();
  });
});

describe("formatUpstreamsLine", () => {
  it("names each upstream with its address, says none for an empty list, and is silent when unknown", () => {
    expect(
      formatUpstreamsLine([
        { name: "github", host: "api.github.com" },
        { name: "weather", host: "api.example.com" },
      ]),
    ).toBe("Upstreams the host calls for you: github (api.github.com), weather (api.example.com).");
    expect(
      formatUpstreamsLine([
        { name: "local", host: "" },
        { name: "", host: "x.example.com" },
      ]),
    ).toBe("Upstreams the host calls for you: local.");
    expect(formatUpstreamsLine([])).toBe("Upstreams the host calls for you: none.");
    expect(formatUpstreamsLine(undefined)).toBeUndefined();
  });
});

describe("formatSituation / situationContextMessage", () => {
  it("is undefined when neither fact is known", () => {
    expect(formatSituation({})).toBeUndefined();
  });

  it("joins the known lines and wraps them as situation context", () => {
    const body = formatSituation({ agentSource: source({ version: "1.0.0" }), upstreams: [] })!;
    expect(situationContextMessage(body).text).toBe(
      `<host-context source="host" kind="situation">\n${HOST_CONTEXT_TRUST.host}\n` +
        "Agent source: unchanged from version 1.0.0 as the host staged it.\n" +
        "Upstreams the host calls for you: none.\n" +
        "</host-context>",
    );
  });
});

describe("createSituationCache", () => {
  it("reuses a fresh read, then waits for the next one", async () => {
    let t = 0;
    let reads = 0;
    let upstreams = [{ name: "a", host: "a" }];
    const cache = createSituationCache({
      now: () => t,
      read: async () => {
        reads++;
        return { upstreams };
      },
    });
    expect((await cache.get()).upstreams).toEqual([{ name: "a", host: "a" }]);
    upstreams = [{ name: "b", host: "b" }];
    t = 59_999;
    expect((await cache.get()).upstreams).toEqual([{ name: "a", host: "a" }]);
    expect(reads).toBe(1);

    t = 60_000;
    expect((await cache.get()).upstreams).toEqual([{ name: "b", host: "b" }]);
    expect(reads).toBe(2);
  });

  it("keeps each fact through failed reads for the keep window, then drops it", async () => {
    let t = 0;
    let fail = false;
    const cache = createSituationCache({
      now: () => t,
      read: async () => {
        if (fail) throw new Error("down");
        return { agentSource: source(), upstreams: [] };
      },
    });
    await cache.get();
    fail = true;
    t = 5 * 60_000;
    await cache.get();
    await flush();
    expect(await cache.get()).toEqual({ agentSource: source(), upstreams: [] });

    t = 11 * 60_000;
    await cache.get();
    await flush();
    expect(await cache.get()).toEqual({});
  });

  it("keeps one fact when a read returns only the other", async () => {
    let t = 0;
    let facts: SituationFacts = { agentSource: source(), upstreams: [] };
    const cache = createSituationCache({ now: () => t, read: async () => facts });
    await cache.get();
    facts = { upstreams: [{ name: "x", host: "x" }] };
    t = 61_000;
    await cache.get();
    await flush();
    expect(await cache.get()).toEqual({
      agentSource: source(),
      upstreams: [{ name: "x", host: "x" }],
    });
  });

  it("keeps an idle process's last value: nothing has failed", async () => {
    let t = 0;
    let reads = 0;
    const cache = createSituationCache({
      now: () => t,
      waitMs: 5,
      read: async () => (++reads === 1 ? { upstreams: [] } : new Promise<never>(() => {})),
    });
    await cache.get();
    t = 60 * 60_000;
    expect(await cache.get()).toEqual({ upstreams: [] });
  });

  it("counts a read that never settles as failed, so the next one can start", async () => {
    let t = 0;
    let reads = 0;
    const cache = createSituationCache({
      now: () => t,
      waitMs: 5,
      readTimeoutMs: 20,
      read: () => {
        reads++;
        return reads === 1 ? new Promise<never>(() => {}) : Promise.resolve({ upstreams: [] });
      },
    });
    expect(await cache.get()).toEqual({});
    await new Promise((resolve) => setTimeout(resolve, 40));
    t = 61_000;
    await cache.get();
    await flush();
    expect(reads).toBe(2);
    expect(await cache.get()).toEqual({ upstreams: [] });
  });

  it("shares one bounded wait between the calls that arrive during a read, then does not wait for it again", async () => {
    let reads = 0;
    const cache = createSituationCache({
      waitMs: 30,
      read: () => {
        reads++;
        return new Promise<never>(() => {});
      },
    });
    const start = Date.now();
    await Promise.all([cache.get(), cache.get(), cache.get()]);
    expect(Date.now() - start).toBeLessThan(200);
    const later = Date.now();
    await cache.get();
    expect(Date.now() - later).toBeLessThan(20);
    expect(reads).toBe(1);
  });

  describe("the budget", () => {
    const hang = () => new Promise<never>(() => {});

    it("is the new figure on the first call after a quiet spell", async () => {
      let t = 0;
      let usedPercent = 95;
      const cache = createSituationCache({
        now: () => t,
        read: async () => ({ budget: { usedPercent } }),
      });
      expect((await cache.get()).budget).toEqual({ usedPercent: 95 });
      usedPercent = 2;
      t = 9 * 60 * 60_000;
      expect((await cache.get()).budget).toEqual({ usedPercent: 2 });
    });

    it("is not known, never the old figure, when the new read has not come back", async () => {
      let t = 0;
      let reads = 0;
      const cache = createSituationCache({
        now: () => t,
        waitMs: 5,
        read: () =>
          ++reads === 1
            ? Promise.resolve({ upstreams: [], budget: { usedPercent: 95 } })
            : hang(),
      });
      await cache.get();
      t = 60_000;
      expect(await cache.get()).toEqual({ upstreams: [] });
      expect(await cache.get()).toEqual({ upstreams: [] });
      expect(reads).toBe(2);
    });

    it("is not known when the new read fails or no longer reports it", async () => {
      let t = 0;
      let next: () => Promise<SituationFacts> = async () => ({
        budget: { usedPercent: 95 },
      });
      const cache = createSituationCache({ now: () => t, read: () => next() });
      await cache.get();
      next = () => Promise.reject(new Error("down"));
      t = 60_000;
      expect(await cache.get()).toEqual({});

      next = async () => ({ budget: { usedPercent: 95 } });
      t = 120_000;
      await cache.get();
      next = async () => ({ upstreams: [] });
      t = 180_000;
      expect(await cache.get()).toEqual({ upstreams: [] });
    });

    it("is as old as its request, not as its answer", async () => {
      let t = 0;
      let answer: (facts: SituationFacts) => void = () => {};
      let reads = 0;
      const cache = createSituationCache({
        now: () => t,
        waitMs: 5,
        read: () => {
          reads++;
          return new Promise((resolve) => {
            answer = resolve;
          });
        },
      });
      expect(await cache.get()).toEqual({});
      t = 4_000;
      answer({ budget: { usedPercent: 81 } });
      await flush();
      expect((await cache.get()).budget).toEqual({ usedPercent: 81 });
      t = 60_000;
      expect(await cache.get()).toEqual({});
      expect(reads).toBe(2);
    });
  });

  it("never rejects", async () => {
    const cache = createSituationCache({ read: () => Promise.reject(new Error("boom")) });
    await expect(cache.get()).resolves.toEqual({});
  });
});

describe("createSituationContextMiddleware", () => {
  it("appends the situation as the last message without touching the others", async () => {
    const middleware = createSituationContextMiddleware({
      cache: { get: async () => ({ upstreams: [{ name: "github", host: "api.github.com" }] }) },
    });
    const human = new HumanMessage({ content: "hello", id: "h1" });
    const seen = await capture(middleware, [human]);
    expect(seen[0]).toBe(human);
    expect(seen).toHaveLength(2);
    expect(seen[1].text).toBe(
      `<host-context source="host" kind="situation">\n${HOST_CONTEXT_TRUST.host}\nUpstreams the host calls for you: github (api.github.com).\n</host-context>`,
    );
  });

  it("keeps a report in place and adds another only when it says something new", async () => {
    let name = "github";
    const middleware = createSituationContextMiddleware({
      cache: { get: async () => ({ upstreams: [{ name, host: "h" }] }) },
    });
    const first = new HumanMessage({ content: "one", id: "h1" });
    const second = new HumanMessage({ content: "two", id: "h2" });
    const third = new HumanMessage({ content: "three", id: "h3" });

    const a = await sendThrough(middleware, { messages: [first] });
    const b = await sendThrough(middleware, { ...a.state, messages: [first, second] });
    name = "weather";
    const c = await sendThrough(middleware, { ...b.state, messages: [first, second, third] });

    expect(b.messages.map((m) => m.text)).toEqual([
      ...a.messages.map((m) => m.text),
      "two",
    ]);
    expect(c.messages.slice(0, 3).map((m) => m.text)).toEqual(
      b.messages.map((m) => m.text),
    );
    expect(c.messages.at(-1)!.text).toContain("weather");
  });

  it("adds no message when nothing is known", async () => {
    const middleware = createSituationContextMiddleware({ cache: { get: async () => ({}) } });
    const human = new HumanMessage({ content: "hello", id: "h1" });
    expect(await capture(middleware, [human])).toEqual([human]);
  });

  it("proceeds without a message when the cache throws", async () => {
    const middleware = createSituationContextMiddleware({
      cache: {
        get: async () => {
          throw new Error("boom");
        },
      },
    });
    expect(await capture(middleware)).toHaveLength(1);
  });

  it("adds nothing and reads nothing without a host token", async () => {
    let calls = 0;
    const middleware = createSituationContextMiddleware({
      env: {},
      fetchImpl: (async () => {
        calls++;
        return new Response("{}");
      }) as typeof fetch,
    });
    expect(await capture(middleware)).toHaveLength(1);
    expect(calls).toBe(0);
  });

  it("reads /status and /egress with the host token and reports both", async () => {
    const seenAuth: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seenAuth.push(new Headers(init?.headers).get("authorization") ?? "");
      const body = url.endsWith("/status")
        ? { node: { agentSource: { baseline: "ok", version: "2.0.0" } } }
        : { upstreams: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    const middleware = createSituationContextMiddleware({
      env: { SIA_DAEMON_URL: "http://127.0.0.1:9", SIA_DAEMON_TOKEN: "tok" },
      fetchImpl,
    });
    const seen = await capture(middleware);
    expect(seen.at(-1)!.text).toContain(
      "Agent source: unchanged from version 2.0.0 as the host staged it.\nUpstreams the host calls for you: none.",
    );
    expect(seenAuth).toEqual(["Bearer tok", "Bearer tok"]);
  });

  it("never holds a model call past the bounded wait when the host hangs", async () => {
    let fetches = 0;
    const hang = (() => {
      fetches++;
      return new Promise<Response>(() => {});
    }) as unknown as typeof fetch;
    const middleware = createSituationContextMiddleware({
      env: { SIA_DAEMON_URL: "http://127.0.0.1:9", SIA_DAEMON_TOKEN: "tok" },
      fetchImpl: hang,
    });

    const first = Date.now();
    expect(await capture(middleware)).toHaveLength(1);
    const firstMs = Date.now() - first;
    expect(firstMs).toBeGreaterThanOrEqual(900);
    expect(firstMs).toBeLessThan(1_500);

    const second = Date.now();
    expect(await capture(middleware)).toHaveLength(1);
    expect(Date.now() - second).toBeLessThan(50);
    expect(fetches).toBe(2);
  });

  it("costs a warm call no host request", async () => {
    let fetches = 0;
    const fetchImpl = (async () => {
      fetches++;
      return new Response(JSON.stringify({ upstreams: [] }), { status: 200 });
    }) as typeof fetch;
    const middleware = createSituationContextMiddleware({
      env: { SIA_DAEMON_URL: "http://127.0.0.1:9", SIA_DAEMON_TOKEN: "tok" },
      fetchImpl,
    });
    await capture(middleware);
    const afterFirst = fetches;
    for (let i = 0; i < 5; i++) await capture(middleware);
    expect(fetches).toBe(afterFirst);
  });
});

describe("formatBudgetNote", () => {
  const eighty =
    "About 80% of the spending limit for your model calls is used.";
  const ninetyFive =
    "About 95% of the spending limit for your model calls is used. Model calls will stop soon.";

  it.each([
    [0, undefined],
    [79, undefined],
    [79.99, undefined],
    [80, eighty],
    [94.9, eighty],
    [95, ninetyFive],
    [100, ninetyFive],
  ])("at %s percent", (usedPercent, note) => {
    expect(formatBudgetNote({ usedPercent })).toBe(note);
  });

  it("names the reset date in UTC", () => {
    expect(
      formatBudgetNote({ usedPercent: 83, resetsAt: "2027-01-01T00:00:00.000Z" }),
    ).toBe(`${eighty} The limit resets on 1 January 2027.`);
    expect(
      formatBudgetNote({ usedPercent: 99, resetsAt: "2026-12-31T23:00:00-02:00" }),
    ).toBe(`${ninetyFive} The limit resets on 1 January 2027.`);
  });
});

describe("the budget note", () => {
  function setup() {
    let usedPercent: number | undefined;
    const middleware = createSituationContextMiddleware({
      cache: {
        get: async () =>
          usedPercent === undefined ? {} : { budget: { usedPercent } },
      },
    });
    const messages: BaseMessage[] = [];
    let state: { messages: BaseMessage[]; hostNotes?: any } = { messages };
    let n = 0;
    return async (percent: number | undefined) => {
      usedPercent = percent;
      messages.push(new HumanMessage({ content: `m${n}`, id: `h${n++}` }));
      const sent = await sendThrough(middleware, {
        ...state,
        messages: [...messages],
      });
      state = sent.state;
      return sent.messages
        .filter((m) => m.text.includes('kind="budget"'))
        .map((m) => m.text.split("\n")[2]);
    };
  }

  it("is added once per mark, and says once when there is room again", async () => {
    const turn = setup();
    expect(await turn(50)).toEqual([]);
    const first = await turn(81);
    expect(first).toHaveLength(1);
    expect(await turn(92)).toEqual(first);
    expect(await turn(96)).toHaveLength(2);
    expect(await turn(undefined)).toHaveLength(2);
    const after = await turn(10);
    expect(after).toHaveLength(3);
    expect(after[2]).toBe(BUDGET_ROOM_AGAIN_NOTE);
    expect(await turn(12)).toEqual(after);
  });

  it("is recorded beside a situation note on the same message", async () => {
    const middleware = createSituationContextMiddleware({
      cache: {
        get: async () => ({ upstreams: [], budget: { usedPercent: 80 } }),
      },
    });
    const sent = await capture(middleware);
    expect(sent.map((m) => /kind="(\w+)"/.exec(m.text)?.[1])).toEqual([
      undefined,
      "situation",
      "budget",
    ]);
  });

  it("comes from the one status read", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      const body = url.endsWith("/status")
        ? { node: { budget: { usedPercent: 97 } } }
        : { upstreams: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    const middleware = createSituationContextMiddleware({
      env: { SIA_DAEMON_URL: "http://127.0.0.1:9", SIA_DAEMON_TOKEN: "tok" },
      fetchImpl,
    });
    const sent = await capture(middleware);
    expect(sent.at(-1)!.text).toContain("About 95%");
    expect(urls.filter((u) => u.endsWith("/status"))).toHaveLength(1);
  });
});
