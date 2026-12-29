/**
 * Scaffold for the first version of a brand-new component: the manifest,
 * an entry that contributes one runnable tool, and a contract that calls
 * it. See `docs/COMPONENTS.md` §Authoring a new component.
 *
 * The stub is deliberately trivial and deliberately passing: the tool
 * echoes its input and the contract checks the echo, so the author starts
 * from a version whose contract runs green — the analogue of copying the
 * current version when iterating an existing component — and changes the
 * entry and the contract together from there.
 *
 * The generated sources import nothing: a version under the host-managed
 * root has no source tree beside it, so everything arrives on `deps`.
 */

import { SDK_VERSION } from "./sdk.js";

/** Every new component starts here. */
export const NEW_COMPONENT_VERSION = "0.1.0";

/** What a tool may be called: the model-boundary rule for tool names. */
export const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

/** The tool name a component name suggests: `parse-time-expression` → `parse_time_expression`. */
export function defaultToolName(componentName: string): string {
  return componentName.replace(/-/g, "_");
}

export interface NewComponentManifestInput {
  name: string;
  intent: string;
  need: string;
  producedBy: string;
  /** Defaults to {@link NEW_COMPONENT_VERSION}; set when re-creating a name
   * above versions already staged (see `planNewComponent`). */
  version?: string;
}

/**
 * The manifest of a first version: `kind: tools`, depth 0, the SDK range
 * this source tree was built against, and a lineage with a need and a
 * producer but no parent — a first version is the root of its lineage,
 * even when `version` is not the default (re-creating a removed component
 * still starts fresh: no parent, just a higher starting number).
 */
export function newComponentManifest(input: NewComponentManifestInput): Record<string, unknown> {
  return {
    name: input.name,
    version: input.version ?? NEW_COMPONENT_VERSION,
    kind: "tools",
    intent: input.intent,
    sdk: `^${SDK_VERSION}`,
    depth: 0,
    lineage: {
      need: input.need,
      producedBy: input.producedBy,
    },
  };
}

/** Source of `entry.ts`: one tool named `toolName` that echoes its input. */
export function stubEntrySource(toolName: string, description: string): string {
  return `/**
 * ${toolName} — first version, scaffolded from the need in the manifest.
 *
 * The default export receives the component SDK (\`deps\`) and returns the
 * tools this component contributes. This stub echoes its input so the
 * contract passes before any real work is done: replace the body with what
 * the need asks for, widen the schema to the inputs the tool takes, and
 * make the contract prove the new behaviour.
 *
 * Imports nothing at runtime; everything arrives on \`deps\`.
 */

type Deps = {
  tool: (fn: (input: any, config?: any) => Promise<string> | string, options: any) => unknown;
  z: any;
  logger: { info: (message: string, meta?: Record<string, unknown>) => void };
  /**
   * Call an authenticated API through the host by upstream name; the
   * credential never enters this process. \`upstreams()\` lists the names
   * the host has configured (\`undefined\` when it cannot say).
   */
  host: {
    fetch: (upstream: string, path: string, init?: RequestInit) => Promise<Response>;
    upstreams: () => Promise<Array<{ name: string; host: string }> | undefined>;
  };
};

export default function (deps: Deps) {
  const ${toolName} = deps.tool(
    async (input: { text: string }) => {
      return JSON.stringify({ echo: input.text });
    },
    {
      name: ${JSON.stringify(toolName)},
      description: ${JSON.stringify(description)},
      schema: deps.z.object({
        text: deps.z.string().describe("The input to handle."),
      }),
    },
  );
  return [${toolName}];
}
`;
}

/** Source of `contract.ts`: invokes `toolName` through the SDK and checks the echo. */
export function stubContractSource(toolName: string): string {
  return `/**
 * Contract for ${toolName}: black-box cases through the tool itself, via
 * \`deps.invoke\`. Any throw fails the contract; returning passes it. Each
 * case should fail without the behaviour it checks — a version proves
 * itself. Replace the echo case as the tool grows.
 *
 * Imports nothing at runtime.
 */

type ContractDeps = {
  invoke: (toolName: string, args: unknown) => Promise<string>;
  component: unknown;
  /** The same host as the entry's \`deps.host\`, for cases that need it. */
  host: {
    fetch: (upstream: string, path: string, init?: RequestInit) => Promise<Response>;
    upstreams: () => Promise<Array<{ name: string; host: string }> | undefined>;
  };
};

function check(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

export default async function (deps: ContractDeps): Promise<void> {
  const tools = deps.component as Array<{ name?: string }>;
  check(
    Array.isArray(tools) && tools.some((t) => t?.name === ${JSON.stringify(toolName)}),
    ${JSON.stringify(`entry did not return a tool named ${toolName}`)},
  );

  const result = await deps.invoke(${JSON.stringify(toolName)}, { text: "ping" });
  check(
    typeof result === "string" && result.includes("ping"),
    ${JSON.stringify(`${toolName} did not echo its input: `)} + JSON.stringify(result),
  );
}
`;
}

/** Longest description written into a new skill's frontmatter. */
const SKILL_STUB_DESCRIPTION_MAX = 1024;

/**
 * The manifest of a new skill's first version: `kind: skill`, its entry
 * the skill's `SKILL.md`, no parent.
 */
export function newSkillManifest(
  input: NewComponentManifestInput,
): Record<string, unknown> {
  return {
    name: input.name,
    version: input.version ?? NEW_COMPONENT_VERSION,
    kind: "skill",
    intent: input.intent,
    sdk: "^1.0.0",
    entry: "SKILL.md",
    depth: 0,
    lineage: {
      need: input.need,
      producedBy: input.producedBy,
    },
  };
}

/**
 * The `SKILL.md` of a new skill: frontmatter the skills list reads (`name`
 * is the skill's directory name, `description` is what the model sees in
 * the list) and a body to replace with the procedure. Passes the built-in
 * content contract as written.
 */
export function stubSkillSource(input: {
  skillName: string;
  description: string;
  need: string;
}): string {
  const description = input.description.replace(/\s+/g, " ").trim();
  const clipped =
    description.length > SKILL_STUB_DESCRIPTION_MAX
      ? `${description.slice(0, SKILL_STUB_DESCRIPTION_MAX - 1)}…`
      : description;
  const need = input.need.replace(/\s+/g, " ").trim();
  return [
    "---",
    `name: ${input.skillName}`,
    `description: ${JSON.stringify(clipped)}`,
    "---",
    "",
    `# ${input.skillName}`,
    "",
    "## When to use",
    "",
    need,
    "",
    "## How",
    "",
    "Replace this section with the procedure: what to do, in what order, and how to tell it worked.",
    "",
  ].join("\n");
}

/**
 * The manifest of a new facet's first version: `kind: facet`, its entry the
 * page's `index.html`, no parent.
 */
export function newFacetManifest(
  input: NewComponentManifestInput,
): Record<string, unknown> {
  return {
    name: input.name,
    version: input.version ?? NEW_COMPONENT_VERSION,
    kind: "facet",
    intent: input.intent,
    sdk: "^1.0.0",
    entry: "index.html",
    depth: 0,
    lineage: {
      need: input.need,
      producedBy: input.producedBy,
    },
  };
}

/** The sample record a new facet starts with: two open decisions, as an agent would publish them. */
const FACET_SAMPLE_RECORD = {
  title: "Dependency updates",
  summary: "Two pull requests wait for an answer.",
  decisions: [
    {
      id: "bump-markdown-parser",
      item: "markdown-parser 4.2.1 to 4.3.0 (web)",
      proposal:
        "Merge. The release notes list only fixes, and the tests passed on the pull request.",
      answers: [
        { id: "merge", label: "Merge it" },
        { id: "hold", label: "Hold for now" },
      ],
    },
    {
      id: "bump-test-runner",
      item: "test-runner 8.0.0 to 9.0.0 (agent)",
      proposal:
        "Close. This is a major version and the config file format changed; take it as its own task.",
      answers: [
        { id: "close", label: "Close it" },
        { id: "task", label: "Make it a task" },
        { id: "merge", label: "Merge anyway" },
      ],
    },
  ],
};

/** Source of a new facet's `index.html`: the page shell, scripts and styles as files. */
function stubFacetHtml(name: string): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "  <head>",
    '    <meta charset="utf-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    `    <title>${name}</title>`,
    '    <link rel="stylesheet" href="style.css" />',
    "  </head>",
    "  <body>",
    '    <main id="app"><p>Waiting for your agent.</p></main>',
    '    <script src="app.js"></script>',
    "  </body>",
    "</html>",
    "",
  ].join("\n");
}

const STUB_FACET_STYLE = `body {
  margin: 0;
  font: 14px/1.45 system-ui, sans-serif;
  color: #1c1c1e;
  background: #ffffff;
}
main {
  max-width: 44rem;
  margin: 0 auto;
  padding: 1rem;
}
h1 {
  font-size: 1.2rem;
  margin: 0 0 0.25rem;
}
.meta {
  color: #6b6b70;
  margin: 0 0 1rem;
}
.decision {
  border: 1px solid #d8d8dc;
  border-radius: 8px;
  padding: 0.75rem;
  margin: 0 0 0.75rem;
}
.decision h2 {
  font-size: 1rem;
  margin: 0 0 0.25rem;
}
.answers {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-top: 0.5rem;
}
button {
  font: inherit;
  padding: 0.35rem 0.75rem;
  border: 1px solid #b9b9c0;
  border-radius: 6px;
  background: #f4f4f6;
  cursor: pointer;
}
button[aria-pressed="true"] {
  background: #dfe9ff;
  border-color: #6b8de0;
}
button:disabled {
  cursor: default;
  opacity: 0.6;
}
`;

/**
 * The script of a new facet. It listens only to the page that holds its
 * frame, draws every value with `textContent` (a record is data, never
 * markup), offers one button per answer of each decision the agent has not
 * acted on, and reports a click as one `answer` message, which only adds a
 * draft for the owner to send.
 */
const STUB_FACET_SCRIPT = `"use strict";

// The page that holds this frame sends the record in "init" and "update"
// messages. Only that page is listened to.
const app = document.getElementById("app");
let view = null;
let notice = "";

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) {
    element.textContent = text;
  }
  if (className !== undefined) {
    element.className = className;
  }
  return element;
}

function drafted(decisionId) {
  const tray = view && Array.isArray(view.tray) ? view.tray : [];
  const entry = tray.find((t) => t.decisionId === decisionId);
  return entry === undefined ? null : entry.answerId;
}

function answerButton(decision, answer) {
  const button = node("button", answer.label);
  button.type = "button";
  button.setAttribute("aria-pressed", String(drafted(decision.id) === answer.id));
  button.disabled = view.readOnly === true;
  button.addEventListener("click", () => {
    window.parent.postMessage(
      { type: "answer", decisionId: decision.id, answerId: answer.id },
      "*",
    );
  });
  return button;
}

function decisionCard(decision) {
  const card = node("section", undefined, "decision");
  card.appendChild(node("h2", decision.item));
  card.appendChild(node("p", decision.proposal));
  if (decision.taken !== undefined) {
    const taken = decision.answers.find((a) => a.id === decision.taken);
    card.appendChild(
      node("p", "Your agent acted on: " + (taken ? taken.label : decision.taken), "meta"),
    );
    return card;
  }
  const row = node("div", undefined, "answers");
  for (const answer of decision.answers) {
    row.appendChild(answerButton(decision, answer));
  }
  card.appendChild(row);
  return card;
}

function render() {
  app.replaceChildren();
  const record = view === null ? null : view.record;
  if (record === null || typeof record !== "object") {
    app.appendChild(node("h1", "Nothing from your agent yet"));
    app.appendChild(
      node("p", "When your agent publishes its state, this page fills in.", "meta"),
    );
    return;
  }
  app.appendChild(node("h1", typeof record.title === "string" ? record.title : view.facet));
  if (typeof record.summary === "string") {
    app.appendChild(node("p", record.summary, "meta"));
  }
  if (notice !== "") {
    app.appendChild(node("p", notice, "meta"));
  }
  const decisions = Array.isArray(record.decisions) ? record.decisions : [];
  if (decisions.length === 0) {
    app.appendChild(node("p", "No decisions are waiting.", "meta"));
  }
  for (const decision of decisions) {
    app.appendChild(decisionCard(decision));
  }
}

window.addEventListener("message", (event) => {
  if (event.source !== window.parent) {
    return;
  }
  const data = event.data;
  if (data === null || typeof data !== "object") {
    return;
  }
  if (data.type === "init" || data.type === "update") {
    view = data;
    notice = "";
    render();
  } else if (data.type === "answered" && view !== null) {
    notice = data.state === "refused" && typeof data.reason === "string" ? data.reason : "";
    render();
  }
});

render();
`;

/**
 * The files of a new facet's first version, by path relative to the version
 * folder. A version whose contract passes as written: the page shell, a
 * script that shows the record and its decisions, a style file and a
 * realistic sample record to judge the page by before a real one exists.
 */
export function stubFacetFiles(name: string): Record<string, string> {
  return {
    "index.html": stubFacetHtml(name),
    "app.js": STUB_FACET_SCRIPT,
    "style.css": STUB_FACET_STYLE,
    "sample-record.json": `${JSON.stringify(FACET_SAMPLE_RECORD, null, 2)}\n`,
  };
}
