/**
 * Contract for publish-facet-state: the entry returns exactly the one tool
 * `publish_facet_state`. Publishing writes nothing, so the contract also
 * checks that a small record is accepted and that a record the page would
 * refuse comes back as a plain "Not published" line. Any throw fails the
 * contract.
 *
 * Imports nothing at runtime; the type-only import is erased.
 */

import type { ContractDeps } from "../../../../src/components/sdk.js";

const PUBLISH = "publish_facet_state";

function check(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

export default async function (deps: ContractDeps): Promise<void> {
  check(
    Array.isArray(deps.component),
    "the entry must return an array of tools",
  );
  const names = (deps.component as Array<{ name?: string }>).map(
    (entry) => entry?.name,
  );
  check(
    names.length === 1 && names[0] === PUBLISH,
    `the entry must return exactly one tool, ${PUBLISH}; got ${JSON.stringify(names)}`,
  );

  const ok = await deps.invoke(PUBLISH, {
    facet: "facet-contract",
    record: {
      decisions: [
        {
          id: "one",
          item: "An item",
          proposal: "A proposal",
          answers: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
        },
      ],
    },
  });
  check(
    ok.startsWith("Published to facet-contract (1 decision, "),
    `expected a published line, got ${JSON.stringify(ok)}`,
  );

  const refused = await deps.invoke(PUBLISH, {
    facet: "facet-contract",
    record: "not json",
  });
  check(
    refused.startsWith("Not published: "),
    `expected a refusal, got ${JSON.stringify(refused)}`,
  );
}
