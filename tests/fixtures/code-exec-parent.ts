// Fixture for the code-execution tests: stands for the agent. It runs code
// that starts a program and writes that program's pid to a file, then idles
// until the test kills it.
//
// Arguments: the workspace directory and the pid file.
import { CodeExecutionSession } from "../../src/code-execution/session-manager.js";

const [, , workspaceDir, pidFile] = process.argv;
const session = new CodeExecutionSession(
  "fixture-thread",
  workspaceDir,
  process.cwd(),
);
void session.execute(
  [
    'import { spawn } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    'const child = spawn("sleep", ["300"], { stdio: "ignore" });',
    `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    "await new Promise((r) => setTimeout(r, 300000));",
  ].join("\n"),
  300000,
);
setInterval(() => {}, 1000);
