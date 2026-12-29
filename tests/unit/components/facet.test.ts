/**
 * The facet kind: its name rule, the built-in contract (each refusal), the
 * scaffold, writing and copying a version of several files, and that a
 * facet is never loaded into the agent nor served as a skill.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  planComponentVersion,
  planNewComponent,
} from "../../../src/components/authoring.js";
import {
  SEED_BASELINE_FILE,
  hasSeedContent,
  listSeedContent,
  parseContentComponentName,
  seedContentPath,
  versionContentSource,
} from "../../../src/components/content.js";
import {
  CONTENT_CONTRACT_REVISION,
  checkContent,
} from "../../../src/components/content-contract.js";
import {
  FACET_ALLOWED_EXTENSIONS,
  FACET_CONTENT_TYPES,
  FACET_CONTRACT_LABEL,
  FACET_CONTRACT_REVISION,
  FACET_MAX_FILES,
  FACET_MAX_TOTAL_BYTES,
  checkFacet,
} from "../../../src/components/facet-contract.js";
import { runComponentContract } from "../../../src/components/contract.js";
import { listServedSkills } from "../../../src/components/content-serving.js";
import { loadComponents } from "../../../src/components/loader.js";
import { buildInternals } from "../../../src/components/sdk.js";
import {
  COMPONENT_KINDS,
  CONTENT_ENTRY_FILES,
  CONTENT_KINDS,
  CONTENT_NAME_PREFIXES,
  FACET_NAME_PATTERN,
  parseComponentManifest,
} from "../../../src/components/manifest.js";
import { stubFacetFiles } from "../../../src/components/scaffold.js";
import { logger } from "../../../src/utils/logger.js";
import { makeRoot, removeRoot } from "./fixtures.js";
import { writeContentVersion } from "./content-fixtures.js";

const PAGE = `<!doctype html><html><body><script src="app.js"></script></body></html>\n`;

/** Write a facet version under `root` and return its source. */
function facet(
  root: string,
  files: Record<string, string>,
  base = "demo",
  version = "0.1.0",
) {
  const dir = writeContentVersion(root, "facet", base, version, { files });
  return versionContentSource("facet", base, version, dir);
}

describe("the facet kind", () => {
  it("is a content kind with its own entry file and prefix", () => {
    expect(COMPONENT_KINDS).toContain("facet");
    expect(CONTENT_KINDS).toContain("facet");
    expect(CONTENT_ENTRY_FILES.facet).toBe("index.html");
    expect(CONTENT_NAME_PREFIXES.facet).toBe("facet-");
  });

  it.each(["facet-a", "facet-pr-triage", "facet-" + "a".repeat(40)])(
    "accepts the name %s",
    (name) => {
      expect(FACET_NAME_PATTERN.test(name)).toBe(true);
      expect(parseContentComponentName(name)).toEqual({
        kind: "facet",
        base: name.slice("facet-".length),
      });
    },
  );

  it.each(["facet-", "facet-Upper", "facet-a_b", "facet-" + "a".repeat(41)])(
    "refuses the name %s",
    (name) => {
      expect(FACET_NAME_PATTERN.test(name)).toBe(false);
      expect(parseContentComponentName(name)).toBeNull();
    },
  );

  it("has no in-place seed", () => {
    expect(seedContentPath("facet", "demo", "/seed")).toBe(
      path.join("/seed", "facets", "demo"),
    );
    expect(hasSeedContent("facet", "demo", "/seed")).toBe(false);
    expect(listSeedContent("facet", "/seed")).toEqual([]);
  });

  it("holds the allowed types and their content types", () => {
    expect([...FACET_ALLOWED_EXTENSIONS].sort()).toEqual(
      ["css", "html", "js", "json", "mjs", "svg"].sort(),
    );
    expect(FACET_CONTENT_TYPES.html).toMatch(/^text\/html/);
  });

  it("refuses a manifest whose name is not a facet name", () => {
    const manifest = {
      name: "facet-Bad",
      version: "0.1.0",
      kind: "facet",
      intent: "x",
      sdk: "^1.0.0",
      entry: "index.html",
      lineage: { producedBy: "test" },
    };
    const result = parseComponentManifest(manifest, { dirName: "facet-Bad" });
    expect(result.ok).toBe(false);
  });
});

describe("the facet contract", () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot("facet-contract-");
  });
  afterEach(() => removeRoot(root));

  const problems = (files: Record<string, string>, base = "demo") =>
    checkFacet(facet(root, files, base));

  it("passes a plain page with a script and a style", () => {
    expect(
      problems({
        "index.html": `<link rel="stylesheet" href="style.css"><script src="app.js"></script>`,
        "app.js": "console.log(1);\n",
        "style.css": "body { background: url(img/a.svg); }\n",
        "img/a.svg": `<svg xmlns="http://www.w3.org/2000/svg"></svg>`,
      }),
    ).toEqual([]);
  });

  it("refuses a name that is not a facet name", () => {
    const source = facet(root, { "index.html": PAGE });
    const out = checkFacet({ ...source, name: "facet-Bad_name" });
    expect(out.join("\n")).toMatch(/facet-Bad_name/);
  });

  it("refuses a version with no index.html", () => {
    const out = problems({ "app.js": "1;" });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/index\.html/);
  });

  it("refuses more than the file limit", () => {
    const files: Record<string, string> = { "index.html": PAGE };
    for (let i = 0; i < FACET_MAX_FILES; i += 1) files[`f${i}.json`] = "{}";
    const out = problems(files);
    expect(out.join("\n")).toMatch(new RegExp(`at most ${FACET_MAX_FILES}`));
  });

  it("refuses a version over the size limit and names the largest file", () => {
    const out = problems({
      "index.html": PAGE,
      "big.json": JSON.stringify({ x: "a".repeat(FACET_MAX_TOTAL_BYTES) }),
    });
    expect(out.join("\n")).toMatch(/big\.json/);
    expect(out.join("\n")).toMatch(/2097152|2 MiB|too (large|big)|over/i);
  });

  it("refuses a file type that is not allowed", () => {
    const out = problems({ "index.html": PAGE, "logo.png": "x" });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/logo\.png/);
  });

  it("passes an upper-case extension", () => {
    expect(
      problems({ "index.html": PAGE, "app.JS": "1;", "STYLE.CSS": "a{}" }),
    ).toEqual([]);
  });

  it("still refuses a .txt file in any letter case", () => {
    for (const [base, name] of [
      ["lower", "notes.txt"],
      ["upper", "NOTES.TXT"],
    ]) {
      const out = problems({ "index.html": PAGE, [name]: "x" }, base);
      expect(out).toHaveLength(1);
      expect(out[0]).toContain(name);
    }
  });

  it("refuses a NUL byte", () => {
    const out = problems({ "index.html": PAGE, "data.json": "{\u0000}" });
    expect(out.join("\n")).toMatch(/data\.json.*NUL/);
  });

  it("refuses bytes that are not UTF-8", () => {
    const source = facet(root, { "index.html": PAGE });
    writeFileSync(path.join(source.dir, "bad.json"), Buffer.from([0xff, 0xfe, 0x41]));
    const out = checkFacet(
      versionContentSource("facet", "demo", "0.1.0", source.dir),
    );
    expect(out.join("\n")).toMatch(/bad\.json.*UTF-8/);
  });

  it("refuses a hidden file", () => {
    const out = problems({ "index.html": PAGE, ".secret.json": "{}" });
    expect(out.join("\n")).toMatch(/\.secret\.json/);
  });

  it("refuses a hidden folder", () => {
    const out = problems({ "index.html": PAGE, ".cache/a.json": "{}" });
    expect(out.join("\n")).toMatch(/\.cache/);
  });

  it("refuses a path with more than eight segments", () => {
    const out = problems({
      "index.html": PAGE,
      "a/b/c/d/e/f/g/h/i.json": "{}",
    });
    expect(out.join("\n")).toMatch(/a\/b\/c\/d\/e\/f\/g\/h\/i\.json/);
  });

  it("refuses a path over the length limit", () => {
    const rel = `${"d".repeat(60)}/${"e".repeat(60)}/${"f".repeat(60)}/${"g".repeat(30)}.json`;
    const out = problems({ "index.html": PAGE, [rel]: "{}" });
    expect(out.join("\n")).toMatch(/200/);
  });

  it("refuses a segment with a space", () => {
    const out = problems({ "index.html": PAGE, "my file.json": "{}" });
    expect(out.join("\n")).toMatch(/my file\.json/);
  });

  it("refuses a symbolic link", () => {
    const source = facet(root, { "index.html": PAGE, "real.json": "{}" });
    symlinkSync("real.json", path.join(source.dir, "link.json"));
    const out = checkFacet(
      versionContentSource("facet", "demo", "0.1.0", source.dir),
    );
    expect(out.join("\n")).toMatch(/link\.json/);
  });

  describe("paths", () => {
    const withPaths = (rels: string[]) => {
      const source = facet(root, { "index.html": PAGE });
      return {
        ...source,
        files: [
          ...source.files,
          ...rels.map((rel) => ({
            rel,
            abs: path.join(source.dir, "does-not-exist"),
            symlink: false,
          })),
        ],
      };
    };

    it.each([
      ["a .. segment", "../outside.js"],
      ["a .. segment in the middle", "a/../b.js"],
      ["an absolute path", "/etc/passwd.json"],
      ["a backslash path", "a\\b.js"],
      ["a backslash .. path", "..\\b.js"],
      ["a Windows drive path", "C:\\x.js"],
    ])("refuses %s", (_label, rel) => {
      const out = checkFacet(withPaths([rel]));
      expect(out.length).toBeGreaterThan(0);
      expect(out.join("\n")).toContain(rel);
    });
  });

  it("has its own contract label and revision, and the content contract stays at 1", () => {
    expect(FACET_CONTRACT_LABEL).toBe("(built-in facet contract)");
    expect(FACET_CONTRACT_REVISION).toBe("1");
    expect(CONTENT_CONTRACT_REVISION).toBe("1");
  });

  describe("markup", () => {
    it("refuses a CSS @import in a stylesheet, a style block and a style attribute", () => {
      for (const files of [
        { "index.html": PAGE, "style.css": `@import "other.css";` },
        { "index.html": PAGE, "style.css": `@IMPORT url(other.css);` },
        { "index.html": `<style>@import 'other.css';</style>` },
        { "index.html": `<p style="@import 'x.css'">x</p>` },
      ]) {
        expect(problems(files).join("\n")).toMatch(/@import/);
      }
    });

    it("decodes character references before it judges an address", () => {
      for (const html of [
        `<a href="&#106;avascript:alert(1)">x</a>`,
        `<a href="javascript&colon;alert(1)">x</a>`,
        `<img src="https&colon;&sol;&sol;example.com/a.png">`,
        `<img src="&#x68;ttps://example.com/a.png">`,
        `<img src="&sol;&sol;example.com/a.png">`,
        `<p style="background:url(&quot;https://example.com/a.png&quot;)">x</p>`,
        `<p style="background:url(https&colon;//example.com/a.png)">x</p>`,
      ]) {
        expect(problems({ "index.html": html }).length).toBeGreaterThan(0);
      }
    });

    it("decodes character references in an attribute name before the on... check", () => {
      const out = problems({ "index.html": `<p &#111;nclick="go()">x</p>` });
      expect(out.join("\n")).toMatch(/onclick/);
    });

    it("ends a comment at --!> and does not hide markup after it", () => {
      const out = problems({
        "index.html": `<!-- note --!><button onclick="go()">x</button>`,
      });
      expect(out.join("\n")).toMatch(/onclick/);
    });

    it("ends a comment at <!--> and <!--->", () => {
      for (const open of ["<!-->", "<!--->"]) {
        const out = problems({
          "index.html": `${open}<button onclick="go()">x</button>`,
        });
        expect(out.join("\n")).toMatch(/onclick/);
      }
    });

    it("still ignores markup inside a real comment", () => {
      expect(
        problems({ "index.html": `<!-- <button onclick="go()">x</button> -->` }),
      ).toEqual([]);
    });

    it("refuses an inline script", () => {
      const out = problems({ "index.html": `<script>alert(1)</script>` });
      expect(out.join("\n")).toMatch(/index\.html.*script/i);
    });

    it("refuses a script with a src and a body", () => {
      const out = problems({
        "index.html": `<script src="app.js">alert(1)</script>`,
        "app.js": "1;",
      });
      expect(out.join("\n")).toMatch(/index\.html.*script/i);
    });

    it("refuses an on... attribute in html", () => {
      const out = problems({ "index.html": `<button onclick="go()">x</button>` });
      expect(out.join("\n")).toMatch(/index\.html.*onclick/);
    });

    it("refuses an on... attribute in svg", () => {
      const out = problems({
        "index.html": PAGE,
        "a.svg": `<svg xmlns="http://www.w3.org/2000/svg" onload="x()"></svg>`,
      });
      expect(out.join("\n")).toMatch(/a\.svg.*onload/);
    });

    it("refuses a javascript: address", () => {
      const out = problems({ "index.html": `<a href="javascript:void(0)">x</a>` });
      expect(out.join("\n")).toMatch(/index\.html.*javascript/i);
    });

    it("refuses a javascript: address hidden by case and spacing", () => {
      const out = problems({
        "index.html": `<a href=" JaVa\tScRiPt:alert(1)">x</a>`,
      });
      expect(out.join("\n")).toMatch(/index\.html.*javascript/i);
    });

    it.each([
      ["a src", `<img src="https://example.com/a.png">`],
      ["a src with http", `<img src="http://example.com/a.png">`],
      ["a protocol-relative src", `<script src="//example.com/a.js"></script>`],
      ["an href", `<a href="https://example.com">x</a>`],
      ["a link href", `<link rel="stylesheet" href="https://example.com/a.css">`],
    ])("refuses an outside address in %s", (_label, html) => {
      const out = problems({ "index.html": html });
      expect(out.join("\n")).toMatch(/index\.html/);
      expect(out.length).toBeGreaterThan(0);
    });

    it("refuses an outside address in an xlink:href", () => {
      const out = problems({
        "index.html": PAGE,
        "a.svg": `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="https://example.com/s.svg#a"/></svg>`,
      });
      expect(out.join("\n")).toMatch(/a\.svg/);
    });

    it("refuses an outside address in a css url()", () => {
      const out = problems({
        "index.html": PAGE,
        "style.css": `body { background: url("https://example.com/a.png"); }`,
      });
      expect(out.join("\n")).toMatch(/style\.css/);
    });

    it("refuses an outside address in a style block", () => {
      const out = problems({
        "index.html": `<style>a { background: url(//example.com/a.png) }</style>`,
      });
      expect(out.join("\n")).toMatch(/index\.html/);
    });

    it("lets a page link to its own files and anchors", () => {
      expect(
        problems({
          "index.html": `<a href="#top">x</a><a href="other.html">y</a><img src="img/a.svg">`,
          "other.html": "<p>hi</p>",
          "img/a.svg": `<svg xmlns="http://www.w3.org/2000/svg"></svg>`,
        }),
      ).toEqual([]);
    });
  });

  it("is what checkContent runs for a facet", () => {
    const source = facet(root, { "app.js": "1;" });
    expect(checkContent(source)).toEqual(checkFacet(source));
    expect(checkContent(source).length).toBeGreaterThan(0);
  });
});

describe("the facet scaffold", () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot("facet-scaffold-");
  });
  afterEach(() => removeRoot(root));

  const stub = () => stubFacetFiles("facet-demo");

  it("writes the page, its script, a style and a sample record", () => {
    expect(Object.keys(stub()).sort()).toEqual(
      ["app.js", "index.html", "sample-record.json", "style.css"].sort(),
    );
  });

  it("passes the facet contract as written", () => {
    expect(checkFacet(facet(root, stub()))).toEqual([]);
  });

  it("ignores messages from anywhere but the parent, and answers to it", () => {
    const js = stub()["app.js"];
    expect(js).toMatch(/event\.source\s*!==\s*window\.parent/);
    expect(js).toMatch(/"init"/);
    expect(js).toMatch(/"update"/);
    expect(js).toMatch(/postMessage\(/);
    expect(js).toMatch(/type:\s*"answer"/);
    expect(js).not.toMatch(/innerHTML/);
    expect(js).toMatch(/textContent/);
  });

  it("carries a sample record that meets the record rules", () => {
    const record = JSON.parse(stub()["sample-record.json"]) as {
      decisions: Array<{
        id: string;
        item: string;
        proposal: string;
        answers: Array<{ id: string; label: string }>;
        taken?: string;
      }>;
    };
    expect(record.decisions).toHaveLength(2);
    const seen = new Set<string>();
    for (const d of record.decisions) {
      expect(d.id).toMatch(/^[a-z0-9-]{1,64}$/);
      expect(seen.has(d.id)).toBe(false);
      seen.add(d.id);
      expect(d.item.length).toBeLessThanOrEqual(120);
      expect(d.proposal.length).toBeLessThanOrEqual(280);
      expect(d.answers.length).toBeGreaterThanOrEqual(2);
      expect(d.answers.length).toBeLessThanOrEqual(3);
      const ids = new Set(d.answers.map((a) => a.id));
      expect(ids.size).toBe(d.answers.length);
      for (const a of d.answers) {
        expect(a.id).toMatch(/^[a-z0-9-]{1,32}$/);
        expect(a.label.length).toBeLessThanOrEqual(40);
      }
      if (d.taken !== undefined) expect(ids.has(d.taken)).toBe(true);
    }
    expect(JSON.stringify(record)).not.toMatch(/[\u0000-\u001f]/);
  });
});

describe("authoring a facet", () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot("facet-author-");
  });
  afterEach(() => removeRoot(root));

  const create = (name: string, kind: "tools" | "skill" | "facet" = "facet") =>
    planNewComponent({
      name,
      roots: [root],
      authoringRoot: root,
      intent: "Shows pull requests.",
      need: "see them",
      producedBy: "agent-1",
      kind,
    });

  it("creates a facet whole, with subfolders written, and it passes", () => {
    const result = create("facet-prs");
    if (!result.ok) throw new Error(result.reason);
    const { plan } = result;
    expect(plan.kind).toBe("facet");
    expect(plan.files).toEqual(
      ["app.js", "index.html", "sample-record.json", "style.css"].sort(),
    );
    const names = readdirSync(plan.versionDir).sort();
    expect(names).toEqual(["app.js", "component.json", "index.html", "sample-record.json", "style.css"]);
    expect(existsSync(path.join(plan.versionDir, SEED_BASELINE_FILE))).toBe(false);
    expect(existsSync(path.join(plan.componentDir, "current"))).toBe(false);
    const manifest = JSON.parse(readFileSync(plan.manifestPath, "utf-8"));
    expect(manifest).toMatchObject({ kind: "facet", entry: "index.html" });
    const source = versionContentSource("facet", "prs", plan.version, plan.versionDir);
    expect(checkContent(source)).toEqual([]);
  });

  it("refuses a facet without the facet- prefix", () => {
    const result = create("prs");
    expect(result.ok).toBe(false);
  });

  it("refuses a tool or skill whose name is a facet name", () => {
    expect(create("facet-prs", "tools").ok).toBe(false);
    expect(create("facet-prs", "skill").ok).toBe(false);
  });

  it("copies every file and folder into the next version, and writes no baseline", () => {
    const first = create("facet-prs");
    if (!first.ok) throw new Error(first.reason);
    mkdirSync(path.join(first.plan.versionDir, "lib", "deep"), { recursive: true });
    writeFileSync(path.join(first.plan.versionDir, "lib", "deep", "util.mjs"), "export const a = 1;\n");
    writeFileSync(path.join(first.plan.versionDir, "lib", "extra.json"), "{}");
    symlinkSync(
      path.join(".versions", first.plan.version),
      path.join(first.plan.componentDir, "current"),
      "dir",
    );
    const next = planComponentVersion({
      name: "facet-prs",
      roots: [root],
      authoringRoot: root,
      need: "make it better",
      producedBy: "agent-1",
    });
    if (!next.ok) throw new Error(next.reason);
    const copied = readdirSync(next.plan.versionDir).sort();
    expect(copied).toEqual([
      "app.js",
      "component.json",
      "index.html",
      "lib",
      "sample-record.json",
      "style.css",
    ]);
    expect(
      readFileSync(path.join(next.plan.versionDir, "lib", "deep", "util.mjs"), "utf-8"),
    ).toBe("export const a = 1;\n");
    expect(existsSync(path.join(next.plan.versionDir, SEED_BASELINE_FILE))).toBe(false);
    const manifest = JSON.parse(readFileSync(next.plan.manifestPath, "utf-8"));
    expect(manifest.lineage.parent).toBe(`facet-prs@${first.plan.version}`);
  });

  it("names an unknown facet as a facet", () => {
    const result = planComponentVersion({
      name: "facet-absent",
      roots: [root],
      authoringRoot: root,
      need: "x",
      producedBy: "agent-1",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/facet/);
  });

  it("runs the contract on a version, reporting the built-in facet contract", async () => {
    const first = create("facet-prs");
    if (!first.ok) throw new Error(first.reason);
    const ok = await runComponentContract("facet-prs", {
      contentRoots: [root],
      version: first.plan.version,
    });
    expect(ok.ok).toBe(true);
    expect(ok.loaded?.contract.file).toBe(FACET_CONTRACT_LABEL);
    expect(first.plan.contractPath).toBe(FACET_CONTRACT_LABEL);
    writeFileSync(path.join(first.plan.versionDir, "index.html"), "<script>1</script>");
    const bad = await runComponentContract("facet-prs", {
      contentRoots: [root],
      version: first.plan.version,
    });
    expect(bad.ok).toBe(false);
  });
});

describe("a facet is not loaded into the agent", () => {
  let root: string;
  let debug: jest.SpiedFunction<typeof logger.debug>;
  beforeEach(() => {
    root = makeRoot("facet-load-");
    debug = jest.spyOn(logger, "debug").mockImplementation(() => undefined);
  });
  afterEach(() => {
    debug.mockRestore();
    removeRoot(root);
  });

  it("is neither imported nor registered nor reported skipped", async () => {
    writeContentVersion(root, "facet", "demo", "0.1.0", {
      files: stubFacetFiles("facet-demo"),
      current: true,
    });
    const importModule = jest.fn(async () => ({}));
    const result = await loadComponents({
      roots: [root],
      config: { agentId: "a", agentName: "A", projectRoot: "/tmp/project" },
      internals: buildInternals(),
      knownMiddlewareNames: new Set<string>(),
      importModule,
    });
    expect(importModule).not.toHaveBeenCalled();
    expect(result.components).toEqual([]);
    expect(result.tools).toEqual([]);
    expect(result.skipped).toEqual([]);
  });

  it("is not listed among the served skills", () => {
    writeContentVersion(root, "facet", "demo", "0.1.0", {
      files: stubFacetFiles("facet-demo"),
      current: true,
    });
    const skillsDir = path.join(makeRoot("facet-skills-"), "skills");
    mkdirSync(skillsDir, { recursive: true });
    expect(listServedSkills(skillsDir, { roots: () => [root] })).toEqual([]);
    removeRoot(path.dirname(skillsDir));
  });
});
