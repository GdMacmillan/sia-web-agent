/**
 * The five component tools over temp roots: what `describe_component`
 * says, where `create_component` lays out a brand-new component, where
 * `prepare_component_version` writes (and its refusal with no host root),
 * `run_component_contract` against fixture contracts and a version that
 * exists only in the host copy, and every leg of
 * `announce_component_version` through an injected `fetch`.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createComponentTools, buildAnnouncementText } from "../../../src/tools/component-tools.js";
import { COMPONENT_WORK_IN_SELF_TASK } from "../../../src/tools/self-task-context.js";
import { createLineageReconciler } from "../../../src/components/lineage-reconcile.js";
import type { IGraphMemoryAdapter } from "../../../src/vendor/svc-rpc/graph-memory/adapter-interface.js";
import {
  _resetComponentsForTests,
  setActiveComponents,
} from "../../../src/components/registry.js";
import { resetConfig } from "../../../src/config/loader.js";
import {
  clearAllowedPathRoots,
  getAllowedPathRoots,
} from "../../../src/utils/path-utils.js";
import {
  FAILING_CONTRACT,
  PASSING_CONTRACT,
  SERVICE_ENTRY,
  TOOLS_ENTRY,
  makeRoot,
  plainImport,
  removeRoot,
  writeComponent,
} from "../components/fixtures.js";

const THREAD = "33333333-3333-4333-8333-333333333333";
const config = { configurable: { thread_id: THREAD } };
const CONTRACT = {
  importModule: plainImport,
  config: { agentId: "agent-1", agentName: "Agent One", projectRoot: "/tmp/project" },
};

interface Captured {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

function fakeHost(
  statuses: { thread?: number; event?: number; publish?: number; selfTask?: boolean } = {},
) {
  const captured: Captured[] = [];
  const fetchImpl = jest.fn(async (url: unknown, init: unknown): Promise<Response> => {
    const req = (init ?? {}) as RequestInit;
    captured.push({
      method: String(req.method ?? "GET"),
      url: String(url),
      headers: { ...(req.headers as Record<string, string>) },
      body: typeof req.body === "string" ? JSON.parse(req.body) : undefined,
    });
    const u = String(url);
    if (u.includes("/threads/")) {
      const status = statuses.thread ?? 200;
      return new Response(
        JSON.stringify({
          thread_id: THREAD,
          metadata: { channel: "dev", self_task: statuses.selfTask ?? true },
        }),
        { status },
      );
    }
    if (u.endsWith("/chat/component-version")) {
      return new Response("{}", { status: statuses.event ?? 404 });
    }
    if (u.endsWith("/chat/publish")) {
      return new Response("{}", { status: statuses.publish ?? 200 });
    }
    throw new Error(`unexpected request ${u}`);
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, captured };
}

describe("component tools", () => {
  let project: string;
  let seed: string;
  let host: string;

  const byName = (tools: ReturnType<typeof createComponentTools>, name: string) => {
    const tool = tools.find((t) => t.name === name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    return tool;
  };

  beforeEach(() => {
    project = makeRoot("project-");
    seed = path.join(project, "components");
    mkdirSync(seed);
    host = path.join(makeRoot("host-"), "components");
    writeComponent(seed, "hello", "0.1.0", {
      entry: SERVICE_ENTRY,
      contract: PASSING_CONTRACT,
      currentFile: true,
      manifest: { intent: "Say hello.", lineage: { producedBy: "seed" } },
    });
  });

  afterEach(() => {
    _resetComponentsForTests();
    clearAllowedPathRoots();
    resetConfig();
    removeRoot(project);
    removeRoot(path.dirname(host));
  });

  describe("describe_component", () => {
    it("reports the winning root, the versions and the host root", async () => {
      const tools = createComponentTools({ projectRoot: project, componentsDir: host });
      const text = await byName(tools, "describe_component").invoke({ name: "hello" });
      expect(text).toContain('Component "hello"');
      expect(text).toContain("current version: 0.1.0 (kind service)");
      expect(text).toContain("intent: Say hello.");
      expect(text).toContain(`winning root: ${seed} (seed root shipped with the source tree`);
      expect(text).toContain("shadowed roots: none");
      expect(text).toContain("versions present: 0.1.0");
      expect(text).toContain(`entry: ${path.join(seed, "hello", ".versions", "0.1.0", "entry.ts")}`);
      expect(text).toContain(`host-managed root: ${host}`);
    });

    it("says when no host root is configured and reports unknown names", async () => {
      const tools = createComponentTools({ projectRoot: project, componentsDir: undefined });
      const text = await byName(tools, "describe_component").invoke({ name: "hello" });
      expect(text).toContain("no host-managed component root is configured (SIA_COMPONENTS_DIR)");
      const missing = await byName(tools, "describe_component").invoke({ name: "nope" });
      expect(missing).toBe('Cannot describe component: unknown component "nope"');
    });

    it("shows the host copy winning once it exists", async () => {
      mkdirSync(host, { recursive: true });
      writeComponent(host, "hello", "0.1.0", { entry: SERVICE_ENTRY, currentFile: true });
      const tools = createComponentTools({ projectRoot: project, componentsDir: host });
      const text = await byName(tools, "describe_component").invoke({ name: "hello" });
      expect(text).toContain(`winning root: ${host} (host-managed root`);
      expect(text).toContain(`shadowed roots: ${seed}`);
    });

    describe("the seed version, once a host copy wins", () => {
      const describeHello = () =>
        byName(createComponentTools({ projectRoot: project, componentsDir: host }), "describe_component").invoke({
          name: "hello",
        });
      /** The source tree moves on to 0.2.0, keeping 0.1.0 beside it. */
      const seedMovesOn = () =>
        writeComponent(seed, "hello", "0.2.0", {
          entry: SERVICE_ENTRY,
          currentFile: true,
          manifest: { lineage: { producedBy: "seed", parent: "hello@0.1.0" } },
        });
      const seedDir = (version: string) => path.join(seed, "hello", ".versions", version);

      it("names the seed version, where it is, and every seed version shipped", async () => {
        writeComponent(host, "hello", "0.1.1", {
          entry: SERVICE_ENTRY,
          currentFile: true,
          manifest: { lineage: { producedBy: "agent-1", parent: "hello@0.1.0" } },
        });
        seedMovesOn();
        const text = await describeHello();
        expect(text).toContain("current version: 0.1.1");
        expect(text).toContain(`seed version: 0.2.0 at ${seedDir("0.2.0")}`);
        expect(text).toContain("seed versions shipped: 0.1.0, 0.2.0");
        expect(text).not.toContain("nothing to bring across");
      });

      it("points at the source tree when the host has a version of its own at the same number", async () => {
        writeComponent(host, "hello", "0.2.0", {
          entry: `${SERVICE_ENTRY}\n// the agent's own\n`,
          currentFile: true,
          manifest: { lineage: { producedBy: "agent-1", parent: "hello@0.1.0" } },
        });
        seedMovesOn();
        const text = await describeHello();
        expect(text).toContain(`seed version: 0.2.0 at ${seedDir("0.2.0")}`);
        expect(text).not.toContain("nothing to bring across");
      });

      it("says there is nothing to bring across when the running version is an untouched seed", async () => {
        writeComponent(host, "hello", "0.1.0", {
          entry: SERVICE_ENTRY,
          currentFile: true,
          manifest: { lineage: { producedBy: "seed" } },
        });
        expect(await describeHello()).not.toContain("nothing to bring across");
        seedMovesOn();
        const text = await describeHello();
        expect(text).toContain(`seed version: 0.2.0 at ${seedDir("0.2.0")}`);
        expect(text).toContain("0.1.0 is an unchanged seed version, so there is nothing to bring across");
      });

      it("adds no seed line when the source tree does not ship it, or its copy is the one running", async () => {
        expect(await describeHello()).not.toContain("seed version:");
        writeComponent(host, "grown", "0.1.0", { entry: SERVICE_ENTRY, currentFile: true });
        const grown = await byName(
          createComponentTools({ projectRoot: project, componentsDir: host }),
          "describe_component",
        ).invoke({ name: "grown" });
        expect(grown).toContain("current version: 0.1.0");
        expect(grown).not.toContain("seed version:");
      });
    });

    const egress = (status: number, body: unknown = {}) =>
      jest.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

    it("lists the host's upstreams, read live, and omits the line when the host cannot say", async () => {
      const listing = egress(200, { upstreams: [{ name: "github", host: "api.github.com" }] });
      const withHost = createComponentTools({
        projectRoot: project,
        componentsDir: host,
        daemonUrl: "http://127.0.0.1:7700",
        daemonToken: "t",
        fetchImpl: listing,
      });
      const text = await byName(withHost, "describe_component").invoke({ name: "hello" });
      expect(text).toContain("  host upstreams: github (a component calls one by name with deps.host.fetch(name, path)");
      expect(listing).toHaveBeenCalledWith("http://127.0.0.1:7700/egress", expect.anything());

      const none = createComponentTools({
        projectRoot: project,
        componentsDir: host,
        daemonToken: "t",
        env: {},
        fetchImpl: egress(200, { upstreams: [] }),
      });
      expect(await byName(none, "describe_component").invoke({ name: "hello" })).toContain("host upstreams: none");

      for (const tools of [
        createComponentTools({ projectRoot: project, componentsDir: host, daemonToken: "t", env: {}, fetchImpl: egress(404) }),
        createComponentTools({ projectRoot: project, componentsDir: host, env: {}, fetchImpl: egress(200) }),
      ]) {
        expect(await byName(tools, "describe_component").invoke({ name: "hello" })).not.toContain("host upstreams");
      }
    });
  });

  it("offers the five tools in working order", () => {
    const tools = createComponentTools({ projectRoot: project, componentsDir: host });
    expect(tools.map((t) => t.name)).toEqual([
      "describe_component",
      "create_component",
      "prepare_component_version",
      "run_component_contract",
      "announce_component_version",
    ]);
  });

  describe("create_component", () => {
    const NEED = "I keep asking what 4 days from now is and you have no tool for it";
    const INTENT = "Turn phrases like '4 days from now' into ISO 8601 timestamps.";

    it("lays out 0.1.0 under the host root as a runnable stub, admits the root, and points at the contract", async () => {
      const tools = createComponentTools({
        projectRoot: project,
        componentsDir: host,
        agentId: "agent-1",
        contract: CONTRACT,
      });
      const text = await byName(tools, "create_component").invoke({
        name: "parse-time-expression",
        intent: INTENT,
        need: NEED,
      });
      const componentDir = path.join(host, "parse-time-expression");
      const versionDir = path.join(componentDir, ".versions", "0.1.0");
      expect(text).toContain(`Created parse-time-expression@0.1.0 under ${host}`);
      expect(text).toContain("tool: parse_time_expression");
      expect(text).toContain("no parent");
      expect(text).toContain(`version directory: ${versionDir}`);
      expect(text).toContain("`current` does not exist yet");
      expect(text).toContain("lineage: not recorded — ");
      expect(text).toContain(
        'run_component_contract({ name: "parse-time-expression", version: "0.1.0" })',
      );

      const manifest = JSON.parse(readFileSync(path.join(versionDir, "component.json"), "utf-8"));
      expect(manifest).toMatchObject({
        name: "parse-time-expression",
        version: "0.1.0",
        kind: "tools",
        intent: INTENT,
        lineage: { need: NEED, producedBy: "agent-1" },
      });
      expect(manifest.lineage).not.toHaveProperty("parent");
      expect(existsSync(path.join(componentDir, "current"))).toBe(false);
      expect(existsSync(path.join(seed, "parse-time-expression"))).toBe(false);
      expect(getAllowedPathRoots()).toContain(host);

      // The stub passes its own contract before the author touches it.
      setActiveComponents({ components: [], roots: [seed] });
      const previous = process.env.SIA_COMPONENTS_DIR;
      process.env.SIA_COMPONENTS_DIR = host;
      resetConfig();
      try {
        const run = await byName(tools, "run_component_contract").invoke({
          name: "parse-time-expression",
          version: "0.1.0",
        });
        expect(run).toMatch(/^contract passed for parse-time-expression@0\.1\.0/);
      } finally {
        if (previous === undefined) delete process.env.SIA_COMPONENTS_DIR;
        else process.env.SIA_COMPONENTS_DIR = previous;
        resetConfig();
      }
    });

    it("names the host's upstreams so the first version can use one", async () => {
      const listing = jest.fn(
        async () =>
          new Response(JSON.stringify({ upstreams: [{ name: "github", host: "api.github.com" }, { name: "issues", host: "x" }] }), {
            status: 200,
          }),
      ) as unknown as typeof fetch;
      const tools = createComponentTools({
        projectRoot: project,
        componentsDir: host,
        agentId: "agent-1",
        daemonToken: "t",
        env: {},
        fetchImpl: listing,
      });
      const text = await byName(tools, "create_component").invoke({
        name: "list-repos",
        intent: INTENT,
        need: NEED,
      });
      expect(text).toContain("  host upstreams: github, issues (a component calls one by name");
    });

    it("takes an explicit tool name and description", async () => {
      const tools = createComponentTools({ projectRoot: project, componentsDir: host });
      const text = await byName(tools, "create_component").invoke({
        name: "parse-time-expression",
        intent: INTENT,
        need: NEED,
        tool_name: "when_is",
        description: "Resolve a phrase to a time.",
      });
      expect(text).toContain("tool: when_is");
      const entry = readFileSync(
        path.join(host, "parse-time-expression", ".versions", "0.1.0", "entry.ts"),
        "utf-8",
      );
      expect(entry).toContain('name: "when_is"');
      expect(entry).toContain('"Resolve a phrase to a time."');
    });

    it("refuses a name the seed root ships and routes to prepare_component_version", async () => {
      const tools = createComponentTools({ projectRoot: project, componentsDir: host });
      const text = await byName(tools, "create_component").invoke({
        name: "hello",
        intent: INTENT,
        need: NEED,
      });
      expect(text).toBe(
        'Cannot create a component: component "hello" ships with the source tree; it cannot be created again — a new version of it is prepare_component_version.',
      );
      expect(existsSync(path.join(host, "hello"))).toBe(false);
    });

    it("refuses a name any root resolves a live version for", async () => {
      const tools = createComponentTools({ projectRoot: project, componentsDir: host });
      // Live under the host root, not the seed root — a different refusal path.
      writeComponent(host, "running", "0.1.0", { entry: TOOLS_ENTRY, currentFile: true });
      const text = await byName(tools, "create_component").invoke({
        name: "running",
        intent: INTENT,
        need: NEED,
      });
      expect(text).toMatch(/^Cannot create a component: component "running" already exists under /);
      expect(text).toContain("versions present: 0.1.0");
      expect(text).toContain("prepare_component_version");
      expect(text).toContain("run_component_contract");
    });

    it("re-creates a name staged but never made current — the host may have removed it", async () => {
      const tools = createComponentTools({ projectRoot: project, componentsDir: host });
      writeComponent(host, "waiting", "0.1.0", { entry: TOOLS_ENTRY, current: false });
      const text = await byName(tools, "create_component").invoke({
        name: "waiting",
        intent: INTENT,
        need: NEED,
      });
      expect(text).toContain(`Created waiting@0.2.0 under ${host}`);
      expect(text).toContain(
        "earlier versions staged: 0.1.0 — the host removed the component; 0.2.0 starts a fresh lineage (no parent)",
      );
      const manifest = JSON.parse(
        readFileSync(path.join(host, "waiting", ".versions", "0.2.0", "component.json"), "utf-8"),
      );
      expect(manifest.lineage).not.toHaveProperty("parent");
    });

    it("refuses a tool name a built-in already has, by default and when given", async () => {
      const tools = createComponentTools({ projectRoot: project, componentsDir: host });
      const given = await byName(tools, "create_component").invoke({
        name: "reader",
        intent: INTENT,
        need: NEED,
        tool_name: "read_file",
      });
      expect(given).toMatch(/^Cannot create a component: tool name "read_file" is already taken/);
      const byDefault = await byName(tools, "create_component").invoke({
        name: "execute-code",
        intent: INTENT,
        need: NEED,
      });
      expect(byDefault).toMatch(/already/);
      expect(existsSync(path.join(host, "reader"))).toBe(false);
      expect(existsSync(host)).toBe(false);
    });

    it("refuses with no host root and with an empty intent or need", async () => {
      const none = createComponentTools({ projectRoot: project, componentsDir: undefined });
      const text = await byName(none, "create_component").invoke({
        name: "parse-time-expression",
        intent: INTENT,
        need: NEED,
      });
      expect(text).toBe(
        "Cannot create a component: no host-managed component root is configured (SIA_COMPONENTS_DIR); a new component has nowhere to go",
      );
      const tools = createComponentTools({ projectRoot: project, componentsDir: host });
      expect(
        await byName(tools, "create_component").invoke({
          name: "parse-time-expression",
          intent: "  ",
          need: NEED,
        }),
      ).toMatch(/^Cannot create a component: .*intent/);
      expect(
        await byName(tools, "create_component").invoke({
          name: "parse-time-expression",
          intent: INTENT,
          need: "",
        }),
      ).toMatch(/^Cannot create a component: .*need/);
      expect(existsSync(path.join(host, "parse-time-expression"))).toBe(false);
    });
  });

  describe("prepare_component_version", () => {
    it("writes the next version under the host root and admits it for file tools", async () => {
      const tools = createComponentTools({
        projectRoot: project,
        componentsDir: host,
        agentId: "agent-1",
      });
      const text = await byName(tools, "prepare_component_version").invoke({
        name: "hello",
        need: "say it louder",
      });
      const versionDir = path.join(host, "hello", ".versions", "0.1.1");
      expect(text).toContain(`Prepared hello@0.1.1 from hello@0.1.0 under ${host} (the component was copied there first).`);
      expect(text).toContain(`version directory: ${versionDir}`);
      expect(text).toContain("`current` still names 0.1.0");
      expect(text).toContain(`Next: edit ${path.join(versionDir, "entry.ts")}`);
      // No graph memory is configured here; the prepare still succeeds and says so.
      expect(text).toContain("lineage: not recorded — ");
      expect(text).toContain('run_component_contract({ name: "hello", version: "0.1.1" })');

      const manifest = JSON.parse(readFileSync(path.join(versionDir, "component.json"), "utf-8"));
      expect(manifest.lineage).toEqual({
        producedBy: "agent-1",
        parent: "hello@0.1.0",
        need: "say it louder",
      });
      expect(readFileSync(path.join(host, "hello", "current"), "utf-8").trim()).toBe("0.1.0");
      expect(existsSync(path.join(seed, "hello", ".versions", "0.1.1"))).toBe(false);
      expect(getAllowedPathRoots()).toContain(host);
    });

    it("refuses with no host root, an invalid bump, and reports refusals", async () => {
      const none = createComponentTools({ projectRoot: project, componentsDir: undefined });
      const text = await byName(none, "prepare_component_version").invoke({
        name: "hello",
        need: "x",
      });
      expect(text).toBe(
        "Cannot prepare a version: no host-managed component root is configured (SIA_COMPONENTS_DIR); a new version has nowhere to go",
      );
      expect(existsSync(host)).toBe(false);

      const tools = createComponentTools({ projectRoot: project, componentsDir: host });
      const bad = await byName(tools, "prepare_component_version").invoke({
        name: "hello",
        need: "x",
        bump: "huge",
      });
      expect(bad).toMatch(/bump must be/);
      const unknown = await byName(tools, "prepare_component_version").invoke({
        name: "nope",
        need: "x",
      });
      expect(unknown).toBe('Cannot prepare a version: unknown component "nope"');
    });

    it("accepts a minor bump in any case", async () => {
      const tools = createComponentTools({ projectRoot: project, componentsDir: host });
      const text = await byName(tools, "prepare_component_version").invoke({
        name: "hello",
        need: "x",
        bump: "Minor",
      });
      expect(text).toContain("Prepared hello@0.2.0 from hello@0.1.0");
    });
  });

  describe("run_component_contract", () => {
    it("reports pass and fail against the fixture contracts", async () => {
      setActiveComponents({ components: [], roots: [seed] });
      writeComponent(seed, "broken", "0.1.0", {
        entry: SERVICE_ENTRY,
        contract: FAILING_CONTRACT,
        currentFile: true,
      });
      const tools = createComponentTools({ projectRoot: project, componentsDir: undefined, contract: CONTRACT });
      const pass = await byName(tools, "run_component_contract").invoke({ name: "hello" });
      expect(pass).toMatch(/^contract passed for hello@0\.1\.0 in \d+ ms/);
      const fail = await byName(tools, "run_component_contract").invoke({ name: "broken", version: "0.1.0" });
      expect(fail).toMatch(/^contract FAILED for broken@0\.1\.0: .*deliberately failed/);
      const missing = await byName(tools, "run_component_contract").invoke({ name: "hello", version: "9.9.9" });
      expect(missing.split("\n")[0]).toBe(
        'contract FAILED for hello@9.9.9: version "9.9.9" of "hello" not found',
      );
      expect(missing).not.toContain("loaded:");
    });

    it("reports the loaded files' hashes and the runs of a version in a thread", async () => {
      setActiveComponents({ components: [], roots: [seed] });
      const tools = createComponentTools({ projectRoot: project, componentsDir: undefined, contract: CONTRACT });
      const run = byName(tools, "run_component_contract");
      const hash = /sha256 ([0-9a-f]{12})/;

      const first = (await run.invoke({ name: "hello" }, config)).split("\n");
      expect(first[0]).toMatch(/^contract passed for hello@0\.1\.0/);
      expect(first[1]).toMatch(/^loaded: entry\.ts sha256 [0-9a-f]{12}; contract\.ts sha256 [0-9a-f]{12}$/);
      expect(first[2]).toBe("first run of hello@0.1.0's contract in this thread");

      const entryHash = first[1].split("; ")[0].match(hash)?.[1];
      appendFileSync(path.join(seed, "hello", ".versions", "0.1.0", "entry.ts"), "\n// edited\n");

      const second = (await run.invoke({ name: "hello" }, config)).split("\n");
      expect(second[1]).toContain(`(changed since the previous run, was ${entryHash})`);
      expect(second[1]).toMatch(/contract\.ts sha256 [0-9a-f]{12} \(unchanged since the previous run\)$/);
      expect(second[2]).toBe("run 2 of hello@0.1.0's contract in this thread");

      const otherThread = { configurable: { thread_id: "44444444-4444-4444-8444-444444444444" } };
      const elsewhere = (await run.invoke({ name: "hello" }, otherThread)).split("\n");
      expect(elsewhere[1]).not.toContain("since the previous run");
      expect(elsewhere[2]).toBe("first run of hello@0.1.0's contract in this thread");
    });

    it("finds a version that exists only in the host copy written after assembly", async () => {
      setActiveComponents({ components: [], roots: [seed] });
      const previous = process.env.SIA_COMPONENTS_DIR;
      process.env.SIA_COMPONENTS_DIR = host;
      resetConfig();
      try {
        const tools = createComponentTools({ projectRoot: project, contract: CONTRACT });
        const prepared = await byName(tools, "prepare_component_version").invoke({
          name: "hello",
          need: "fail on purpose",
        });
        expect(prepared).toContain("Prepared hello@0.1.1");
        // The candidate's contract is rewritten to fail so the run proves
        // it targeted the host copy, not the seed.
        const { writeFileSync } = await import("node:fs");
        writeFileSync(path.join(host, "hello", ".versions", "0.1.1", "contract.ts"), FAILING_CONTRACT);

        const candidate = await byName(tools, "run_component_contract").invoke({ name: "hello", version: "0.1.1" });
        expect(candidate).toMatch(/^contract FAILED for hello@0\.1\.1: .*deliberately failed/);
        const current = await byName(tools, "run_component_contract").invoke({ name: "hello", version: "0.1.0" });
        expect(current).toMatch(/^contract passed for hello@0\.1\.0/);
      } finally {
        if (previous === undefined) delete process.env.SIA_COMPONENTS_DIR;
        else process.env.SIA_COMPONENTS_DIR = previous;
        resetConfig();
      }
    });
  });

  describe("building outside a self-task", () => {
    const hostTools = (host404OrSelfTask: { thread?: number; selfTask?: boolean }) => {
      const { fetchImpl, captured } = fakeHost(host404OrSelfTask);
      const tools = createComponentTools({
        projectRoot: project,
        componentsDir: host,
        agentId: "agent-1",
        env: {},
        serverUrl: "http://127.0.0.1:2024",
        fetchImpl,
      });
      return { tools, captured };
    };
    const create = (tools: ReturnType<typeof createComponentTools>) =>
      byName(tools, "create_component").invoke(
        { name: "parse-time-expression", intent: "Turn phrases into timestamps.", need: "4 days from now" },
        config,
      );
    const prepareHello = (tools: ReturnType<typeof createComponentTools>) =>
      byName(tools, "prepare_component_version").invoke({ name: "hello", need: "say it louder" }, config);

    it("create_component refuses in a thread known not to be a self-task, with the shared sentence", async () => {
      const { tools, captured } = hostTools({ selfTask: false });
      const text = await create(tools);
      expect(text).toBe(`Cannot create a component here: ${COMPONENT_WORK_IN_SELF_TASK}`);
      expect(existsSync(path.join(host, "parse-time-expression"))).toBe(false);
      expect(captured[0]).toMatchObject({
        method: "GET",
        url: `http://127.0.0.1:2024/threads/${THREAD}`,
        headers: { "X-SIA-Agent-Id": "agent-1" },
      });
    });

    it("prepare_component_version refuses in a thread known not to be a self-task", async () => {
      const { tools } = hostTools({ selfTask: false });
      const text = await prepareHello(tools);
      expect(text).toBe(`Cannot prepare a version here: ${COMPONENT_WORK_IN_SELF_TASK}`);
      expect(existsSync(path.join(host, "hello"))).toBe(false);
    });

    it("both proceed in a self-task thread", async () => {
      const { tools } = hostTools({ selfTask: true });
      expect(await create(tools)).toContain("Created parse-time-expression@0.1.0");
      expect(await prepareHello(tools)).toContain("Prepared hello@0.1.1");
    });

    it("both proceed when the thread cannot be read — an unknown thread is not a refusal", async () => {
      const { tools } = hostTools({ thread: 404, selfTask: false });
      expect(await create(tools)).toContain("Created parse-time-expression@0.1.0");
      expect(await prepareHello(tools)).toContain("Prepared hello@0.1.1");
    });

    it("both proceed with no thread id, reading nothing", async () => {
      const { tools, captured } = hostTools({ selfTask: false });
      const text = await byName(tools, "prepare_component_version").invoke({ name: "hello", need: "louder" });
      expect(text).toContain("Prepared hello@0.1.1");
      expect(captured.some((c) => c.url.includes("/threads/"))).toBe(false);
    });
  });

  describe("announce_component_version", () => {
    const prepare = async (tools: ReturnType<typeof createComponentTools>) => {
      const text = await byName(tools, "prepare_component_version").invoke({
        name: "hello",
        need: "say it louder",
      });
      expect(text).toContain("Prepared hello@0.1.1");
    };

    it("sends the host event but no room message by default", async () => {
      const { fetchImpl, captured } = fakeHost({ event: 200 });
      const tools = createComponentTools({
        projectRoot: project,
        componentsDir: host,
        agentId: "agent-1",
        daemonUrl: "http://127.0.0.1:7700",
        daemonToken: "t",
        serverUrl: "http://127.0.0.1:2024",
        env: {},
        fetchImpl,
      });
      await prepare(tools);
      const text = await byName(tools, "announce_component_version").invoke(
        { name: "hello", version: "0.1.1", summary: "s" },
        config,
      );
      expect(text).toContain("candidate event: accepted by the host (200).");
      expect(text).toContain("room message: off (SIA_ANNOUNCE_TO_CHAT is not set); the summary stays in this thread.");
      expect(text).toContain("**hello@0.1.1** — s");
      expect(captured.some((c) => c.url.endsWith("/chat/publish"))).toBe(false);
      expect(captured.some((c) => c.url.endsWith("/chat/component-version"))).toBe(true);
    });

    it("posts the room message when the env switch is on", async () => {
      const { fetchImpl, captured } = fakeHost();
      const tools = createComponentTools({
        projectRoot: project,
        componentsDir: host,
        agentId: "agent-1",
        daemonUrl: "http://127.0.0.1:7700",
        daemonToken: "t",
        serverUrl: "http://127.0.0.1:2024",
        env: { SIA_ANNOUNCE_TO_CHAT: "true" },
        fetchImpl,
      });
      await prepare(tools);
      const text = await byName(tools, "announce_component_version").invoke(
        { name: "hello", version: "0.1.1", summary: "s" },
        config,
      );
      expect(text).toContain('message posted to "dev" (200).');
      expect(captured.some((c) => c.url.endsWith("/chat/publish"))).toBe(true);
    });

    it("posts the candidate event and the room message, tolerating a 404 on the event", async () => {
      const { fetchImpl, captured } = fakeHost({ event: 404 });
      const tools = createComponentTools({
        projectRoot: project,
        componentsDir: host,
        agentId: "agent-1",
        agentName: "Agent One",
        daemonUrl: "http://127.0.0.1:7700/",
        daemonToken: "daemon-token",
        serverUrl: "http://127.0.0.1:2024",
        announceToChat: true,
        fetchImpl,
      });
      await prepare(tools);
      const text = await byName(tools, "announce_component_version").invoke(
        { name: "hello", version: "0.1.1", summary: "Prints in caps." },
        config,
      );
      expect(text).toContain("candidate event: the host does not accept component-version events yet (404)");
      expect(text).toContain('message posted to "dev" (200).');
      expect(text).toContain(
        `**hello@0.1.1** — Prints in caps.\nNeed: say it louder · from hello@0.1.0\n\n[Open the thread](/chat?agentId=agent-1&threadId=${THREAD})`,
      );

      expect(captured.map((c) => `${c.method} ${c.url}`)).toEqual([
        `GET http://127.0.0.1:2024/threads/${THREAD}`,
        "POST http://127.0.0.1:7700/chat/component-version",
        "POST http://127.0.0.1:7700/chat/publish",
      ]);
      expect(captured[1].headers.Authorization).toBe("Bearer daemon-token");
      expect(captured[1].body).toMatchObject({
        agentId: "agent-1",
        name: "hello",
        version: "0.1.1",
        parentVersion: "hello@0.1.0",
        need: "say it louder",
        summary: "Prints in caps.",
        threadId: THREAD,
      });
      expect(typeof captured[1].body?.timestamp).toBe("string");
      expect(captured[2].headers.Authorization).toBe("Bearer daemon-token");
      expect(captured[2].body).toMatchObject({
        agentId: "agent-1",
        channel: "dev",
        sender: "Agent One",
        isAgent: true,
        threadId: THREAD,
        text: `**hello@0.1.1** — Prints in caps.\nNeed: say it louder · from hello@0.1.0\n\n[Open the thread](/chat?agentId=agent-1&threadId=${THREAD})`,
        kind: "announcement",
        announcement: {
          component: "hello",
          version: "0.1.1",
          outcome: "candidate",
          parentVersion: "hello@0.1.0",
          need: "say it louder",
          summary: "Prints in caps.",
          threadId: THREAD,
        },
      });
    });

    it("posts nowhere in the room when the need was not raised in one, and honours an explicit room", async () => {
      const noThread = fakeHost({ thread: 404 });
      const tools = createComponentTools({
        projectRoot: project,
        componentsDir: host,
        agentId: "agent-1",
        daemonUrl: "http://127.0.0.1:7700",
        daemonToken: "t",
        serverUrl: "http://127.0.0.1:2024",
        announceToChat: true,
        fetchImpl: noThread.fetchImpl,
      });
      await prepare(tools);
      const announce = byName(tools, "announce_component_version");
      const text = await announce.invoke({ name: "hello", version: "0.1.1", summary: "s" }, config);
      expect(text).toContain("room message: not posted; the need was not raised in a room");
      expect(noThread.captured.some((c) => c.url.endsWith("/chat/publish"))).toBe(false);
      // The host still hears about the candidate.
      expect(noThread.captured.some((c) => c.url.endsWith("/chat/component-version"))).toBe(true);

      const explicit = await announce.invoke(
        { name: "hello", version: "0.1.1", summary: "s", channel: "ops" },
        config,
      );
      expect(explicit).toContain('message posted to "ops" (200).');
    });

    it("skips the event on a failed outcome and says so", async () => {
      const { fetchImpl, captured } = fakeHost();
      const tools = createComponentTools({
        projectRoot: project,
        componentsDir: host,
        agentId: "agent-1",
        daemonUrl: "http://127.0.0.1:7700",
        daemonToken: "t",
        serverUrl: "http://127.0.0.1:2024",
        announceToChat: true,
        fetchImpl,
      });
      await prepare(tools);
      const text = await byName(tools, "announce_component_version").invoke(
        { name: "hello", version: "0.1.1", summary: "Three rounds, still failing.", outcome: "FAILED" },
        config,
      );
      expect(text).toContain("candidate event: skipped (outcome is failed).");
      expect(text).toContain("**hello@0.1.1** — could not produce a passing version. Three rounds, still failing.");
      expect(captured.some((c) => c.url.endsWith("/chat/component-version"))).toBe(false);
      expect(captured.some((c) => c.url.endsWith("/chat/publish"))).toBe(true);
    });

    it("keeps the summary in the thread when the host endpoint is not configured", async () => {
      const { fetchImpl, captured } = fakeHost();
      const tools = createComponentTools({
        projectRoot: project,
        componentsDir: host,
        agentId: "agent-1",
        env: {},
        serverUrl: "http://127.0.0.1:2024",
        fetchImpl,
      });
      await prepare(tools);
      const text = await byName(tools, "announce_component_version").invoke(
        { name: "hello", version: "0.1.1", summary: "s" },
        config,
      );
      expect(text).toMatch(/host chat endpoint not configured; the summary stays in this thread:\n\*\*hello@0\.1\.1\*\*/);
      expect(captured.filter((c) => c.method === "POST")).toHaveLength(0);
    });

    it("refuses a candidate whose version does not exist and reports a failed publish", async () => {
      const rejected = fakeHost({ event: 200, publish: 500 });
      const tools = createComponentTools({
        projectRoot: project,
        componentsDir: host,
        agentId: "agent-1",
        daemonUrl: "http://127.0.0.1:7700",
        daemonToken: "t",
        serverUrl: "http://127.0.0.1:2024",
        announceToChat: true,
        fetchImpl: rejected.fetchImpl,
      });
      const missing = await byName(tools, "announce_component_version").invoke(
        { name: "hello", version: "0.1.1", summary: "s" },
        config,
      );
      expect(missing).toBe('Cannot announce a candidate: version "0.1.1" of "hello" not found');

      await prepare(tools);
      const text = await byName(tools, "announce_component_version").invoke(
        { name: "hello", version: "0.1.1", summary: "s" },
        config,
      );
      expect(text).toContain("candidate event: accepted by the host (200).");
      expect(text).toContain('message to "dev" rejected by the host (500); the summary stays in this thread.');
    });

    it("refuses a candidate from a thread that is not the self-task thread that built it", async () => {
      const { fetchImpl, captured } = fakeHost({ selfTask: false });
      const tools = createComponentTools({
        projectRoot: project,
        componentsDir: host,
        agentId: "agent-1",
        daemonUrl: "http://127.0.0.1:7700",
        daemonToken: "t",
        serverUrl: "http://127.0.0.1:2024",
        announceToChat: true,
        fetchImpl,
      });
      await prepare(tools);
      const text = await byName(tools, "announce_component_version").invoke(
        { name: "hello", version: "0.1.1", summary: "s" },
        config,
      );
      expect(text).toBe(
        `Cannot announce here: ${COMPONENT_WORK_IN_SELF_TASK} ` +
          "announce_component_version is called from the self-task thread that built " +
          "the version (see the iterate-component skill), so a version is announced by " +
          "the work that made it, not by whatever thread happens to call the tool.",
      );
      expect(captured.some((c) => c.url.endsWith("/chat/component-version"))).toBe(false);
      expect(captured.some((c) => c.url.endsWith("/chat/publish"))).toBe(false);
    });

    it("refuses a failed outcome too, from a non-self-task thread", async () => {
      const { fetchImpl, captured } = fakeHost({ selfTask: false });
      const tools = createComponentTools({
        projectRoot: project,
        componentsDir: host,
        agentId: "agent-1",
        daemonUrl: "http://127.0.0.1:7700",
        daemonToken: "t",
        serverUrl: "http://127.0.0.1:2024",
        announceToChat: true,
        fetchImpl,
      });
      await prepare(tools);
      const text = await byName(tools, "announce_component_version").invoke(
        { name: "hello", version: "0.1.1", summary: "Three rounds, still failing.", outcome: "failed" },
        config,
      );
      expect(text).toContain(`Cannot announce here: ${COMPONENT_WORK_IN_SELF_TASK}`);
      expect(captured.some((c) => c.url.endsWith("/chat/component-version"))).toBe(false);
      expect(captured.some((c) => c.url.endsWith("/chat/publish"))).toBe(false);
    });

    it("proceeds when the thread lookup fails — an unknown self-task status is not a refusal", async () => {
      const { fetchImpl, captured } = fakeHost({ thread: 404, event: 200 });
      const tools = createComponentTools({
        projectRoot: project,
        componentsDir: host,
        agentId: "agent-1",
        daemonUrl: "http://127.0.0.1:7700",
        daemonToken: "t",
        serverUrl: "http://127.0.0.1:2024",
        fetchImpl,
      });
      await prepare(tools);
      const text = await byName(tools, "announce_component_version").invoke(
        { name: "hello", version: "0.1.1", summary: "s" },
        config,
      );
      expect(text).toContain("candidate event: accepted by the host");
      expect(captured.some((c) => c.url.endsWith("/chat/component-version"))).toBe(true);
    });
  });
});

/**
 * An in-memory graph holding nodes in the wire shape the vendored handlers
 * decode. Updates merge the flat patch into the node's metadata the way
 * the server does.
 */
function memoryGraph() {
  const nodes = new Map<string, { id: string; properties: Record<string, unknown> }>();
  const edges: Array<{ fromNodeId: string; toNodeId: string; type: string }> = [];
  const updates: Array<{ nodeId: string; properties: Record<string, unknown> }> = [];
  let seq = 0;
  const adapter = {
    workspaceId: "ws",
    storeEntity: jest.fn(async (req: { agent_id: string; metadata: Record<string, unknown> }) => {
      seq += 1;
      const id = `n-${seq}`;
      nodes.set(id, { id, properties: { agent_id: req.agent_id, metadata: req.metadata } });
      return { id, agent_id: req.agent_id, timestamp: "t", metadata: req.metadata };
    }),
    searchEntities: jest.fn(async () => ({
      results: [...nodes.values()],
      level_used: "raw",
      levels_tried: ["raw"],
    })),
    graphQuery: jest.fn(async () => ({ nodes: [...nodes.values()], edges: [] })),
    graphEdges: jest.fn(async (req: { fromNodeId: string; toNodeId: string; type: string }) => {
      edges.push({ fromNodeId: req.fromNodeId, toNodeId: req.toNodeId, type: req.type });
      return { id: `e-${edges.length}`, ...req };
    }),
    retrieveEntity: jest.fn(async ({ nodeId }: { nodeId: string }) => nodes.get(nodeId) ?? null),
    updateEntity: jest.fn(async (req: { nodeId: string; properties: Record<string, unknown> }) => {
      updates.push(req);
      const node = nodes.get(req.nodeId);
      if (node) {
        const meta = node.properties.metadata as Record<string, unknown>;
        node.properties.metadata = { ...meta, ...req.properties };
      }
      return { id: req.nodeId, properties: node?.properties ?? {}, version: 2, changed_fields: [] };
    }),
  };
  const entity = (id: string) => {
    const meta = nodes.get(id)?.properties.metadata as Record<string, unknown>;
    return { ...meta, custom: meta.custom_metadata as Record<string, unknown> };
  };
  return { adapter: adapter as unknown as IGraphMemoryAdapter, nodes, edges, updates, entity };
}

describe("component lineage", () => {
  let project: string;
  let seed: string;
  let host: string;
  const NOW = "2026-09-22T10:00:00.000Z";

  const byName = (tools: ReturnType<typeof createComponentTools>, name: string) => {
    const tool = tools.find((t) => t.name === name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    return tool;
  };

  beforeEach(() => {
    project = makeRoot("project-");
    seed = path.join(project, "components");
    mkdirSync(seed);
    host = path.join(makeRoot("host-"), "components");
    writeComponent(seed, "hello", "0.1.0", {
      entry: SERVICE_ENTRY,
      contract: PASSING_CONTRACT,
      currentFile: true,
      manifest: { intent: "Say hello.", lineage: { producedBy: "seed" } },
    });
  });

  afterEach(() => {
    _resetComponentsForTests();
    clearAllowedPathRoots();
    resetConfig();
    removeRoot(project);
    removeRoot(path.dirname(host));
  });

  const build = (graph: ReturnType<typeof memoryGraph>) => {
    const reconciler = createLineageReconciler({
      agentId: "agent-1",
      daemonUrl: undefined,
      getAdapter: () => graph.adapter,
      discoverLocalVersions: async () => [],
    });
    const tools = createComponentTools({
      projectRoot: project,
      componentsDir: host,
      agentId: "agent-1",
      adapter: () => graph.adapter,
      reconciler,
      now: () => new Date(NOW),
      env: {},
      serverUrl: "http://127.0.0.1:2024",
      fetchImpl: fakeHost().fetchImpl,
    });
    return { tools, reconciler };
  };

  const prepare = (tools: ReturnType<typeof createComponentTools>, need = "say it louder") =>
    byName(tools, "prepare_component_version").invoke({ name: "hello", need }, config);

  it("create records a root entity: a candidate with no parent and no SUPERSEDES edge", async () => {
    const graph = memoryGraph();
    const { tools, reconciler } = build(graph);
    const text = await byName(tools, "create_component").invoke(
      {
        name: "parse-time-expression",
        intent: "Turn phrases into timestamps.",
        need: "what is 4 days from now",
      },
      config,
    );
    expect(text).toContain("Created parse-time-expression@0.1.0");
    expect(text).toContain("lineage: recorded (id n-1; root of its lineage)");

    const root = graph.entity("n-1");
    expect(root.title).toBe("parse-time-expression@0.1.0");
    expect(root.entity_type).toBe("component_version");
    expect(root.status).toBe("active");
    expect(root.tags).toEqual(
      expect.arrayContaining([
        "component_version",
        "component:parse-time-expression",
        "parse_time_expression",
        "version:0.1.0",
        "outcome:candidate",
        "produced-by:agent-1",
      ]),
    );
    expect(root.custom).toMatchObject({
      component: "parse-time-expression",
      version: "0.1.0",
      need: "what is 4 days from now",
      thread_id: THREAD,
      depth: 0,
      outcome: "candidate",
      provenance: { produced_by: "agent-1" },
    });
    expect((root.custom.provenance as Record<string, unknown>).parent).toBeUndefined();
    expect(String(root.content)).toContain("root of its lineage");
    expect(graph.nodes.size).toBe(1);
    expect(graph.edges).toEqual([]);
    expect(reconciler.pending()).toEqual([
      { name: "parse-time-expression", version: "0.1.0", announced: false, entityId: "n-1" },
    ]);
  });

  it("re-creating over a removed component records a fresh root, not a SUPERSEDES child", async () => {
    writeComponent(host, "waiting", "0.1.0", { entry: TOOLS_ENTRY, current: false });
    const graph = memoryGraph();
    const { tools, reconciler } = build(graph);
    const text = await byName(tools, "create_component").invoke(
      {
        name: "waiting",
        intent: "Do the thing.",
        need: "it needs doing",
      },
      config,
    );
    expect(text).toContain("Created waiting@0.2.0");
    expect(text).toContain("lineage: recorded (id n-1; root of its lineage)");

    const root = graph.entity("n-1");
    expect(root.title).toBe("waiting@0.2.0");
    expect(root.entity_type).toBe("component_version");
    expect(root.custom).toMatchObject({
      component: "waiting",
      version: "0.2.0",
      outcome: "candidate",
    });
    expect((root.custom.provenance as Record<string, unknown>).parent).toBeUndefined();
    // No parent entity to look up and no SUPERSEDES edge to it — the 0.1.0
    // that was removed is not this lineage's ancestor.
    expect(graph.nodes.size).toBe(1);
    expect(graph.edges).toEqual([]);
    expect(reconciler.pending()).toEqual([
      { name: "waiting", version: "0.2.0", announced: false, entityId: "n-1" },
    ]);
  });

  it("prepare creates the parent entity when it is missing and links the child to it", async () => {
    const graph = memoryGraph();
    const { tools, reconciler } = build(graph);
    const text = await prepare(tools);
    expect(text).toContain("Prepared hello@0.1.1 from hello@0.1.0");
    expect(text).toContain("lineage: recorded (id n-2; supersedes hello@0.1.0; parent entity created)");

    const parent = graph.entity("n-1");
    expect(parent.title).toBe("hello@0.1.0");
    expect(parent.entity_type).toBe("component_version");
    expect(parent.status).toBe("completed");
    expect(parent.tags).toEqual(expect.arrayContaining(["outcome:converged", "produced-by:seed"]));
    expect(parent.custom).toMatchObject({
      component: "hello",
      version: "0.1.0",
      outcome: "converged",
      provenance: { produced_by: "seed" },
    });

    const child = graph.entity("n-2");
    expect(child.title).toBe("hello@0.1.1");
    expect(child.status).toBe("active");
    expect(child.tags).toEqual(
      expect.arrayContaining([
        "component_version",
        "component:hello",
        "version:0.1.1",
        "outcome:candidate",
        "produced-by:agent-1",
      ]),
    );
    expect(child.custom).toMatchObject({
      component: "hello",
      version: "0.1.1",
      need: "say it louder",
      thread_id: THREAD,
      depth: 0,
      provenance: { produced_by: "agent-1", parent: "hello@0.1.0" },
      outcome: "candidate",
    });
    expect(graph.edges).toEqual([{ fromNodeId: "n-2", toNodeId: "n-1", type: "SUPERSEDES" }]);
    expect(reconciler.pending()).toEqual([
      { name: "hello", version: "0.1.1", announced: false, entityId: "n-2" },
    ]);
  });

  it("prepare links to an existing parent entity instead of creating one", async () => {
    const graph = memoryGraph();
    await graph.adapter.storeEntity({
      agent_id: "seed",
      user_input: "[component_version] hello@0.1.0",
      agent_output: "the seed",
      context: "component_version hello",
      metadata: {
        entity_type: "component_version",
        title: "hello@0.1.0",
        tags: ["component_version"],
        status: "completed",
        custom_metadata: { outcome: "converged" },
      },
    });
    const { tools } = build(graph);
    const text = await prepare(tools);
    expect(text).toContain("lineage: recorded (id n-2; supersedes hello@0.1.0)");
    expect(text).not.toContain("parent entity created");
    expect(graph.edges).toEqual([{ fromNodeId: "n-2", toNodeId: "n-1", type: "SUPERSEDES" }]);
  });

  it("prepare still succeeds when graph memory is unreachable, and says so", async () => {
    const graph = memoryGraph();
    const down = async () => {
      throw new Error("host: unavailable");
    };
    (graph.adapter.searchEntities as jest.Mock).mockImplementation(down);
    (graph.adapter.graphQuery as jest.Mock).mockImplementation(down);
    const { tools, reconciler } = build(graph);
    const text = await prepare(tools);
    expect(text).toContain("Prepared hello@0.1.1 from hello@0.1.0");
    expect(text).toContain("lineage: not recorded — host: unavailable");
    expect(existsSync(path.join(host, "hello", ".versions", "0.1.1", "component.json"))).toBe(true);
    expect(graph.adapter.storeEntity).not.toHaveBeenCalled();
    expect(reconciler.pending()).toEqual([]);
  });

  it("announce marks a candidate announced", async () => {
    const graph = memoryGraph();
    const { tools } = build(graph);
    await prepare(tools);
    const text = await byName(tools, "announce_component_version").invoke(
      { name: "hello", version: "0.1.1", summary: "Louder now." },
      config,
    );
    expect(text).toContain("lineage: announced (id n-2)");
    const child = graph.entity("n-2");
    expect(child.custom.provenance).toEqual({
      produced_by: "agent-1",
      parent: "hello@0.1.0",
      announced_at: NOW,
    });
    expect(child.custom.outcome).toBe("candidate");
    expect(graph.updates[0]?.properties).toMatchObject({ tags: ["announced"] });
    expect(graph.updates[0]?.modes).toMatchObject({ tags: "merge" });
  });

  it("announce settles a failed outcome with the summary as the reason, once", async () => {
    const graph = memoryGraph();
    const { tools, reconciler } = build(graph);
    await prepare(tools);
    const text = await byName(tools, "announce_component_version").invoke(
      { name: "hello", version: "0.1.1", summary: "Three rounds, still failing.", outcome: "failed" },
      config,
    );
    expect(text).toContain("lineage: settled as failed (id n-2)");
    const child = graph.entity("n-2");
    expect(child.custom).toMatchObject({
      outcome: "failed",
      reason: "Three rounds, still failing.",
      settled_at: NOW,
    });
    expect(child.status).toBe("completed");
    expect(child.tags).toContain("outcome:failed");
    expect(child.tags).not.toContain("outcome:candidate");
    expect(reconciler.pending()).toEqual([]);

    const again = await byName(tools, "announce_component_version").invoke(
      { name: "hello", version: "0.1.1", summary: "Still.", outcome: "failed" },
      config,
    );
    expect(again).toContain("lineage: already settled (id n-2)");
    expect(graph.updates).toHaveLength(1);
  });

  it("announce says when a version has no entity and carries on", async () => {
    const graph = memoryGraph();
    const { tools } = build(graph);
    writeComponent(host, "hello", "0.1.1", {
      entry: SERVICE_ENTRY,
      contract: PASSING_CONTRACT,
      manifest: {
        intent: "Say hello.",
        lineage: { producedBy: "agent-1", parent: "hello@0.1.0", need: "n" },
      },
    });
    const text = await byName(tools, "announce_component_version").invoke(
      { name: "hello", version: "0.1.1", summary: "s" },
      config,
    );
    expect(text).toContain("lineage: no entity for hello@0.1.1; nothing updated");
    expect(text).toContain("**hello@0.1.1** — s");
  });

  it("refuses a second candidate announcement for the same component from the same thread while the first is still pending", async () => {
    const graph = memoryGraph();
    const { tools } = build(graph);
    await prepare(tools, "say it louder");
    const first = await byName(tools, "announce_component_version").invoke(
      { name: "hello", version: "0.1.1", summary: "Louder now." },
      config,
    );
    expect(first).toContain("lineage: announced (id n-2)");

    await prepare(tools, "say it louder, again");
    const text = await byName(tools, "announce_component_version").invoke(
      { name: "hello", version: "0.1.2", summary: "Even louder." },
      config,
    );
    expect(text).toBe(
      "Cannot announce: hello@0.1.1 from this thread is still pending a verdict; announce once per candidate.",
    );
    // Re-announcing the same pending version is not a "second" announcement.
    const again = await byName(tools, "announce_component_version").invoke(
      { name: "hello", version: "0.1.1", summary: "Louder now, still." },
      config,
    );
    expect(again).toContain("lineage: announced (id n-2)");
  });

  it("clears the guard on a failed outcome, so a fresh candidate for the same component can be announced next", async () => {
    const graph = memoryGraph();
    const { tools } = build(graph);
    await prepare(tools, "say it louder");
    await byName(tools, "announce_component_version").invoke(
      { name: "hello", version: "0.1.1", summary: "Louder now." },
      config,
    );
    await byName(tools, "announce_component_version").invoke(
      { name: "hello", version: "0.1.1", summary: "no good", outcome: "failed" },
      config,
    );

    await prepare(tools, "say it louder, again");
    const text = await byName(tools, "announce_component_version").invoke(
      { name: "hello", version: "0.1.2", summary: "Even louder." },
      config,
    );
    expect(text).not.toMatch(/^Cannot announce/);
    expect(text).toContain("lineage: announced (id n-3)");
  });

  it("does not stamp announced when the host rejects the candidate event, and a retry is not blocked by the guard", async () => {
    const graph = memoryGraph();
    const rejected = fakeHost({ event: 500 });
    const reconciler = createLineageReconciler({
      agentId: "agent-1",
      daemonUrl: undefined,
      getAdapter: () => graph.adapter,
      discoverLocalVersions: async () => [],
    });
    const tools = createComponentTools({
      projectRoot: project,
      componentsDir: host,
      agentId: "agent-1",
      adapter: () => graph.adapter,
      reconciler,
      now: () => new Date(NOW),
      daemonUrl: "http://127.0.0.1:7700",
      daemonToken: "t",
      serverUrl: "http://127.0.0.1:2024",
      fetchImpl: rejected.fetchImpl,
    });
    await prepare(tools);

    const text = await byName(tools, "announce_component_version").invoke(
      { name: "hello", version: "0.1.1", summary: "Louder now." },
      config,
    );
    expect(text).toContain("candidate event: rejected by the host (500).");
    expect(text).not.toContain("lineage: announced");
    const child = graph.entity("n-2");
    expect(child.custom.provenance).not.toHaveProperty("announced_at");
    expect(reconciler.pending()).toEqual([
      { name: "hello", version: "0.1.1", announced: false, entityId: "n-2" },
    ]);

    // Not stamped means not guarded either: the same version can be
    // announced again without tripping the double-announce refusal.
    const retry = await byName(tools, "announce_component_version").invoke(
      { name: "hello", version: "0.1.1", summary: "Louder now, retry." },
      config,
    );
    expect(retry).toContain("candidate event: rejected by the host (500).");
    expect(retry).not.toMatch(/^Cannot announce/);
  });
});

describe("buildAnnouncementText", () => {
  it("omits the link without a thread id", () => {
    expect(
      buildAnnouncementText({ name: "hello", version: "0.1.1", summary: "s", outcome: "candidate", agentId: "a" }),
    ).toBe("**hello@0.1.1** — s");
  });

  it("carries the need and the parent so the text stands on its own", () => {
    expect(
      buildAnnouncementText({
        name: "hello",
        version: "0.1.1",
        summary: "s",
        outcome: "candidate",
        agentId: "a",
        need: "  say it louder ",
        parentVersion: "hello@0.1.0",
      }),
    ).toBe("**hello@0.1.1** — s\nNeed: say it louder · from hello@0.1.0");
  });
});
