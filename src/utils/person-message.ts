/** Which messages of a conversation a person wrote. */

import type { BaseMessage } from "@langchain/core/messages";
import { HOST_CONTEXT_TAG } from "./host-context.js";

/** `additional_kwargs.lc_source` of a summary, and of the request for one. */
export const SUMMARIZATION_SOURCE = "summarization";

/**
 * Whether a message was written by someone, as opposed to context or a
 * summary that travels in a user-role message.
 */
export function isPersonMessage(message: BaseMessage): boolean {
  return (
    message.type === "human" &&
    message.additional_kwargs?.lc_source !== SUMMARIZATION_SOURCE &&
    !message.text.startsWith(`<${HOST_CONTEXT_TAG}`)
  );
}
