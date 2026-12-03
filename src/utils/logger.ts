/**
 * Centralized Pino-based logging utility for the self-improving agent system.
 * Provides high-performance structured logging with minimal overhead.
 */

import pino, { type LoggerOptions } from "pino";
import { getConfig } from "../config/index.js";
import type { RuntimeConfig } from "../config/schema.js";

/**
 * Build the Pino options for a runtime config.
 *
 * Configuration:
 * - LOG_LEVEL: debug, info, warn, error, silent (default: info)
 * - LOG_FORMAT: `json` writes one JSON object per line, so a log collector
 *   reads each entry whole with its level; `pretty` uses pino-pretty for a
 *   person at a terminal. Default: `json` in production, else `pretty`.
 */
export function buildLoggerOptions(
  runtime: Pick<RuntimeConfig, "logLevel" | "logFormat">,
): LoggerOptions {
  const output: LoggerOptions =
    runtime.logFormat === "json"
      ? // `source` names the writer, so a reader of collected logs can tell
        // the agent's lines from those of the server that hosts it.
        { base: { source: "agent" } }
      : {
          transport: {
            target: "pino-pretty",
            options: {
              colorize: true,
              translateTime: "HH:MM:ss",
              ignore: "pid,hostname",
              singleLine: false,
            },
          },
        };

  return {
    level: runtime.logLevel,
    ...output,

    formatters: {
      level: (label) => {
        return { level: label.toUpperCase() };
      },
    },

    timestamp: () => `,"time":"${new Date().toISOString()}"`,

    // Enable for integration tests, disable for unit tests
    enabled:
      process.env.RUN_INTEGRATION === "true" || process.env.NODE_ENV !== "test",
  };
}

const logger = pino(buildLoggerOptions(getConfig().runtime));

/**
 * Create a child logger for a specific agent.
 *
 * @param agent - Agent name (Manager, Planner, Programmer, etc.)
 * @returns Child logger with agent context
 */
export function createAgentLogger(agent: string) {
  return logger.child({ agent });
}

/**
 * Main logger export for non-agent logging
 */
export { logger };

/**
 * Log level utilities
 */
export const setLogLevel = (level: string) => {
  logger.level = level;
};

export const getLogLevel = () => {
  return logger.level;
};
