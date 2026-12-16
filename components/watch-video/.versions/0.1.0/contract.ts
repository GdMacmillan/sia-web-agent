/**
 * Contract for watch-video: the tool exists under its name, and a call that
 * cannot work is refused before any request is made, with the header lines
 * above an "Error:" line. Every case stops short of the network, so the
 * contract watches nothing and spends nothing. Any throw fails the contract.
 *
 * When the agent is not set up for OpenRouter the entry returns no tools;
 * the contract checks that shape and stops.
 *
 * Imports nothing at runtime; the type-only import is erased.
 */

import type { ContractDeps } from "../../../../src/components/sdk.js";

const WATCH = "watch_video";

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

  check(names.includes(WATCH), `missing tool ${WATCH}`);

  const refused = async (
    label: string,
    args: Record<string, unknown>,
    watched: string,
    expected: string,
  ): Promise<void> => {
    const result = await deps.invoke(WATCH, args);
    const end = result.indexOf("\n\n");
    const head = end < 0 ? result : result.slice(0, end);
    const body = end < 0 ? "" : result.slice(end + 2);
    const lines = head.split("\n");
    check(
      lines[0]?.startsWith(watched) === true &&
        lines[1]?.startsWith("Mode: ") === true &&
        lines[2]?.startsWith("Model: ") === true,
      `${label}: expected header lines starting ${show(watched)}, "Mode: ", "Model: ", got ${show(result)}`,
    );
    check(
      body.startsWith("Error:") && body.includes(expected),
      `${label}: expected an "Error:" line naming ${show(expected)} after the header, got ${show(result)}`,
    );
  };

  // 1. Neither a source nor frames.
  await refused(
    "nothing to watch",
    { question: "What happens?" },
    "Watched nothing",
    "source or frames",
  );

  // 2. An empty question.
  await refused(
    "empty question",
    { question: "   ", source: "https://www.youtube.com/watch?v=contract" },
    "Watched link: ",
    "question",
  );

  // 3. A file that does not exist.
  await refused(
    "missing file",
    {
      question: "What happens?",
      source: "no-such-directory/no-such-video.mp4",
    },
    "Watched file: ",
    "not found",
  );

  // 4. A mode that is neither "whole" nor "search".
  await refused(
    "unknown mode",
    {
      question: "What happens?",
      source: "https://www.youtube.com/watch?v=contract",
      mode: "sideways",
    },
    "Watched link: ",
    "mode",
  );

  // 5. More frames than one call takes.
  await refused(
    "too many frames",
    {
      question: "What happens?",
      frames: Array.from({ length: 33 }, (_, i) => `frame-${i + 1}.png`),
    },
    "Watched frames: 33",
    "at most 32",
  );
}
