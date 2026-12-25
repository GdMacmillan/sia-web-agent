---
name: bash-usage
description: Bash tool usage guidelines covering directory verification, path quoting, dedicated tool preferences, command parallelism, working directory management, timeouts, and starting, stopping or restarting a process that keeps running, such as a server.
license: MIT
metadata:
  version: "1.2.0"
---

# Bash Tool Usage

Operational guidelines for using the bash tool effectively and safely.

## When to Apply

- Executing shell commands (git, npm, docker, yarn, etc.)
- Running tests or build commands
- System administration tasks
- Starting, stopping or restarting a server or other process that keeps running

## Core Rule

The bash tool is for **terminal operations only**. DO NOT use it for file operations (reading,
writing, editing, searching, finding files) — use the specialized tools instead.

## Directory Verification

Before executing commands that create new directories or files:

1. Use `ls` to verify the parent directory exists and is the correct location
2. Example: before running `mkdir foo/bar`, first use `ls foo` to check that `foo` exists

## Path Quoting

Always quote file paths that contain spaces with double quotes:

- `cd "/Users/name/My Documents"` (correct)
- `cd /Users/name/My Documents` (incorrect — will fail)
- `python "/path/with spaces/script.py"` (correct)
- `python /path/with spaces/script.py` (incorrect — will fail)

## Dedicated Tools Preference

Always prefer dedicated tools over bash commands:

| Operation      | Use This Tool | NOT This Command     |
| -------------- | ------------- | -------------------- |
| File search    | `glob`        | `find` or `ls`       |
| Content search | `grep`        | `grep` or `rg`       |
| Read files     | `read_file`   | `cat`/`head`/`tail`  |
| Edit files     | `edit_file`   | `sed`/`awk`          |
| Write files    | `write_file`  | `echo >`/`cat <<EOF` |
| Communication  | Output text   | `echo`/`printf`      |

## Command Parallelism

- **Independent commands**: Make multiple bash tool calls in a single message (parallel execution)
- **Dependent commands**: Chain with `&&` in a single call (e.g., `git add . && git commit -m "msg"`)
- Use `;` only when you need sequential execution but don't care if earlier commands fail
- DO NOT use newlines to separate commands (newlines are ok in quoted strings)

## Working Directory

Each call starts a fresh shell in the same working directory, so a `cd` lasts for that call only.

- Prefer absolute paths
- Use `cd <dir> && …` when a command must run from a directory, such as a server that serves its own folder

**Good**: `pytest /foo/bar/tests`

## Timeouts and Output

- Default timeout: 120000ms (2 minutes); pass `timeout` for up to 600000ms (10 minutes)
- On macOS and Linux a call that times out is stopped along with everything it started in the background. To keep a process running past the call, start it as described under Processes That Keep Running
- Output exceeding 30000 characters keeps its start and its end, with a note of how much was left out of the middle. A call that times out returns the output the command had printed so far
- For a command that may take longer than 10 minutes (an install, a test suite, a build), pass `run_in_background: true`. The call returns a job id at once. Read progress with `bash_output` (it returns what is new since your last read; `wait_seconds` waits for the job to end or print more, so you need not poll in a loop) and stop it with `bash_kill`. A long output shows its start and its end; the log file it names holds the middle, so read it with `read_file` or `grep` when you need more
- A background job belongs to the conversation that started it, at most four run at once per conversation, each is stopped after six hours, and a job still running ends within a few seconds after the agent stops. A server that must survive the agent is not a background job: see Processes That Keep Running

## Processes That Keep Running

A server, watcher or other long-running process you start is yours to stop. Each call is a fresh
shell, so record its PID when you start it and stop it by that PID, not by searching for its name.

Start it in the background with its output in a file, and save the PID:

```sh
cd /path/to/site && mkdir -p .run && (python3 server.py > .run/server.log 2>&1 & echo $! > .run/server.pid)
```

Stop it by that PID and wait until it has exited, since until then it may still hold its port:

```sh
pid=$(cat /path/to/site/.run/server.pid); kill "$pid"; while kill -0 "$pid" 2>/dev/null; do sleep 1; done
```

To restart, run the stop and then the start. Neither matches by name, so they can share one call.
A process that ignores `kill` keeps that loop waiting until the call times out; then use `kill -9`
with the same PID.

- **Redirect its output.** A background process still writing to the call's output keeps the call
  waiting until its timeout, and the timeout stops the process. Read its log with `read_file`.
- **Keep `.run/` with what you started**: in its folder, or beside it if the server publishes that
  folder as it is. Not in the bash tool's working directory, which may be your own source tree and
  is replaced when you are updated.
- **Check a saved PID before you stop it.** Once the process has exited, or the machine has
  restarted, the number can belong to something else: `ps -p "$pid" -o command=` shows what it is.
- **A wrapper's PID is not the server's.** After `npm run dev &`, `$!` is npm's. Start the server
  itself where you can, and after stopping a wrapper check that the port is free.
- **Do not stop it with `pkill -f` or wait on it with `pgrep -f`.** They match every process whose
  command line contains the pattern. On Linux that includes the shell running your command, so
  `pkill -f server.py; python3 server.py …` kills itself before the restart, and
  `until ! pgrep -f server.py; do sleep 1; done` never ends. `ps aux | grep server.py` finds the grep.
  If you must match by name, bracket one letter (`pkill -f '[s]erver.py'`) and keep the plain name
  out of that whole command, since the shell running it carries all of its text. A broad pattern
  such as `node` or `python` also matches processes that are not yours.
- **It outlives your run.** It keeps running after the call and the conversation end, until it
  exits, is stopped or the machine restarts. Tell the user it is running, where its log is and how
  to stop it. Making it start again after a reboot (a system service, a login item, a `@reboot` cron
  entry) changes their machine beyond the task: propose it, and set it up only once they agree.

These commands are for `sh` on macOS and Linux. On Windows the tool runs `cmd.exe`, where none of
them exist.
