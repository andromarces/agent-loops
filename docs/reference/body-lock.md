# Body lock

`agent-loop body-lock` runs one command only while it holds the machine-wide exclusive lock of one issue or pull request body (ADR 0208). Workers of concurrent loops on one machine that edit the same body take the same lock, so one write cannot drop the lines that another loop added.

```bash
agent-loop body-lock --repo owner/repo --number 707 --wait 120 -- node edit-body.mjs
agent-loop body-lock --repo owner/repo --number 707 -- "node edit-body.mjs"
```

- **Body.** `--repo <owner>/<repo>` and `--number <n>` are required and select the lock. The lock is a lock file under `<os tmpdir>/agent-loops/body-locks`, with a SHA-256 name of the repository and number. The repository is lowercased first, because GitHub owner and repository names are case-insensitive. Env: `AGENT_LOOP_BODY_LOCKS_ROOT`; the parent pins its absolute value before a turn directory exists, and a relative value resolves against the parent's `<os tmpdir>`, so every work tree and child turn of one machine shares one root. Every loop of a batch on one machine resolves the same file, so the scope is a superset of one batch. A lock whose owner process is gone is reclaimed.
- **Command.** Two or more arguments after `--` form an argument vector, spawned with no shell option, so no shell quoting applies. On Windows the vector must start with a real executable such as `node`, not a `.cmd` or `.bat` shim such as `pnpm`. One argument after `--` keeps the shell-string form, run through the platform shell (`/bin/sh -c`, or `cmd.exe` on Windows) in the current directory. stdout, stderr, and a piped or redirected stdin pass through to the command, so `--body-file -` receives the caller's bytes. A terminal stdin is closed, so a command that leads its own process group on POSIX cannot stop on a terminal read (SIGTTIN). Log lines go to stderr and never hold the command text.
- **`--wait <seconds>`.** Wait bound on the lock, not an exact maximum. Defaults to 300. Env: `AGENT_LOOP_BODY_LOCK_WAIT`. A flag wins over its env, and an env value is read only when its flag is absent. An empty env value counts as unset, and an invalid one is a usage error. No attempt starts at or after the bound. One attempt in progress can finish past it. The command never runs after a timeout, and a lock won at or after the bound is freed unused. `0` is one attempt. The default stays below the shell-tool bound of a worker turn.
- **Release and signals.** The lock is freed when the command ends, on an error, and on SIGINT or SIGTERM, and only while the lock still holds this acquisition's owner record, so a holder that lost the lock never removes one that another owner retook. A signal first ends the command's process tree, then frees the lock.
- **Documented limit.** The lock removes the race only between writers that take it. A human edit, or an edit from another machine, takes no lock and still races, so the body edit keeps the read-write-read rule and restores any item that the first read held and the re-read lacks. A command that calls `body-lock` again for the same body waits for the lock that its own outer call holds.

| Code         | Meaning                                                                                              |
| ------------ | ---------------------------------------------------------------------------------------------------- |
| command code | The command ran. A command ended by a signal gives 128 plus the signal number.                       |
| 64           | Usage error. The command did not run.                                                                |
| 75           | No lock was won within the wait bound. The command did not run.                                      |
| 130, 143     | SIGINT or SIGTERM reached the wrapper.                                                               |
| 1            | Any other wrapper failure, such as a lock directory that cannot be written. The command did not run. |
