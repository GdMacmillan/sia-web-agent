// Fixture for the background-job tests: starts a background job through the
// module, prints its pid, then idles until the test kills it.
//
// Arguments: the temp directory, the job's command (default "sleep 300"), and
// an optional "stop". When the command prints "ready", the pid is printed only
// after that line is in the job's log, so a TERM trap set before it is in
// place. With "stop" the job is then stopped through bash_kill (not awaited:
// the test kills this process during the stop's one-second grace) and
// "STOPPING" is printed.
import * as fs from "node:fs";
import {
  startBackgroundJob,
  createBashKillTool,
} from "../../src/tools/bash-jobs.js";

const [, , tempDir, command = "sleep 300", mode] = process.argv;
const started = startBackgroundJob({
  command,
  cwd: process.cwd(),
  tempDir,
  threadId: "fixture-thread",
});
const pid = started.match(/pid (\d+)/)?.[1];
const jobId = started.match(/job-[0-9a-f]+/)?.[0];
const logPath = started.match(/Log: (.+)/)?.[1] ?? "";

const timer = setInterval(() => {
  if (
    command.includes("echo ready") &&
    !fs.readFileSync(logPath, "utf8").includes("ready")
  ) {
    return;
  }
  clearInterval(timer);
  console.log(`JOB ${pid}`);
  if (mode === "stop") {
    void createBashKillTool().invoke(
      { job_id: jobId },
      { configurable: { thread_id: "fixture-thread" } },
    );
    setTimeout(() => console.log("STOPPING"), 150);
  }
}, 20);
setInterval(() => {}, 1000);
