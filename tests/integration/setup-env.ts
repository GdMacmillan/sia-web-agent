/**
 * Setup file to load environment variables for integration tests
 *
 * Priority order:
 * 1. the repo's .env
 */
import dotenv from "dotenv";
import * as path from "path";

const agentEnvPath = path.resolve(process.cwd(), ".env");
dotenv.config({ path: agentEnvPath });

// Log loaded variables (without exposing secrets)
console.log("[Integration Tests] Environment loaded:");
console.log("- OPENROUTER_MODEL:", process.env.OPENROUTER_MODEL);
console.log(
  "- OPENROUTER_API_KEY:",
  process.env.OPENROUTER_API_KEY ? "✓ Set" : "✗ Missing",
);
console.log("- RUN_INTEGRATION:", process.env.RUN_INTEGRATION);
