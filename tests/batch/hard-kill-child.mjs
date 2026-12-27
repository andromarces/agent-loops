// The real processes of the hard-kill recovery test. `--supervisor` runs one batch, and `--edit` is
// the worker process that leaves work and then waits. Any other argument list runs the headless CLI
// with fake agents. `HARD_KILL_DIR` holds the files that the processes and the test share. Each
// process ends itself after a fixed time, so a failed start leaves no process.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const HARD_KILL_CHILD = fileURLToPath(import.meta.url);

// Longer than a passing case, and shorter than its time limit.
const LIFETIME_MS = 90_000;

/** The process ids that the processes of the kill phase recorded at their start. */
export const hardKillPids = (dir) =>
  readdirSync(dir).flatMap((name) => (name.startsWith("pid-") ? [Number(name.slice(4))] : []));

/** The files of one case: the edits mark, the worker process id, and the resumed worker prompt. */
export const hardKillFiles = (dir) => ({
  ready: join(dir, "ready.json"),
  prompt: join(dir, "resumed-worker-prompt.txt"),
});

/** A gh double for one open issue. Its pull request exists once the worker process pushed. */
export function hardKillGh(dir) {
  const reply = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
  return async (args) => {
    const [area, verb] = args;
    if (area === "issue" && verb === "view") {
      return reply({
        state: "OPEN",
        title: "An issue title",
        body: "## Acceptance\n\n- one check\n",
        blockedBy: { nodes: [] },
        closedByPullRequestsReferences: [],
      });
    }
    // The issue number names no pull request.
    if (area === "pr" && verb === "view" && args.includes("number")) {
      return {
        status: 1,
        stdout: "",
        stderr: "Could not resolve to a PullRequest with the number.",
      };
    }
    if (area === "pr" && verb === "list") {
      const { ready } = hardKillFiles(dir);
      if (!args.includes("--head") || !existsSync(ready)) return reply([]);
      const { pushed, base } = JSON.parse(readFileSync(ready, "utf8"));
      return reply([
        {
          number: 1,
          state: "OPEN",
          headRefOid: pushed,
          isCrossRepository: false,
          baseRefName: base,
        },
      ]);
    }
    if (area === "repo" && verb === "view") {
      return reply({ nameWithOwner: "o/r", url: "https://github.com/o/r" });
    }
    if (area === "api" && /\/pulls\?/.test(args[1] ?? "")) return reply([]);
    return { status: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
}

// The worker process: one pushed commit, one commit that stays local, a staged edit, an unstaged
// edit, and an untracked file.
function leaveWork(base) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  const commit = (file) => {
    writeFileSync(file, `${file}\n`);
    git("add", file);
    git("commit", "-m", file);
  };
  commit("pushed.txt");
  git("push", "origin", branch);
  const pushed = git("rev-parse", "HEAD");
  commit("local.txt");
  writeFileSync("pushed.txt", "unstaged edit\r\n\u00e9\n");
  writeFileSync("staged.txt", "staged edit\n");
  git("add", "staged.txt");
  writeFileSync("untracked.txt", "untracked edit, no newline");
  const { ready } = hardKillFiles(process.env.HARD_KILL_DIR);
  writeFileSync(`${ready}.tmp`, JSON.stringify({ pid: process.pid, pushed, base }));
  renameSync(`${ready}.tmp`, ready);
  setInterval(() => {}, 1000);
}

// The fake agents of one headless run. The first run never ends its worker turn.
function fakeAgents(base) {
  const resumed = process.env.HARD_KILL_PHASE === "resume";
  let turns = 0;
  return {
    codex: {
      async run(state) {
        state.sessionId ??= "orchestrator-session";
        turns += 1;
        return resumed && turns > 1
          ? JSON.stringify({ action: "abort", reason: "the test ends here" })
          : JSON.stringify({ action: "run_worker", prompt: "work" });
      },
    },
    claude: {
      async run(state, prompt, { cwd }) {
        state.sessionId ??= "worker-session";
        if (resumed) {
          writeFileSync(hardKillFiles(process.env.HARD_KILL_DIR).prompt, prompt);
          return '```agent-loop-report\n{"conclusion":"ok","why":"ok","blockers":[]}\n```';
        }
        const editor = spawn(process.execPath, [HARD_KILL_CHILD, "--edit", base], {
          cwd,
          stdio: "ignore",
        });
        return new Promise((_, reject) => {
          editor.on("exit", (code) => reject(new Error(`the worker process ended with ${code}`)));
        });
      },
    },
    agy: { run: async () => "unused" },
  };
}

async function start(argv) {
  const dir = process.env.HARD_KILL_DIR;
  setTimeout(() => process.exit(1), LIFETIME_MS).unref();
  // A resumed run ends on its own, so its id is not one to kill later.
  if (process.env.HARD_KILL_PHASE === "kill") writeFileSync(join(dir, `pid-${process.pid}`), "");
  if (argv[0] === "--edit") return leaveWork(argv[1]);
  if (argv[0] === "--supervisor") {
    const { runBatch } = await import("../../src/batch/supervisor.mjs");
    const [, preparedFile, runsRoot] = argv;
    await runBatch({
      prepared: JSON.parse(readFileSync(preparedFile, "utf8")),
      runsRoot,
      gh: hardKillGh(dir),
      deps: { cliPath: HARD_KILL_CHILD, notifier: async () => ({ ok: true }) },
    });
    return undefined;
  }
  const { main } = await import("../../src/cli.mjs");
  return main(argv, fakeAgents(process.env.HARD_KILL_BASE), { gh: hardKillGh(dir) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await start(process.argv.slice(2));
}
