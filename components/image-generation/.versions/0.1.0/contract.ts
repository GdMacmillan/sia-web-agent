/**
 * Contract for image-generation: the tools exist under their names, and a
 * call that cannot work is refused with a readable message before any
 * request is made. Every case stops short of the network, so the contract
 * generates nothing and spends nothing. Any throw fails the contract.
 *
 * When the agent is not set up for OpenRouter the entry returns no tools;
 * the contract checks that shape and stops.
 *
 * Imports nothing at runtime; the type-only import is erased.
 */

import type { ContractDeps } from "../../../../src/components/sdk.js";

const GENERATE = "generate_image";
const LIST = "list_image_models";

function check(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

function show(text: string): string {
  return JSON.stringify(text.length > 400 ? `${text.slice(0, 400)}…` : text);
}

export default async function (deps: ContractDeps): Promise<void> {
  check(
    Array.isArray(deps.component),
    "the entry must return an array of tools",
  );
  const names = (deps.component as Array<{ name?: string }>).map(
    (entry) => entry?.name,
  );

  // Withheld: no provider key to call with, so nothing to exercise.
  if (names.length === 0) return;

  check(names.includes(GENERATE), `missing tool ${GENERATE}`);
  check(names.includes(LIST), `missing tool ${LIST}`);

  const refused = async (
    label: string,
    tool: string,
    args: Record<string, unknown>,
    expected: string,
  ): Promise<void> => {
    const result = await deps.invoke(tool, args);
    check(
      result.startsWith("Error:") && result.includes(expected),
      `${label}: expected an "Error:" result naming ${show(expected)}, got ${show(result)}`,
    );
  };

  // 1. An empty prompt is refused.
  await refused("empty prompt", GENERATE, { prompt: "   " }, "prompt");

  // 2. A model that is not an id is refused.
  await refused(
    "bad model id",
    GENERATE,
    { prompt: "a red circle", model: "not a model id" },
    "not an image model id",
  );

  // 3. A seed that is not a whole number is refused.
  await refused(
    "bad seed",
    GENERATE,
    { prompt: "a red circle", seed: "soon" },
    "seed",
  );

  // 4. A reference image that does not exist is refused.
  await refused(
    "missing reference image",
    GENERATE,
    {
      prompt: "the same, in blue",
      input_images: ["no-such-directory/no-such-image.png"],
    },
    "not found",
  );

  // 5. The model listing refuses a model that is not an id.
  await refused(
    "bad model id in the listing",
    LIST,
    { model: "not a model id" },
    "not an image model id",
  );
}
