# Shared tracking artifacts

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this before you dispatch several runs in one repository. Read it before concurrent runs can edit one issue body, create a shared tracking issue, or take a sequential identifier such as an ADR number. Put its body-lock rule in each shell worker prompt.

- Before dispatch, name every shared tracking artifact that a run can create, such
  as the issues that the repository rules treat as one per target.
- Assign the creation of each artifact to one run. Tell the other runs to add to
  it only after it exists, and never to create it.
- An artifact that already exists needs no assignment. Name it in each worker
  prompt, so no run creates another.

## Concurrent edits of one issue body

- When two workers of concurrent runs edit the same issue body, use this rule. Tell each shell worker to run its whole body edit inside one body-lock call for that repository and number.
- The command holds the machine-wide exclusive lock of that body while it runs one command. That machine-wide exclusive lock stops another loop on this machine from writing between the worker's read and its write. Every loop of a batch on this machine takes the same lock, except a no-shell worker.
- An append-only edit uses the append form of that call: `--append-file <path>`, with `--kind issue|pr`. Write UTF-8 lines, one line per row, with one empty row where a blank line goes, to a file outside the repository. A shell can expand a line in an argument, so the file keeps shell characters unchanged. The append form appends only missing lines that the body does not already hold, writes with `--body-file`, and restores a missing line in the CLI. It reads the body, re-reads it, and verifies every line. A retry adds no duplicate, and no scratch script holds that logic.
- For any other edit, put the read, edit, compare, write, and re-read in a scratch script outside the repository. Tell the shell worker to use the body-lock form its shell worker prompt renders with the Node binary and CLI script of the run. Pass the script to that form, never a bare `agent-loop body-lock`.
- Read the body straight to a file with stderr discarded.
- In bash or sh, read the body inside that command with `gh issue view <n> --repo <owner>/<repo> --json body --template "{{.body}}" > <file> 2>/dev/null`.
- In cmd, read it with `gh issue view <n> --repo <owner>/<repo> --json body --template {{.body}} > <file> 2>nul`.
- In PowerShell, run the cmd read through `cmd /c "gh issue view <n> --repo <owner>/<repo> --json body --template {{.body}} > <file> 2>nul"`.
- Use `gh pr view <pr> --repo <owner>/<repo>` in place of `gh issue view <n> --repo <owner>/<repo>` for a pull request.
- Before the write, check that the read exited 0 and that the file is not empty. A nonzero status or a byte count of 0 is a failed read.
- On a failed read, write nothing and report it. Read the exit status from `$?` in bash or sh, `%ERRORLEVEL%` in cmd, or `$LASTEXITCODE` in PowerShell.
- The worker changes only the target lines, then writes the body from that file with `gh issue edit <n> --repo <owner>/<repo> --body-file <file>`.
- Use `gh pr edit <pr> --repo <owner>/<repo>` in place of `gh issue edit <n> --repo <owner>/<repo>` for a pull request.
- Before the write, the shell worker compares the first read with the edited file, line endings included. It runs the `body-diff` command its prompt states. It checks that only the target lines differ before the write.
- The worker reads the body again to a second file the same way, and compares the byte count of the second file with the first before it reports success. Count bytes with `wc -c < <file>`, `for %I in (<file>) do @echo %~zI` in cmd, or `(Get-Item <file>).Length` in PowerShell.
- For an edit that is not append-only, the worker restores any item that the first read held and the re-read lacks. The worker runs the `body-diff` command before the write. The worker checks the re-read the same way as the first read: a nonzero exit status or a 0-byte re-read file is a failed re-read. On a failed re-read, restore nothing, write nothing more, and report the failure. A restore runs only after a re-read that passed the check. It re-adds only the items that the first read held and that valid re-read lacks.
- When a shell worker prompt cannot render the body-lock command for its paths, tell the worker to follow the read-write-read rule with the restore. State that a concurrent writer can still drop a line. An append-only edit takes the same read-write-read path then.
- State the limit in each shell worker prompt. Only writers on the same machine take the lock, and a person editing the body or another host loop takes none. It removes the race only between them. That writer can still overwrite the body. Assign the body edit to one run when a loss must not happen.
- A no-shell worker takes no body lock, reads the body before and after the write, and a concurrent writer can still drop a line. Its prompt keeps only the target-line check, the no-lock rule, and task-issue protection from this section.

## Sequential identifiers

- Before dispatch, name every sequentially numbered artifact that more than one run can create, such as an ADR or a migration. A changelog release version counts as a sequential identifier too. So is any other next-number heading that a repository rule asks for.
- Reserve a distinct number for each run in its worker prompt. Tell the worker to use that number and no other. Count every number that the base branch, a remote branch, or an open pull request already uses. Look in the open issues for reserved numbers, and count those too. For a batch, pass each issue-reserved ADR number as `--skip-adr <n>`.
- A batch fetches origin before it reads those numbers, reserves the ADR number of each loop that can add one, and states it in the loop task. A loop of a batch uses that number and no other.
- When a concurrent run's task can add a changelog entry, reserve the version in each worker prompt. As an alternative, tell each worker which existing unreleased heading to add to.
- When a run needs one that was not foreseen, the parent assigns the number before the worker creates the file. Otherwise the worker reports the number that it took, and the parent checks it against the other active runs before the reviewer turn.
- Two branches that each add an index row, for example in `adr/README.md`, still conflict at merge. Name that pair in the finish summary under `open`.

## Several runs at once

- Interleave: one turn per run in turn, and read each envelope before the next dispatch.
- Background: run each dispatch as a background shell command where supported, and read each envelope when it completes.

Every command passes that run's `--cwd`. Each run ends with its own `finish` or `abort`, and the guard releases only after every run is terminal. Before the last `finish` of concurrent runs in one repository, run `agent-loop role overlap` with each run's `--cwd`, and name each group under `open` in the finish summary as needing combined validation, and each unknown work tree too.

The rule below covers only concurrent runs in one repository. A single run, and runs in different repositories, remove their work tree and run state at run end under the removal rule.

While those runs are not all terminal, keep the work tree and the run state of each terminal run. Before the last `finish`, run `agent-loop role overlap` with every run's `--cwd`, the kept runs and the last run together. Remove each kept work tree and its run state only after the last run is terminal (`finished`, `aborted`, or `halted`, as the terminal-state rule reads it) and the overlap check has run, as [Removing a work tree](work-tree-removal.md) states. A refused `finish` leaves the last run non-terminal, so remove nothing, and run the overlap check again before the next `finish` attempt. When the last run ends `aborted` or `halted` instead of `finished`, run the overlap check with every run's `--cwd`, the kept runs and the last run, before you remove any of them, and name each group and each unknown work tree in the report to the user.

A turn runs one test command at a time, with no concurrent or background run.

Runs on one host share the test slot table (default 1). A targeted test run with `--if-held` waits while any slot is held. Without a local test run, a reviewer turn's only test evidence is the required CI checks ([Reviewer prompts and runtime evidence](reviewer-evidence.md)). A parent can raise `AGENT_LOOP_TEST_SLOTS` before dispatch.
