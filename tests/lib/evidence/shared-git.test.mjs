import { inspect } from "node:util";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vite-plus/test";
import { execa } from "execa";
// Makes the named `node:fs/promises` function throw an error whose message and path carry
// `FS_MARKER`, as a Node file system error carries the path, while `fsFailure.operation` is set.
const FS_MARKER = "secret-hook-marker-7731";
// `fsFailure.requests` records every request on a file named `hook-*`, and `fsFailure.lstatDelayMs`
// delays each `lstat` of one, as a slow file system does.
const fsFailure = vi.hoisted(() => ({
  operation: null,
  stallReaddir: false,
  lstatDelayMs: 0,
  delayedLstat: Promise.resolve(),
  openDelayMs: 0,
  statDelayMs: 0,
  delayedOpen: Promise.resolve(),
  delayedStat: Promise.resolve(),
  onStat: null,
  statResolved: false,
  handleCloses: 0,
  requests: [],
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal();
  const failing =
    (operation) =>
    async (path, ...rest) => {
      if (String(path).includes("hook-")) fsFailure.requests.push(operation);
      if (operation === "lstat" && fsFailure.lstatDelayMs > 0 && String(path).includes("hook-")) {
        fsFailure.delayedLstat = new Promise((resolve) =>
          setTimeout(resolve, fsFailure.lstatDelayMs),
        );
        await fsFailure.delayedLstat;
      }
      if (fsFailure.operation === operation) {
        const failedPath = `/${"secret-hook-marker-7731"}/${operation}`;
        throw Object.assign(new Error(`EACCES: permission denied, ${operation} '${failedPath}'`), {
          code: "EACCES",
          path: failedPath,
          syscall: operation,
        });
      }
      return real[operation](path, ...rest);
    };
  return {
    ...real,
    readdir: (...args) =>
      fsFailure.stallReaddir ? new Promise(() => {}) : failing("readdir")(...args),
    // A symlink needs a privilege on Windows, so a `readlink` failure reports every entry as one.
    lstat: (...args) =>
      fsFailure.operation === "readlink"
        ? { isSymbolicLink: () => true }
        : failing("lstat")(...args),
    open: async (...args) => {
      const request = failing("open")(...args);
      if (!String(args[0]).includes("hook-")) return request;
      if (fsFailure.openDelayMs > 0) {
        fsFailure.delayedOpen = new Promise((resolve) =>
          setTimeout(resolve, fsFailure.openDelayMs),
        );
        await fsFailure.delayedOpen;
      }
      const handle = await request;
      if (fsFailure.statDelayMs > 0) {
        const stat = handle.stat.bind(handle);
        handle.stat = async () => {
          fsFailure.onStat?.();
          const result = await stat();
          fsFailure.delayedStat = new Promise((resolve) =>
            setTimeout(resolve, fsFailure.statDelayMs),
          );
          await fsFailure.delayedStat;
          fsFailure.statResolved = true;
          return result;
        };
      }
      const close = handle.close.bind(handle);
      handle.close = async () => {
        fsFailure.handleCloses += 1;
        // A queued close waits behind the pending native request, as a FileHandle close does.
        if (fsFailure.statDelayMs > 0 && !fsFailure.statResolved) await fsFailure.delayedStat;
        return close();
      };
      return handle;
    },
    readlink: failing("readlink"),
  };
});
// Replays recorded Git results in-process, so a test case starts no Git process. A missing call
// throws, so a replay never hides a changed call. The key holds the command, arguments, cwd, and
// five Git scope environment values.
const gitReplay = vi.hoisted(() => {
  const scopeNames = [
    "GIT_DIR",
    "GIT_COMMON_DIR",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
    "HOME",
  ];
  const normalize = (value) => {
    if (typeof value !== "string" || value === "") return value;
    let path = value.replaceAll("\\", "/");
    if (process.platform === "win32") path = path.toLowerCase();
    return path.length > 1 ? path.replace(/\/+$/, "") : path;
  };
  const keyOf = (command, args, options) => {
    const env = options?.env ?? {};
    return JSON.stringify([
      command,
      args,
      normalize(options?.cwd),
      scopeNames.map((name) => [name, normalize(env[name])]),
    ]);
  };
  const state = { calls: null, record: null, forwards: 0, keyOf };
  state.take = (command, args, options) => {
    const key = keyOf(command, args, options);
    const index = state.calls.findIndex((call) => call.key === key);
    if (index === -1) {
      throw new Error(
        `no recorded Git call for ${command} ${args.join(" ")} in ${options?.cwd ?? "no cwd"}`,
      );
    }
    return state.calls.splice(index, 1)[0];
  };
  return state;
});
// Makes each matching `<gitExit.subcommand>` call exit with `gitExit.code` when set, and lets
// other calls reach real git. `gitExit.matches` narrows the calls that it forces.
const gitExit = vi.hoisted(() => ({
  code: null,
  subcommand: "config",
  signals: [],
  matches: null,
  rerun: null,
}));
// Records each `git` call of a read, with its exit and cancel signal, so a failed read reruns only
// failed calls.
const gitCalls = vi.hoisted(() => ({ list: [] }));
vi.mock("execa", async (importOriginal) => {
  const real = await importOriginal();
  const recordCall = (command, args, options, exitCode) => {
    if (command !== "git") return null;
    const record = {
      command,
      args: [...args],
      cwd: options?.cwd,
      env: options?.env,
      signal: options?.cancelSignal ?? null,
      exitCode,
    };
    gitCalls.list.push(record);
    return record;
  };
  return {
    ...real,
    execa: (command, args, options) => {
      if (options?.cancelSignal) gitExit.signals.push(options.cancelSignal);
      if (gitReplay.calls !== null) {
        const call = gitReplay.take(command, args, options);
        recordCall(command, args, options, call.exitCode);
        return { exitCode: call.exitCode, stdout: call.stdout, stderr: call.stderr };
      }
      const record = recordCall(command, args, options, null);
      if (
        record &&
        gitExit.code !== null &&
        args[0] === gitExit.subcommand &&
        (gitExit.matches?.(args, options) ?? true)
      ) {
        record.exitCode = gitExit.code;
        gitExit.rerun?.(record);
        return { exitCode: gitExit.code, stdout: "", stderr: "fatal: bad config line 1" };
      }
      const result = real.execa(command, args, options);
      if (record) {
        result.then(
          (value) => {
            record.exitCode = value.exitCode;
          },
          (error) => {
            record.exitCode = typeof error.exitCode === "number" ? error.exitCode : null;
          },
        );
      }
      gitReplay.forwards += 1;
      if (gitReplay.record !== null) {
        result.then(
          (value) => {
            gitReplay.record.push({
              key: gitReplay.keyOf(command, args, options),
              command,
              args: [...args],
              exitCode: value.exitCode,
              stdout: value.stdout,
              stderr: value.stderr,
            });
          },
          () => {},
        );
      }
      return result;
    },
  };
});

import { firstErrorLine, readableErrorText } from "../../../src/lib/error-message.mjs";
import {
  diffSharedGit,
  readSharedGit as readSharedGitRaw,
} from "../../../src/lib/evidence/shared-git.mjs";
import { SnapshotError } from "../../../src/lib/git-read.mjs";
import { removePath, trackedTempDir } from "../../fs-helpers.mjs";
import { createLinkedWorkTree, createTempRepo } from "../../git-helpers.mjs";
import { pollUntil } from "../../wait-helpers.mjs";
import {
  endOwnedProcess,
  processExists,
  shimCallRecords,
  withGitHangingAfter,
} from "../../process-helpers.mjs";

const dirs = [];
let traceDir;
let traceSeq = 0;

function resetFailureState() {
  fsFailure.operation = null;
  fsFailure.stallReaddir = false;
  fsFailure.lstatDelayMs = 0;
  fsFailure.delayedLstat = Promise.resolve();
  fsFailure.openDelayMs = 0;
  fsFailure.statDelayMs = 0;
  fsFailure.delayedOpen = Promise.resolve();
  fsFailure.delayedStat = Promise.resolve();
  fsFailure.onStat = null;
  fsFailure.statResolved = false;
  fsFailure.handleCloses = 0;
  fsFailure.requests.length = 0;
}

afterEach(async () => {
  gitExit.code = null;
  gitExit.subcommand = "config";
  gitExit.signals.length = 0;
  gitExit.matches = null;
  gitExit.rerun = null;
  gitCalls.list.length = 0;
  traceDir = undefined;
  traceSeq = 0;
  resetFailureState();
  gitReplay.calls = null;
  gitReplay.record = null;
  gitReplay.forwards = 0;
  for (const dir of dirs.splice(0)) await removePath(dir);
});

// Process: the shared state read must match what Git reports for a linked work tree, so each case
// reads and writes a real repository. The config, remote, and hook writes in a case stay real
// because the reported change is the assertion.
// A copy of the seeded main and linked work tree pair, so the shared state sits in the common
// directory and the case starts no `git worktree add`. The copy rewrites the two absolute path
// records of the pair, so each case still holds its own linked work tree.
async function createRepoWithLinkedWorkTree(store = dirs) {
  const tree = await createLinkedWorkTree();
  store.push(tree.base);
  return { repo: tree.main, linked: tree.linked };
}

const localConfig = (repo) => join(repo, ".git", "config");
const worktreeConfig = (repo) => join(repo, ".git", "config.worktree");

// Git's `config` command writes one key per process. A case that needs only the end state appends
// its entries to the config file with one file write. A case whose behavior is the write itself (a
// removal, a multi-value list, case folding, or a set and restore) keeps `git config`.
function appendConfig(file, text) {
  return appendFile(file, text);
}

// Rewrites a config file in place, as a `git config` write leaves it.
function updateConfig(file, update) {
  return readFile(file, "utf8").then((text) => writeFile(file, update(text)));
}

async function changedBy(cwd, change, options) {
  const before = await readSharedGit(cwd, options);
  await change();
  return diffSharedGit(before, await readSharedGit(cwd, options));
}

// Runs one test-side `git config` call with a trace file. On a non-zero exit, the error carries
// the exit code, the git stderr, and the trace file content.
async function gitConfig(args, options = {}) {
  traceDir ??= await trackedTempDir("agent-loops-git-trace-", dirs);
  const traceFile = join(traceDir, `config-${(traceSeq += 1)}.log`);
  // Pins the git message locale, so a translated message cannot break an assertion.
  const env = { ...process.env, ...options.env, LC_ALL: "C", GIT_TRACE: traceFile };
  const result = await execa("git", ["config", ...args], { ...options, env, reject: false });
  if (result.exitCode === 0) return result;
  const trace = await readFile(traceFile, "utf8").catch(() => "");
  const stdoutBytes = Buffer.byteLength(result.stdout ?? "");
  throw new Error(
    `git config exited with code ${result.exitCode}\n` +
      `stdout bytes: ${stdoutBytes}\nstderr:\n${result.stderr}\ntrace:\n${trace}`,
  );
}

// Milliseconds that one diagnostic rerun waits before it ends the git child. The bound keeps a
// hanging `git` call from holding the case to the test timeout.
const DIAGNOSTIC_RERUN_TIMEOUT_MS = 3000;

// Reruns one recorded `git` call with a trace file, and prints the exit code, the stderr, and the
// trace. The rerun is diagnostic only, so the failing read keeps its own error.
async function printGitCallDiagnostics(call) {
  const { execa: realExeca } = await vi.importActual("execa");
  traceDir ??= await trackedTempDir("agent-loops-git-trace-", dirs);
  const traceFile = join(traceDir, `read-${(traceSeq += 1)}.log`);
  // Pins the git message locale, so a translated message cannot break an assertion.
  const env = { ...process.env, ...call.env, LC_ALL: "C", GIT_TRACE: traceFile };
  const result = await realExeca(call.command, call.args, {
    cwd: call.cwd,
    env,
    reject: false,
    timeout: DIAGNOSTIC_RERUN_TIMEOUT_MS,
    // After the timeout, SIGKILL ends a child that ignored SIGTERM.
    forceKillAfterDelay: 1000,
    // Ends the `git.cmd` wrapper and its node child on Windows, and the process group on POSIX.
    killDescendants: true,
  });
  if (result.timedOut) {
    console.log(
      `shared Git read diagnostics: ${call.command} ${call.args.join(" ")} timed out after ${DIAGNOSTIC_RERUN_TIMEOUT_MS} ms`,
    );
    return;
  }
  const trace = await readFile(traceFile, "utf8").catch(() => "");
  const stdoutBytes = Buffer.byteLength(result.stdout ?? "");
  console.log(
    `shared Git read diagnostics: ${call.command} ${call.args.join(" ")}\n` +
      `recorded exit: ${call.exitCode}\nexit: ${result.exitCode}\nstdout bytes: ${stdoutBytes}\n` +
      `stderr:\n${result.stderr}\ntrace:\n${trace}`,
  );
}

// Runs a shared read, and prints diagnostics for each non-zero `git` call whose signal is not
// aborted. The read's own error still reaches the case.
async function withGitDiagnostics(read) {
  const start = gitCalls.list.length;
  try {
    return await read();
  } catch (error) {
    // A stopped read kills its calls, and on Windows a killed call can report a non-zero exit.
    const failed = gitCalls.list
      .slice(start)
      .filter(
        (call) =>
          typeof call.exitCode === "number" && call.exitCode !== 0 && call.signal?.aborted !== true,
      );
    if (failed.length === 0) {
      console.log("shared Git read diagnostics: no git call exited non-zero");
    }
    for (const call of failed) {
      await printGitCallDiagnostics(call).catch((err) => {
        console.log(`shared Git read diagnostics failed: ${err}`);
      });
    }
    throw error;
  }
}

// Runs a shared read through the diagnostic wrapper, so every failing read reports its git calls.
function readSharedGit(cwd, options) {
  return withGitDiagnostics(() => readSharedGitRaw(cwd, options));
}

// A temporary global config file and the environment that points git at it, with no system config.
async function tempGlobalConfig() {
  const dir = await trackedTempDir("agent-loops-global-git-", dirs);
  const file = join(dir, "config");
  return { file, env: { ...process.env, GIT_CONFIG_GLOBAL: file, GIT_CONFIG_NOSYSTEM: "1" } };
}

// Usefulness: verifies "a turn that changes none of the shared Git state reports nothing", so the
// envelope field stays absent and a clean turn is never read as a change.
test("an unchanged repository reports no shared Git change", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  expect(await changedBy(linked, async () => {})).toEqual([]);
});

// Usefulness: verifies "a changed core.hooksPath is reported by name from a linked work tree", the
// Husky-migration case of issue #984; it is not covered by the hook-file or remote checks.
test("a changed core.hooksPath is reported by name and never by value", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  const changed = await changedBy(linked, () =>
    appendConfig(localConfig(repo), "[core]\n\thooksPath = secret-hooks-dir\n"),
  );
  expect(changed).toEqual(["core.hooksPath"]);
  expect(JSON.stringify(await readSharedGit(repo))).not.toContain("secret-hooks-dir");
});

// Usefulness: verifies "an unset core.hooksPath is reported", the other half of the migration.
test("an unset core.hooksPath is reported", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  await appendConfig(localConfig(repo), "[core]\n\thooksPath = .husky\n");
  const changed = await changedBy(linked, () =>
    updateConfig(localConfig(repo), (text) => text.replace(/^[ \t]*hooksPath[ \t]*=.*\r?\n/m, "")),
  );
  expect(changed).toEqual(["core.hooksPath"]);
});

// Usefulness: verifies "a core.bare change in the shared config is reported by name from a linked
// work tree" (issue #1387). The main work tree then reads as bare, and no other watched item
// covers it.
test("a core.bare change in the shared config is reported by name from a linked work tree", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  // Rewrites the seeded `core.bare = false` in place: replacing the value is the behavior under
  // test, and a second entry would not be a replacement.
  const changed = await changedBy(linked, () =>
    updateConfig(localConfig(repo), (text) =>
      text.replace(/^([ \t]*)bare[ \t]*=.*$/m, "$1bare = true"),
    ),
  );
  expect(changed).toEqual(["core.bare"]);
});

// Usefulness: verifies requirement "a core.bare change in the main work tree's worktree config is
// reported by name" (issue #1392). The linked read sees no other watched item for this change.
test("a core.bare change in the main work tree's worktree config is reported by name", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  await appendConfig(localConfig(repo), "[extensions]\n\tworktreeConfig = true\n");
  const changed = await changedBy(linked, () =>
    appendConfig(worktreeConfig(repo), "[core]\n\tbare = true\n"),
  );
  expect(changed).toEqual(["core.bare"]);
});

// Usefulness: verifies requirement "a global core.hooksPath change is reported by name" (issue
// #1392). The test points `GIT_CONFIG_GLOBAL` at a temporary file, so no user config is read.
test("a global core.hooksPath change is reported by name and never by value", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  const { env } = await tempGlobalConfig();
  await writeFile(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = Global Tester\n");
  const changed = await changedBy(
    linked,
    () => appendConfig(env.GIT_CONFIG_GLOBAL, "[core]\n\thooksPath = global-secret-hooks\n"),
    { env },
  );
  expect(changed).toEqual(["core.hooksPath"]);
  expect(JSON.stringify(await readSharedGit(linked, { env }))).not.toContain("global-secret-hooks");
});

// Usefulness: verifies requirement "a watched key in the global config is reported by name" (issue
// #1392). The field covers the global scope and names the key only.
test("a watched key change in the global config is reported by name", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  const { env } = await tempGlobalConfig();
  await writeFile(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = Global Tester\n");
  const changed = await changedBy(
    linked,
    () => appendConfig(env.GIT_CONFIG_GLOBAL, "[extensions]\n\tworktreeConfig = true\n"),
    { env },
  );
  expect(changed).toEqual(["extensions.worktreeconfig"]);
});

// Usefulness: verifies requirement "a turn that changes no watched key in either scope carries no
// field" (issue #1392 acceptance). Both new scopes hold only unwatched keys.
test("unwatched keys in the global config and the main work tree config report nothing", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  const { env } = await tempGlobalConfig();
  await writeFile(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = Global Tester\n");
  await appendConfig(localConfig(repo), "[extensions]\n\tworktreeConfig = true\n");
  await appendConfig(worktreeConfig(repo), "[user]\n\temail = main@example.test\n");
  expect(await changedBy(linked, async () => {}, { env })).toEqual([]);
});

// Usefulness: verifies requirement "a global config file that a turn creates is read" (issue
// #1392). The file is absent before the turn, so the read must not fail.
test("a global config file created by the turn reports its watched key", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  const { env } = await tempGlobalConfig();
  const changed = await changedBy(
    linked,
    () => writeFile(env.GIT_CONFIG_GLOBAL, "[core]\n\thooksPath = new-hooks\n"),
    { env },
  );
  expect(changed).toEqual(["core.hooksPath"]);
});

// Usefulness: verifies requirement "a config.worktree that Git ignores is not read" (issue #1392
// review). With `extensions.worktreeConfig` off, the main work tree does not use the file.
test("a main work tree worktree config is ignored while extensions.worktreeConfig is off", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  await writeFile(join(repo, ".git", "config.worktree"), "[core]\n\tbare = true\n");
  expect(await changedBy(linked, async () => {})).toEqual([]);
});

// Usefulness: verifies requirement "turning on extensions.worktreeConfig activates the main work
// tree config" (issue #1392 review): the key it activates is named too.
test("turning on extensions.worktreeConfig reports the key it activates", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  await writeFile(join(repo, ".git", "config.worktree"), "[core]\n\tbare = true\n");
  const changed = await changedBy(linked, () =>
    appendConfig(localConfig(repo), "[extensions]\n\tworktreeConfig = true\n"),
  );
  expect(changed).toEqual(["core.bare", "extensions.worktreeconfig"]);
});

// Usefulness: verifies the other minimum key of issue #1387, `core.worktree`, so a change that
// points Git at another work tree is named too.
test("a core.worktree change is reported by name", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  const changed = await changedBy(linked, () =>
    appendConfig(localConfig(repo), "[core]\n\tworktree = /another/work-tree\n"),
  );
  expect(changed).toEqual(["core.worktree"]);
});

// Usefulness: verifies an `extensions.*` key of issue #1387 is reported by name.
test("an extensions key change is reported by name", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  const changed = await changedBy(linked, () =>
    appendConfig(localConfig(repo), "[extensions]\n\tworktreeConfig = true\n"),
  );
  expect(changed).toEqual(["extensions.worktreeconfig"]);
});

// Usefulness: verifies a watched key that is set and restored in the same turn reports nothing, so
// the envelope keeps no field (issue #1387 acceptance).
test("a watched key set and restored reports nothing", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  // `git config` writes: the order of a set and a restore is the behavior under test.
  const changed = await changedBy(linked, async () => {
    await gitConfig(["core.bare", "true"], { cwd: linked });
    await gitConfig(["core.bare", "false"], { cwd: linked });
  });
  expect(changed).toEqual([]);
});

// Usefulness: verifies a name case change alone reports nothing, because Git prints section and
// key names in lower case.
test("a key whose name changes case only reports nothing", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  const before = await readSharedGit(linked);
  // `git config` replaces the value of the one key Git treats as case-insensitive; a second file
  // entry would read as a second value.
  await gitConfig(["Core.Bare", "false"], { cwd: linked });
  expect(diffSharedGit(before, await readSharedGit(linked))).toEqual([]);
});

// Usefulness: verifies a multi-valued watched key is compared by all its values, not by the
// effective one, so a changed value list is reported.
test("a changed value list of a watched key is reported by key name", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  // `git config` writes: the multi-value list and its order are the behavior under test.
  await gitConfig(["--add", "core.bare", "false"], { cwd: linked });
  await gitConfig(["--add", "core.bare", "false"], { cwd: linked });
  const before = await readSharedGit(linked);
  await gitConfig(["--unset-all", "core.bare"], { cwd: linked });
  await gitConfig(["--add", "core.bare", "false"], { cwd: linked });
  expect(diffSharedGit(before, await readSharedGit(linked))).toEqual(["core.bare"]);
});

// Usefulness: verifies requirement "a turn that removes user.name reports user.name" (issue #1442).
// No existing item names an identity key, and its loss changes every later commit.
test("a removed local identity key is reported by name", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  await updateConfig(localConfig(repo), (text) =>
    text.replace(/^([ \t]*)name[ \t]*=.*$/m, "$1name = Original Name"),
  );
  const changed = await changedBy(linked, () =>
    updateConfig(localConfig(repo), (text) => text.replace(/^[ \t]*name[ \t]*=.*\r?\n/m, "")),
  );
  expect(changed).toEqual(["user.name"]);
});

// Usefulness: verifies requirement "identity and signing keys are reported keys" (issue #1442).
// Each name stays visible when one turn removes the whole local group.
test("a turn that removes identity and signing keys names each key", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  const config = localConfig(repo);
  await updateConfig(config, (text) =>
    text
      .replace(/^([ \t]*)name[ \t]*=.*$/m, "$1name = value")
      .replace(/^([ \t]*)email[ \t]*=.*$/m, "$1email = value"),
  );
  await appendConfig(
    config,
    "[user]\n\tsigningkey = value\n[commit]\n\tgpgsign = value\n[gpg]\n\tformat = value\n",
  );
  const keys = ["user.name", "user.email", "user.signingkey", "commit.gpgsign", "gpg.format"];
  const changed = await changedBy(linked, () =>
    updateConfig(config, (text) =>
      text.replace(/^[ \t]*(name|email|signingkey|gpgsign|format)[ \t]*=.*\r?\n/gm, ""),
    ),
  );
  expect(changed).toEqual(keys.sort());
});

// Usefulness: verifies requirement "a branch.<name>.* key stays out" (issue #1442). A normal
// `git push -u` writes those keys, so reporting them adds noise to every pushed turn.
test("a local branch key change is not reported", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  const changed = await changedBy(linked, () =>
    appendConfig(
      localConfig(repo),
      '[branch "linked-branch"]\n\tremote = origin\n\tmerge = refs/heads/main\n',
    ),
  );
  expect(changed).toEqual([]);
});

// Usefulness: verifies requirement "a global identity key change stays out of the local report"
// (issue #1442). The field covers the local (shared) scope only.
test("a global identity key change is not reported", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  const { env } = await tempGlobalConfig();
  await writeFile(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = Global Name\n");
  const changed = await changedBy(
    linked,
    () => writeFile(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = Changed Name\n"),
    { env },
  );
  expect(changed).toEqual([]);
});

// Usefulness: verifies requirement "a multi-valued local key that gains a value is reported"
// (issue #1442). The whole value list, not the effective value, is the compared state.
test("a local key that gains a value is reported by name", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  await appendConfig(localConfig(repo), "[demo]\n\tkey = one\n");
  const changed = await changedBy(linked, () =>
    appendConfig(localConfig(repo), "[demo]\n\tkey = two\n"),
  );
  expect(changed).toEqual(["demo.key"]);
});

// Usefulness: verifies requirement "a multi-valued local key that loses one value is reported"
// (issue #1442). Dropping only the effective value misses a list that still looks set.
test("a local key that loses a value is reported by name", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  await appendConfig(localConfig(repo), "[demo]\n\tkey = one\n\tkey = two\n");
  const changed = await changedBy(linked, () =>
    updateConfig(localConfig(repo), (text) => text.replace(/^[ \t]*key[ \t]*= one\r?\n/m, "")),
  );
  expect(changed).toEqual(["demo.key"]);
});

// Usefulness: verifies requirement "a multi-valued local key whose values reorder is reported"
// (issue #1442). Keeping the same set in one order must still count as a change.
test("a local key whose values reorder is reported by name", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  await appendConfig(localConfig(repo), "[demo]\n\tkey = one\n\tkey = two\n");
  // `git config` writes: the unset and the two adds leave the reordered list that is under test.
  const changed = await changedBy(linked, async () => {
    await gitConfig(["--local", "--unset-all", "demo.key"], { cwd: linked });
    await gitConfig(["--local", "--add", "demo.key", "two"], { cwd: linked });
    await gitConfig(["--local", "--add", "demo.key", "one"], { cwd: linked });
  });
  expect(changed).toEqual(["demo.key"]);
});

// Usefulness: verifies requirement "a local section or key name that differs only in case reports
// nothing" (issue #1442). Git prints those names in lower case, so the key is the same.
test("a local section or key name that differs only in case reports nothing", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  // `git config` writes: replacing a key regardless of name case is the behavior under test.
  await gitConfig(["--local", "Demo.Key", "one"], { cwd: linked });
  const changed = await changedBy(linked, () =>
    gitConfig(["--local", "demo.key", "one"], { cwd: linked }),
  );
  expect(changed).toEqual([]);
});

// Usefulness: verifies requirement "a local subsection name that differs only in case keeps both
// spellings" (issue #1442). A subsection name is case-sensitive in Git config.
test("a local subsection name that differs only in case names both keys", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  // `git config` writes: a subsection name is case-sensitive, and the two spellings and the
  // removal of one are the behavior under test.
  await gitConfig(["--local", "demo.Sub.key", "one"], { cwd: linked });
  const changed = await changedBy(linked, async () => {
    await gitConfig(["--local", "demo.sub.key", "two"], { cwd: linked });
    await gitConfig(["--local", "--unset", "demo.Sub.key"], { cwd: linked });
  });
  expect(changed).toEqual(["demo.Sub.key", "demo.sub.key"]);
});

// Usefulness: verifies requirement "a removed local section names each key it held" (issue #1442).
// A section removal drops several keys in one edit, and each name must survive.
test("a removed local section names each key it held", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  await appendConfig(localConfig(repo), "[demo]\n\tfirst = one\n\tsecond = two\n");
  // `git config` writes: removing a whole section in one write is the behavior under test.
  const changed = await changedBy(linked, () =>
    gitConfig(["--local", "--remove-section", "demo"], { cwd: linked }),
  );
  expect(changed).toEqual(["demo.first", "demo.second"]);
});

// Usefulness: verifies requirement "a boolean local key with no = is reported by name" (issue
// #1442). Git prints such a key with no value, and it must not read as absent.
test("a local key with no value is reported by name", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  const changed = await changedBy(linked, () =>
    appendFile(join(repo, ".git", "config"), "\n[demo]\n\tflag\n"),
  );
  expect(changed).toEqual(["demo.flag"]);
});

// Usefulness: verifies requirement "a local value with a newline still names the key once" (issue
// #1442). A line-based read splits the value and loses the next key.
test("a local value with a newline names the key and never the value", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  // `git config` writes: it escapes the newline in the value, which is the behavior under test.
  const changed = await changedBy(linked, async () => {
    await gitConfig(["--local", "demo.key", "first\nsecond"], { cwd: linked });
    await gitConfig(["--local", "demo.other", "third"], { cwd: linked });
  });
  expect(changed).toEqual(["demo.key", "demo.other"]);
  expect(JSON.stringify(await readSharedGit(linked))).not.toContain("first");
});

// Usefulness: verifies requirement "a removed local key with a URL subsection is reported" (issue
// #1442). The key can change which remote URL gains a credential helper.
test("a removed local key with a URL subsection is reported", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  // `git config` writes: a quoted subsection key and its removal are the behavior under test.
  const key = "includeIf.hasconfig:remote.*.url:https://example.test/**.path";
  await gitConfig(["--local", key, "include-file"], { cwd: repo });
  const changed = await changedBy(linked, () =>
    gitConfig(["--local", "--unset", key], { cwd: linked }),
  );
  expect(changed).toEqual(["includeif.hasconfig:remote.*.url:https://example.test/**.path"]);
});

// Usefulness: verifies requirement "a changed key with userinfo in its subsection is redacted"
// (issue #1442). The userinfo can hold a credential, and the key name stays visible.
test("a changed local key with userinfo in its subsection is redacted", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  // `git config` writes: it quotes and splits the subsection key, which is the behavior under test.
  const changed = await changedBy(linked, () =>
    gitConfig(["--local", "http.https://user:token-8@example.test/.extraheader", "value"], {
      cwd: linked,
    }),
  );
  expect(changed).toEqual(["http.https://<redacted>@example.test/.extraheader"]);
  expect(JSON.stringify(await readSharedGit(linked))).not.toContain("token-8");
});

// Usefulness: verifies requirement "two keys that differ only in userinfo stay two entries" (issue
// #1442). Their redacted names are equal, and the report keeps both changes.
test("two local keys that differ only in userinfo keep two entries", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  // `git config` writes: the two quoted subsection keys are the behavior under test.
  const changed = await changedBy(linked, async () => {
    await gitConfig(["--local", "http.https://alice:one@example.test/.extraheader", "a"], {
      cwd: linked,
    });
    await gitConfig(["--local", "http.https://bob:two@example.test/.extraheader", "b"], {
      cwd: linked,
    });
  });
  const name = "http.https://<redacted>@example.test/.extraheader";
  expect(changed).toEqual([name, name]);
});

// Usefulness: verifies a config subsection that can hold a URL is reported with redacted userinfo,
// so no credential reaches the envelope.
test("a URL subsection key is reported with redacted userinfo", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  // `git config` writes: the quoted URL subsection is the behavior under test.
  const changed = await changedBy(linked, () =>
    gitConfig(["credential.https://user:token-8@example.test.helper", "store"], {
      cwd: linked,
    }),
  );
  expect(changed).toEqual(["credential.https://<redacted>@example.test.helper"]);
  expect(JSON.stringify(await readSharedGit(linked))).not.toContain("token-8");
});

// Usefulness: verifies a config subsection under a watched section is reported with redacted
// userinfo, because every local key counts (issue #1442).
test("an extensions subsection key is reported with redacted userinfo", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  // `git config` writes: the quoted URL subsection is the behavior under test.
  const changed = await changedBy(linked, () =>
    gitConfig(["extensions.https://user:token-8@example.test.flag", "true"], {
      cwd: linked,
    }),
  );
  expect(changed).toEqual(["extensions.https://<redacted>@example.test.flag"]);
  expect(JSON.stringify(await readSharedGit(linked))).not.toContain("token-8");
});

// Usefulness: verifies "a hook file written, edited, or removed in the common hooks directory is
// reported by its file name".
test("an added, edited, and removed hook file is reported by name", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  const hooks = join(repo, ".git", "hooks");
  await mkdir(hooks, { recursive: true });
  await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\nexit 0\n");
  await writeFile(join(hooks, "pre-push"), "#!/bin/sh\nexit 0\n");

  const changed = await changedBy(linked, async () => {
    await writeFile(join(hooks, "commit-msg"), "#!/bin/sh\nexit 0\n");
    await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n");
    await rm(join(hooks, "pre-push"));
  });
  expect(changed).toEqual(["hooks/commit-msg", "hooks/pre-commit", "hooks/pre-push"]);
});

// Usefulness: the common-directory read keeps a trailing space — no other case has a spaced Git directory.
// Windows cannot create a directory name that ends in a space.
test.skipIf(process.platform === "win32")(
  "a common directory that ends in a space keeps its hook files",
  async () => {
    const parent = await trackedTempDir("agent-loops-shared-git-space-", dirs);
    const repo = join(parent, "repo");
    const gitDir = join(parent, "git dir ");
    await execa("git", ["init", "--separate-git-dir", gitDir, repo]);
    await mkdir(join(gitDir, "hooks"), { recursive: true });
    await writeFile(join(gitDir, "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n");

    const state = await readSharedGit(repo);

    expect(Object.keys(state.hooks)).toEqual(["pre-commit"]);
  },
);

// Usefulness: verifies "the sample hooks that `git init` writes are not active hooks", so a stale
// sample never reads as a change.
test("a sample hook file is not reported", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  const hooks = join(repo, ".git", "hooks");
  await mkdir(hooks, { recursive: true });
  const changed = await changedBy(linked, () =>
    writeFile(join(hooks, "pre-push.sample"), "#!/bin/sh\n"),
  );
  expect(changed).toEqual([]);
});

// Usefulness: verifies "an added, retargeted, and removed remote is reported by name and never by
// URL", so a credentialed URL never reaches the envelope.
test("an added, retargeted, and removed remote is reported by name without its URL", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  await appendConfig(
    localConfig(repo),
    '[remote "origin"]\n\turl = https://example.test/a.git\n' +
      "\tfetch = +refs/heads/*:refs/remotes/origin/*\n" +
      '[remote "gone"]\n\turl = https://example.test/gone.git\n' +
      "\tfetch = +refs/heads/*:refs/remotes/gone/*\n",
  );

  const before = await readSharedGit(linked);
  // `git remote` writes: adding, retargeting, and removing a remote are the behavior under test.
  await execa("git", ["remote", "add", "extra", "https://user:token-9@example.test/x.git"], {
    cwd: linked,
  });
  await execa("git", ["remote", "set-url", "origin", "https://example.test/b.git"], {
    cwd: linked,
  });
  await execa("git", ["remote", "remove", "gone"], { cwd: linked });
  const after = await readSharedGit(linked);

  expect(diffSharedGit(before, after)).toEqual(["remote.extra", "remote.gone", "remote.origin"]);
  expect(JSON.stringify(after)).not.toContain("token-9");
});

for (const place of ["main", "linked"]) {
  // Usefulness: verifies "a change to the local core.hooksPath is reported even when a worktree
  // config overrides it" (issue #984 review): the effective value is the override, so a read of the
  // effective value alone hides the change.
  test(`a local core.hooksPath change under a worktree override is reported from the ${place} work tree`, async () => {
    const { repo, linked } = await createRepoWithLinkedWorkTree();
    const cwd = place === "main" ? repo : linked;
    await appendConfig(
      localConfig(repo),
      "[extensions]\n\tworktreeConfig = true\n[core]\n\thooksPath = local-a\n",
    );
    // `git config --worktree` writes the work tree's own config file, whose path differs for the
    // main and the linked work tree, and one value per scope keeps the override in effect.
    await gitConfig(["--worktree", "core.hooksPath", "worktree-a"], { cwd });

    const changed = await changedBy(cwd, () =>
      gitConfig(["--local", "core.hooksPath", "local-b"], { cwd }),
    );
    expect(changed).toEqual(["core.hooksPath"]);

    const worktreeChanged = await changedBy(cwd, () =>
      gitConfig(["--worktree", "core.hooksPath", "worktree-b"], { cwd }),
    );
    expect(worktreeChanged).toEqual(["core.hooksPath"]);
  });
}

// Usefulness: verifies requirement "a stalled hooks directory read ends at the deadline" (issue
// #1224): the deadline covers the whole read, not the `git` processes alone, so a canceled worker
// turn that reads the shared Git state after the cancel reports within the bound.
test("a stalled hooks directory read rejects at the deadline", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  fsFailure.stallReaddir = true;
  const started = Date.now();
  await expect(readSharedGit(linked, { deadlineMs: 500 })).rejects.toThrow(/500 ms/);
  expect(Date.now() - started).toBeLessThan(5_000);
});

// Usefulness: verifies requirement "the deadline aborts with the default abort reason" (#1269): the
// helper shared by three reads must not give the shared Git read a named error as its reason.
test("the deadline aborts the git calls with the default abort reason", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  fsFailure.stallReaddir = true;
  await expect(readSharedGit(linked, { deadlineMs: 500 })).rejects.toThrow(/500 ms/);
  expect(gitExit.signals.length).toBeGreaterThan(0);
  for (const signal of gitExit.signals) {
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toMatchObject({
      name: "AbortError",
      message: "This operation was aborted",
    });
  }
});

// Usefulness: verifies requirement "every git process of the read has ended when it rejects at its
// deadline" (issue #1315). A deadline that stops waiting without ending the git processes leaves
// them running past the end of a canceled turn.
// Process: the case runs fake git shims as children, so it reads their pids and their end.
test("every git process of the read has ended when the read rejects at its deadline", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  await withGitHangingAfter(0, async ({ shimDir, env }) => {
    let openDeadline;
    const deadlineGate = new Promise((resolve) => {
      openDeadline = resolve;
    });
    // The case waits out this 200 ms deadline because the deadline ending the hang is what it tests.
    const read = readSharedGit(linked, {
      deadlineMs: 200,
      deadlineStart: deadlineGate,
      env,
    }).catch((err) => err);
    // The gate starts the deadline only after both hung calls recorded their start (issue #1465).
    await pollUntil(async () => {
      const found = await shimCallRecords(shimDir);
      return found.length === 2 ? found : undefined;
    }, 10_000);
    openDeadline();
    const failure = await read;
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(/200 ms/);
    const records = await shimCallRecords(shimDir);
    expect(records).toHaveLength(2);
    try {
      // `readWithin` awaits both git reads before it throws (`src/lib/evidence/shared-git.mjs` line 50), so
      // the check needs no wait. An error other than ESRCH reads as alive and fails the test.
      for (const { pid } of records) expect(processExists(pid)).toBe(false);
    } finally {
      if (process.platform !== "win32") {
        for (const { pid } of records) await endOwnedProcess(pid, shimDir);
      }
    }
  });
}, 20_000);

// Usefulness: verifies "the read stops at the deadline" (issue #1224): a late hook `lstat` gets no
// `open` and no next hook. The dispatch has reported its result, so a late request outlives the turn.
test("no hook file system request starts after the deadline", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  for (let i = 0; i < 8; i += 1) await writeFile(join(repo, ".git", "hooks", `hook-${i}`), `#${i}`);
  // The delay and the deadline keep their ratio, so the ordering is the same at a lower cost.
  fsFailure.lstatDelayMs = 200;
  await expect(readSharedGit(linked, { deadlineMs: 500 })).rejects.toThrow(/500 ms/);
  const atDeadline = [...fsFailure.requests];
  expect(atDeadline).toContain("lstat");
  // The lstat in flight at the deadline is the last one that started.
  await fsFailure.delayedLstat;
  await new Promise((resolve) => setImmediate(resolve));
  expect(fsFailure.requests).toEqual(atDeadline);
}, 20_000);

describe("hook read cancellation (#1858)", () => {
  const sharedDirs = [];
  let linked;
  let replayCalls;

  beforeAll(async () => {
    const fixture = await createRepoWithLinkedWorkTree(sharedDirs);
    await writeFile(join(fixture.repo, ".git", "hooks", "hook-1"), "#!/bin/sh\nexit 0\n");
    linked = fixture.linked;
    gitReplay.record = [];
    await readSharedGit(linked);
    replayCalls = gitReplay.record;
    gitReplay.record = null;
    gitReplay.forwards = 0;
    resetFailureState();
  });

  afterAll(async () => {
    for (const dir of sharedDirs.splice(0)) await removePath(dir);
  });

  // Usefulness: verifies "a canceled hook read closes a handle that open resolves after the cancel"
  // (issue #1858): a leaked handle outlives the turn.
  test("a cancel during open closes the handle that opens later", async () => {
    gitReplay.calls = [...replayCalls];
    fsFailure.openDelayMs = 300;
    const controller = new AbortController();
    const read = readSharedGit(linked, { signal: controller.signal }).catch((err) => err);
    await pollUntil(() => (fsFailure.requests.includes("open") ? true : undefined), 5_000);
    controller.abort();
    const failure = await read;
    expect(failure).toMatchObject({ isCanceled: true });
    await fsFailure.delayedOpen;
    await pollUntil(() => (fsFailure.handleCloses > 0 ? true : undefined), 5_000);
    expect(fsFailure.handleCloses).toBe(1);
    expect(gitReplay.forwards).toBe(0);
  });

  // Usefulness: verifies "a stalled native hook stat does not hold the cancel rejection" (issue
  // #1858): a queued close must not delay the canceled read.
  test("a stalled native stat does not hold the cancel rejection", async () => {
    gitReplay.calls = [...replayCalls];
    let startDeadline;
    const statStarted = new Promise((resolve) => {
      startDeadline = resolve;
    });
    fsFailure.statDelayMs = 800;
    fsFailure.onStat = () => startDeadline();
    let rejectedBeforeStatResolved = false;
    const failure = await readSharedGit(linked, {
      deadlineMs: 200,
      deadlineStart: statStarted,
    }).catch((err) => {
      rejectedBeforeStatResolved = !fsFailure.statResolved;
      return err;
    });
    expect(failure.message).toMatch(/200 ms/);
    expect(rejectedBeforeStatResolved).toBe(true);
    await fsFailure.delayedStat;
    await pollUntil(() => (fsFailure.handleCloses > 0 ? true : undefined), 5_000);
    expect(fsFailure.handleCloses).toBe(1);
    expect(gitReplay.forwards).toBe(0);
  }, 20_000);
});

// Usefulness: verifies requirement "a turn signal and a deadline both stop the read" (issue #1224):
// passing both must not drop the turn signal.
test("a canceled turn signal stops a read that also has a deadline", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  const controller = new AbortController();
  controller.abort();
  await expect(
    readSharedGit(linked, { deadlineMs: 60_000, signal: controller.signal }),
  ).rejects.toMatchObject({ isCanceled: true });
});

// Usefulness: verifies "an unexpected `git config` exit is a read failure, not an empty state"
// (issue #984 review): an empty state read before or after a turn would report a false change.
test("a git config read that exits unexpectedly rejects", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  gitExit.code = 128;
  await expect(readSharedGit(linked)).rejects.toThrow(/config/);
});

// Usefulness: verifies a failed test-side git config call reports its exit code, stderr, and trace.
test("a failed test-side git config call reports its exit code, stderr, and trace", async () => {
  const repo = await createTempRepo();
  dirs.push(repo);
  const failure = await gitConfig(["--local", "invalid key", "value"], { cwd: repo }).catch(
    (err) => err,
  );
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toMatch(/exited with code [1-9]\d*/);
  expect(failure.message).toContain("does not contain a section");
  expect(failure.message).toContain("trace: built-in: git config");
});

// Usefulness: verifies a failure in the second read of changedBy prints its git config diagnostics.
test("a failed second read of changedBy prints its git config diagnostics", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  const include = join(repo, "config-dir-5274");
  await mkdir(include);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  let printed;
  try {
    await expect(
      changedBy(linked, () => gitConfig(["include.path", include], { cwd: repo })),
    ).rejects.toThrow(/exit 128/);
    printed = log.mock.calls.map((args) => args.join(" ")).join("\n");
  } finally {
    log.mockRestore();
  }
  expect(printed).toContain("fatal: bad config line");
  expect(printed).toContain("trace: built-in: git config");
});

// Usefulness: verifies only the failing git config call of a read is rerun, not the first call.
test("a failing git config call that is not the first is the one rerun", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  gitExit.code = 128;
  gitExit.matches = (args, options) => Boolean(options?.env?.GIT_DIR);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  let printed;
  try {
    await expect(readSharedGit(linked)).rejects.toThrow(/config/);
    printed = log.mock.calls.map((args) => args.join(" ")).join("\n");
  } finally {
    log.mockRestore();
  }
  expect(printed).toContain("recorded exit: 128");
  expect(printed.split("shared Git read diagnostics: git config ")).toHaveLength(2);
  expect(printed.split("shared Git read diagnostics: git ")).toHaveLength(2);
});

// Usefulness: verifies a config value in stdout never reaches the printed diagnostics.
test("a diagnostic rerun keeps a config value in stdout out of the log", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  const { env } = await tempGlobalConfig();
  const value = "synthetic-stdout-4821";
  await writeFile(env.GIT_CONFIG_GLOBAL, `[user]\n\tname = ${value}\n`);
  gitExit.code = 128;
  gitExit.matches = (args, options) => Boolean(options?.env?.GIT_DIR);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  let printed;
  try {
    await expect(readSharedGit(linked, { env })).rejects.toThrow(/config/);
    printed = log.mock.calls.map((args) => args.join(" ")).join("\n");
  } finally {
    log.mockRestore();
  }
  expect(printed).toContain("recorded exit: 128");
  expect(printed).not.toContain(value);
});

// Usefulness: verifies a hanging diagnostic rerun ends at its bound and keeps the read error (issue #2115), which no other case covers.
// Process: the diagnostic rerun spawns the hanging git double, and this case ends it.
test("a hanging diagnostic rerun ends at its bound and keeps the read error", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  await withGitHangingAfter(1, async ({ env }) => {
    gitExit.code = 128;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const started = performance.now();
    let printed;
    try {
      await expect(readSharedGit(linked, { env })).rejects.toThrow(
        /git config failed \(exit 128\)/,
      );
      printed = log.mock.calls.map((args) => args.join(" ")).join("\n");
    } finally {
      log.mockRestore();
    }
    const elapsed = performance.now() - started;
    expect(printed).toContain("git config -z --list --show-scope");
    expect(printed).toContain("timed out after 3000 ms");
    expect(elapsed).toBeLessThan(10_000);
  });
}, 15_000);

// Usefulness: verifies a stopped read reruns no git call, so a killed call cannot hang it.
test("a stopped read reruns no git call", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  const controller = new AbortController();
  controller.abort();
  gitExit.code = 128;
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  let printed;
  try {
    await expect(readSharedGit(linked, { signal: controller.signal })).rejects.toThrow();
    printed = log.mock.calls.map((args) => args.join(" ")).join("\n");
  } finally {
    log.mockRestore();
  }
  expect(printed).toContain("no git call exited non-zero");
  expect(printed).not.toContain("recorded exit: 128");
});

// Usefulness: verifies a failed product read prints its git config diagnostics and still rejects.
test("a failed product read prints its git config diagnostics and still rejects", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  const include = join(repo, "config-dir-8362");
  await mkdir(include);
  await gitConfig(["include.path", include], { cwd: repo });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  let printed;
  try {
    await expect(readSharedGit(linked)).rejects.toThrow(/exit 128/);
    printed = log.mock.calls.map((args) => args.join(" ")).join("\n");
  } finally {
    log.mockRestore();
  }
  expect(printed).toContain("128");
  expect(printed).toContain("fatal: bad config line");
  expect(printed).toContain("trace: built-in: git config");
});

// Usefulness: verifies a forced git rev-parse failure prints its stderr, exit code, and trace, without leaking stderr.
test("a forced git rev-parse failure prints its diagnostics and keeps stderr out of the error", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  const empty = await trackedTempDir("agent-loops-shared-git-rerun-", dirs);
  gitExit.code = 128;
  gitExit.subcommand = "rev-parse";
  gitExit.rerun = (record) => {
    record.cwd = empty;
  };
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  let printed;
  let failure;
  try {
    failure = await readSharedGit(linked).catch((err) => err);
    printed = log.mock.calls.map((args) => args.join(" ")).join("\n");
  } finally {
    log.mockRestore();
  }
  expect(printed).toContain("shared Git read diagnostics: git rev-parse --git-common-dir");
  expect(printed.split("shared Git read diagnostics: git ")).toHaveLength(2);
  expect(printed).toContain("recorded exit: 128");
  expect(printed).toMatch(/^exit: 128$/m);
  expect(printed).toContain("fatal: not a git repository");
  expect(printed).toContain("trace: built-in: git rev-parse");
  expect(failure).toBeInstanceOf(SnapshotError);
  expect(failure.message).toMatch(/rev-parse/);
  expect(failure.message).not.toMatch(/fatal|not a git repository/);
});

// Usefulness: verifies "a Git without `--show-scope` fails the read", so the caller warns and
// reports no change instead of a false one (issue #1387).
test("a git without --show-scope rejects the read", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  gitExit.code = 129;
  await expect(readSharedGit(linked)).rejects.toThrow(/config/);
});

// Usefulness: verifies "exit 1 from `git config` is the documented unset value, not a failure", so
// a repository with no hooksPath and no remote still reads.
test("a git config read that exits 1 for an unset key reads as empty", async () => {
  const { linked } = await createRepoWithLinkedWorkTree();
  const state = await readSharedGit(linked);
  expect(state.remotes).toEqual({});
});

// Usefulness: verifies "a failed shared Git read names only the failed operation and an exit code"
// (issue #984 review): git's stderr can carry a config value, here the path of an include.path
// entry, and the error reaches the warning log.
test("a failed read never carries git stderr or a config value", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  const include = join(repo, "secret-include-4821");
  await mkdir(include);
  // `git config` writes: the include path makes Git read the directory as a config file, which is
  // the failure under test.
  await gitConfig(["include.path", include], { cwd: repo });

  const failure = await readSharedGit(linked).catch((err) => err);
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toMatch(/exit 128/);
  expect(failure.message).not.toMatch(/secret-include-4821|fatal|warning/);
});

// Usefulness: verifies "a swapped order of two URLs of one remote is reported" (issue #984 review):
// the first URL is the one `git remote get-url` returns, so the order is part of the state.
test("a reordered value list of one remote key is reported by remote name", async () => {
  const { repo, linked } = await createRepoWithLinkedWorkTree();
  // `git remote` and `git config` writes: the order of the two URL values is the behavior under test.
  await execa("git", ["remote", "add", "origin", "https://example.test/a.git"], { cwd: repo });
  await execa("git", ["remote", "set-url", "--add", "origin", "https://example.test/b.git"], {
    cwd: repo,
  });

  const changed = await changedBy(linked, async () => {
    await gitConfig(["--unset-all", "remote.origin.url"], { cwd: repo });
    await gitConfig(["--add", "remote.origin.url", "https://example.test/b.git"], {
      cwd: repo,
    });
    await gitConfig(["--add", "remote.origin.url", "https://example.test/a.git"], {
      cwd: repo,
    });
  });
  expect(changed).toEqual(["remote.origin"]);
});

// Usefulness: verifies "a failed hook read names only the operation and the error code" (issue #984
// review): a Node file system error carries the path, and a hook path or a symlink target can carry
// a secret. The marker must stay out of the thrown error, its cause chain, and the text that the
// worker-turn warning is built from.
test.each(["readdir", "lstat", "open", "readlink"])(
  "a failed %s of the hooks directory never exposes the path",
  async (operation) => {
    // A plain repository is enough: the case reads only its hooks directory, so no linked work
    // tree is created.
    const repo = await createTempRepo();
    dirs.push(repo);
    const hooks = join(repo, ".git", "hooks");
    await mkdir(hooks, { recursive: true });
    await writeFile(join(hooks, "pre-push"), "#!/bin/sh\nexit 0\n");
    fsFailure.operation = operation;

    const failure = await readSharedGit(repo).catch((err) => err);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(new RegExp(`EACCES`));
    const exposed = [
      inspect(failure, { depth: null, showHidden: true }),
      JSON.stringify(failure, Object.getOwnPropertyNames(failure)),
      firstErrorLine(readableErrorText(failure)),
      String(failure.cause ?? ""),
    ].join("\n");
    expect(exposed).not.toContain(FS_MARKER);
    expect(failure.cause).toBeUndefined();
  },
);

// Usefulness: verifies "a read from a directory outside a repository fails", so the caller can warn
// and omit the field instead of reporting an empty, unchanged state.
test("reading outside a repository rejects", async () => {
  const dir = await trackedTempDir("agent-loops-shared-git-none-", dirs);
  await expect(readSharedGit(dir)).rejects.toThrow();
});
