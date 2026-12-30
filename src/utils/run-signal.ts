/**
 * The stop signal of the run a piece of code is executing in.
 *
 * A run can be stopped while it is going. The graph is then given an aborted
 * signal: it starts no further step, and it hands the signal to every tool,
 * in the tool's config and in the run context LangChain keeps for the call.
 * A tool that started something of its own (a process, a request) uses this
 * to end it, so a stopped run leaves nothing running behind it.
 */

import { AsyncLocalStorageProviderSingleton } from "@langchain/core/singletons";
import type { RunnableConfig } from "@langchain/core/runnables";

/**
 * The run's stop signal: from `config` when the caller has the tool's own
 * config, otherwise from the run context of the current call. Undefined
 * outside a run, or in a run that cannot be stopped.
 */
export function runStopSignal(
  config?: RunnableConfig,
): AbortSignal | undefined {
  if (config?.signal) return config.signal;
  try {
    const ambient = AsyncLocalStorageProviderSingleton.getRunnableConfig() as
      RunnableConfig | undefined;
    return ambient?.signal;
  } catch {
    return undefined;
  }
}
