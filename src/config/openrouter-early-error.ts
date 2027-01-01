/**
 * Gives an OpenRouter failure that arrives inside a "200 OK" its real status.
 *
 * OpenRouter sends the status as soon as a provider accepts the request, so a
 * provider that fails after that is reported in the reply: a streamed reply
 * carries an event with a top-level `error`, any other reply a body with
 * `error` and no `choices`. The client reads neither. It would take a failed
 * stream for a finished, empty answer.
 *
 * When the error comes before any output, nothing has been shown or stored
 * yet, so the reply is turned into the HTTP error it stands for. Everything
 * that already handles one (the client's retries, the auto-continue and
 * cap-exhaustion middleware) then applies. Once there has been output the
 * reply is passed on as it is: a second attempt would repeat what the person
 * has already seen.
 */
import { logger } from "../utils/logger.js";

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The HTTP status an error's `code` names, or 502 when it names none. */
function statusOf(error: JsonObject): number {
  const { code } = error;
  return typeof code === "number" &&
    Number.isInteger(code) &&
    code >= 400 &&
    code <= 599
    ? code
    : 502;
}

/** Whether a streamed choice carries any part of an answer, or ends one. */
function hasOutput(choice: unknown): boolean {
  if (!isObject(choice)) return false;
  if (choice.finish_reason) return true;
  if (!isObject(choice.delta)) return false;
  return Object.entries(choice.delta).some(
    ([field, value]) =>
      field !== "role" &&
      (typeof value === "string" || Array.isArray(value)
        ? value.length > 0
        : value !== null && value !== undefined),
  );
}

/**
 * What one line of the stream says: an error, `"output"` once the answer has
 * begun (or the line can't be read, which is the client's to handle), or
 * undefined for a comment, a blank line or an event with nothing in it yet.
 */
function readLine(line: string): JsonObject | "output" | undefined {
  if (!line.startsWith("data:")) return undefined;
  let event: unknown;
  try {
    event = JSON.parse(line.slice("data:".length));
  } catch {
    return "output";
  }
  if (!isObject(event)) return "output";
  if (isObject(event.error)) return event.error;
  const choices = Array.isArray(event.choices) ? event.choices : [];
  return choices.some(hasOutput) ? "output" : undefined;
}

/** The error a stream reports before any output, read from a copy of it. */
async function earlyStreamError(
  copy: ReadableStream<Uint8Array>,
): Promise<JsonObject | undefined> {
  const reader = copy.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      const lines = (rest + decoder.decode(value, { stream: !done })).split(
        /\r?\n/,
      );
      // The last line may go on in the next piece.
      rest = done ? "" : (lines.pop() ?? "");
      for (const line of lines) {
        const found = readLine(line);
        if (found === "output") return undefined;
        if (found) return found;
      }
      if (done) return undefined;
    }
  } finally {
    // Not awaited: it settles only once the other copy has ended too.
    reader.cancel().catch(() => {});
  }
}

/** The error in a reply that is not streamed and holds no answer. */
async function bodyError(copy: Response): Promise<JsonObject | undefined> {
  const body: unknown = await copy.json();
  if (!isObject(body) || !isObject(body.error)) return undefined;
  return Array.isArray(body.choices) && body.choices.length > 0
    ? undefined
    : body.error;
}

/**
 * The reply itself, or the HTTP error it reports before any output.
 *
 * The start of the reply is read from a copy, so the one returned still holds
 * every byte. A connection that breaks meanwhile, or a run that is stopped,
 * breaks that reply too and is left for the client to meet there.
 */
export async function withEarlyErrorStatus(
  response: Response,
): Promise<Response> {
  if (!response.ok || !response.body) return response;
  const type = response.headers.get("content-type") ?? "";
  let error: JsonObject | undefined;
  try {
    if (type.includes("text/event-stream")) {
      error = await earlyStreamError(response.clone().body!);
    } else if (type.includes("application/json")) {
      error = await bodyError(response.clone());
    }
  } catch {
    return response;
  }
  if (!error) return response;

  const status = statusOf(error);
  logger.warn(
    { status },
    "[openrouter] the reply reported an error before any output; handling it as an HTTP error",
  );
  response.body.cancel().catch(() => {});
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json" },
  });
}
