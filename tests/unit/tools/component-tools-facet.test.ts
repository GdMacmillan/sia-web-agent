/**
 * The component tools over facets: `create_component` with kind "facet"
 * writes the whole page, `describe_component` reads it, and the contract
 * runner judges it with the built-in facet contract.
 */
import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createComponentTools } from "../../../src/tools/component-tools.js";
import { _resetComponentsForTests } from "../../../src/components/registry.js";
import { _resetContentWarningsForTests } from "../../../src/components/content.js";
import { resetConfig } from "../../../src/config/loader.js";
import { clearAllowedPathRoots } from "../../../src/utils/path-utils.js";
import {
  PASSING_CONTRACT,
  SERVICE_ENTRY,
  makeRoot,
  plainImport,
  removeRoot,
  writeComponent,
} from "../components/fixtures.js";

const config = {
  configurable: { thread_id: "55555555-5555-4555-8555-555555555555" },
};

describe("component tools: facets", () => {
  let project: string;
  let host: string;

  beforeEach(() => {
    _resetContentWarningsForTests();
    project = makeRoot("project-");
    const seed = path.join(project, "components");
    mkdirSync(seed);
    host = path.join(makeRoot("host-"), "components");
    mkdirSync(host);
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

  const tools = () => createComponentTools({
    projectRoot: project,
    componentsDir: host,
    agentId: "agent-1",
    env: {},
    contract: { importModule: plainImport },
  });
  const byName = (list: ReturnType<typeof tools>, name: string) => {
    const t = list.find((x) => x.name === name);
    if (t === undefined) throw new Error(`no tool ${name}`);
    return t;
  };

  it("creates a facet with all of its files", async () => {
    const list = tools();
    const text = await byName(list, "create_component").invoke(
      {
        name: "facet-prs",
        kind: "facet",
        intent: "Show the open pull requests.",
        need: "see them in one place",
      },
      config,
    );
    expect(text).toContain("facet-prs");
    expect(text).toContain("index.html");
    expect(text).toContain("app.js");
    const dir = path.join(host, "facet-prs", ".versions", "0.1.0");
    for (const f of ["index.html", "app.js", "style.css", "sample-record.json", "component.json"]) {
      expect(existsSync(path.join(dir, f))).toBe(true);
    }
    expect(existsSync(path.join(host, "facet-prs", "current"))).toBe(false);
  });

  it("describes a created facet by the facet contract", async () => {
    const list = tools();
    await byName(list, "create_component").invoke(
      { name: "facet-prs", kind: "facet", intent: "Show PRs.", need: "see them" },
      config,
    );
    const text = await byName(list, "describe_component").invoke({ name: "facet-prs" });
    expect(text).toContain("facet-prs");
    expect(text).toMatch(/facet/i);
  });

  it("refuses a facet named without the prefix", async () => {
    const text = await byName(tools(), "create_component").invoke(
      { name: "prs", kind: "facet", intent: "Show PRs.", need: "see them" },
      config,
    );
    expect(text).toMatch(/facet-/);
    expect(existsSync(path.join(host, "prs"))).toBe(false);
  });

  it("reports a failing contract with the file named", async () => {
    const list = tools();
    await byName(list, "create_component").invoke(
      { name: "facet-prs", kind: "facet", intent: "Show PRs.", need: "see them" },
      config,
    );
    writeFileSync(
      path.join(host, "facet-prs", ".versions", "0.1.0", "index.html"),
      `<button onclick="x()">x</button>`,
    );
    const text = await byName(list, "run_component_contract").invoke(
      { name: "facet-prs", version: "0.1.0" },
      config,
    );
    expect(text).toMatch(/index\.html/);
    expect(text).toMatch(/onclick/);
  });
});
