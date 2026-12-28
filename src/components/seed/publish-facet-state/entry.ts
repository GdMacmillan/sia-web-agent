/**
 * publish-facet-state — the `publish_facet_state` tool as a component.
 *
 * A Facet is a small page the agent builds for its owner. The page shows a
 * record the agent publishes on purpose: a short JSON object whose
 * `decisions` list holds the questions the owner can answer with one click.
 * Publishing writes nothing anywhere: the record is the call's own
 * arguments, and the page reads it from the conversation.
 *
 * The tool refuses a record the page would refuse, so the agent hears about
 * a problem at once instead of the owner seeing an empty page. The limits
 * and the order of the checks match the page's. A refusal is a plain string
 * result, never a throw.
 *
 *   Published to <facet> (<n> decision(s), <k> KB)     KB rounded up
 *   Not published: <reason>
 *
 * A task (a sub-agent) cannot publish: its work is summarized to the main
 * agent, which publishes. The tool detects a task from the namespace of the
 * run it is called in.
 *
 * Imports nothing at runtime. Everything arrives on `deps`
 * (see `docs/COMPONENTS.md` §5).
 */

import type { ComponentDeps } from "../../../../src/components/sdk.js";

const NAME_RE = /^facet-[a-z0-9-]{1,40}$/;
const MAX_BYTES = 48 * 1024;
const MAX_DECISIONS = 20;
const DECISION_ID_RE = /^[a-z0-9-]{1,64}$/;
const ANSWER_ID_RE = /^[a-z0-9-]{1,32}$/;
const ITEM_MAX = 120;
const PROPOSAL_MAX = 280;
const LABEL_MAX = 40;
// Line breaks, control characters and the marks that reorder text: C0, DEL,
// C1, U+2028, U+2029, U+061C, U+200E, U+200F, U+202A-U+202E, U+2066-U+2069.
// eslint-disable-next-line no-control-regex
const REFUSED_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

type Check =
  { ok: true; record: Record<string, unknown> } | { ok: false; reason: string };

const fail = (reason: string): Check => ({ ok: false, reason });

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textProblem(what: string, value: unknown, max: number): string | null {
  if (typeof value !== "string" || value.trim() === "") {
    return `${what} must be some text.`;
  }
  if (value.length > max) {
    return `${what} is ${value.length} characters; the most is ${max}.`;
  }
  if (REFUSED_CHAR_RE.test(value)) {
    return `${what} has a line break, control character or text-direction mark.`;
  }
  return null;
}

function decisionProblem(
  value: unknown,
  index: number,
  seen: Set<string>,
): string | null {
  const where = `Decision ${index + 1}`;
  if (!isPlainObject(value)) return `${where} is not an object.`;
  const { id, item, proposal, answers, taken } = value;
  if (typeof id !== "string" || !DECISION_ID_RE.test(id)) {
    return `${where} has an id that is not 1 to 64 lowercase letters, digits or hyphens.`;
  }
  if (seen.has(id)) return `Two decisions share the id "${id}".`;
  seen.add(id);
  const named = `Decision "${id}"`;
  const itemIssue = textProblem(`${named}'s item`, item, ITEM_MAX);
  if (itemIssue) return itemIssue;
  const proposalIssue = textProblem(
    `${named}'s proposal`,
    proposal,
    PROPOSAL_MAX,
  );
  if (proposalIssue) return proposalIssue;
  if (!Array.isArray(answers) || answers.length < 2 || answers.length > 3) {
    const have = Array.isArray(answers)
      ? answers.length === 1
        ? "1 answer"
        : `${answers.length} answers`
      : "no answers";
    return `${named} has ${have}; it needs 2 or 3.`;
  }
  const answerIds = new Set<string>();
  for (const answer of answers as unknown[]) {
    if (!isPlainObject(answer)) {
      return `${named} has an answer that is not an object.`;
    }
    const answerId = answer.id;
    if (typeof answerId !== "string" || !ANSWER_ID_RE.test(answerId)) {
      return `${named} has an answer id that is not 1 to 32 lowercase letters, digits or hyphens.`;
    }
    if (answerIds.has(answerId)) {
      return `${named} has two answers with the id "${answerId}".`;
    }
    answerIds.add(answerId);
    const labelIssue = textProblem(
      `An answer label on "${id}"`,
      answer.label,
      LABEL_MAX,
    );
    if (labelIssue) return labelIssue;
  }
  if (
    taken !== undefined &&
    (typeof taken !== "string" || !answerIds.has(taken))
  ) {
    return `${named} says it took an answer it does not offer.`;
  }
  return null;
}

/** The page's checks, in the page's order. A JSON string is parsed first. */
function checkRecord(value: unknown): Check {
  let parsed = value;
  if (typeof value === "string") {
    if (value.length > MAX_BYTES) {
      return fail(`The record is larger than ${MAX_BYTES / 1024} KB.`);
    }
    try {
      parsed = JSON.parse(value);
    } catch {
      return fail("The record is not valid JSON.");
    }
  }
  if (!isPlainObject(parsed)) return fail("The record is not an object.");
  let json: string;
  try {
    json = JSON.stringify(parsed);
  } catch {
    return fail("The record can't be read as JSON.");
  }
  if (new TextEncoder().encode(json).length > MAX_BYTES) {
    return fail(`The record is larger than ${MAX_BYTES / 1024} KB.`);
  }
  const { decisions } = parsed;
  if (decisions !== undefined) {
    if (!Array.isArray(decisions)) return fail("The decisions are not a list.");
    if (decisions.length > MAX_DECISIONS) {
      return fail(
        `The record has ${decisions.length} decisions; the most is ${MAX_DECISIONS}.`,
      );
    }
    const seen = new Set<string>();
    for (const [index, decision] of (decisions as unknown[]).entries()) {
      const problem = decisionProblem(decision, index, seen);
      if (problem) return fail(problem);
    }
  }
  return { ok: true, record: parsed };
}

/** True when the call runs inside a task: the run's namespace is nested. */
function insideTask(runConfig: unknown): boolean {
  const config = (runConfig ?? {}) as {
    metadata?: Record<string, unknown>;
    configurable?: Record<string, unknown>;
  };
  const namespaces = [
    config.metadata?.langgraph_checkpoint_ns,
    config.configurable?.checkpoint_ns,
  ];
  return namespaces.some((ns) => typeof ns === "string" && ns.includes("|"));
}

export default function (deps: ComponentDeps) {
  const { z, tool } = deps;

  const publishFacetState = tool(
    async (input, runConfig: unknown) => {
      if (insideTask(runConfig)) {
        return "Not published: a task cannot publish a Facet's record. Hand what you found back, and publish it yourself from the main conversation.";
      }
      const facet = typeof input.facet === "string" ? input.facet : "";
      if (!NAME_RE.test(facet)) {
        return "Not published: the facet name must be facet- followed by 1 to 40 lowercase letters, digits or hyphens.";
      }
      const checked = checkRecord(input.record);
      if (!checked.ok) return `Not published: ${checked.reason}`;
      const bytes = new TextEncoder().encode(
        JSON.stringify(checked.record),
      ).length;
      const kb = Math.max(1, Math.ceil(bytes / 1024));
      const count = Array.isArray(checked.record.decisions)
        ? checked.record.decisions.length
        : 0;
      return `Published to ${facet} (${count} ${count === 1 ? "decision" : "decisions"}, ${kb} KB)`;
    },
    {
      name: "publish_facet_state",
      description:
        "Publish the record a Facet page shows to its owner. Call it yourself, never inside a task. Publish after each step of the work a Facet is for, not after every call. Keep the record small: at most 48 KB. The page reads only `decisions`: up to 20 objects { id, item, proposal, answers: [{ id, label }] (2 or 3), taken? }. Give each decision a stable id, so the owner's answer finds it again. Set `taken` to the answer id when you act on an answer. Publish again after the conversation has been summarized, because the page reads the newest record it can still see. The record is the call's own arguments: nothing else is written. A record that breaks the page's rules is refused with the reason.",
      schema: z.object({
        facet: z
          .string()
          .describe(
            "The Facet's component name, such as facet-dependabot-triage.",
          ),
        record: z
          .union([z.record(z.string(), z.unknown()), z.string()])
          .describe(
            "The record: a JSON object (or the same object as a JSON string).",
          ),
      }),
    },
  );

  return [publishFacetState];
}
