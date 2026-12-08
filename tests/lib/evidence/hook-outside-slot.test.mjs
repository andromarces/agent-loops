import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, expect, test } from "vite-plus/test";
import { readHooksOutsideSlot } from "../../../src/lib/evidence/hook-outside-slot.mjs";
import { removePath } from "../../fs-helpers.mjs";
import { createTempRepo } from "../../git-helpers.mjs";

const repos = [];
const remotes = [];
afterEach(async () => {
  for (const dir of repos.splice(0)) await removePath(dir);
  for (const dir of remotes.splice(0)) await removePath(dir);
});

const git = (cwd, args) => execa("git", args, { cwd });

// A copy of the run template with one active hook and an empty reflog, so only the commit or push
// of the case appears in the turn window. The hook is a no-op: the runtime reads its presence, not
// its effect.
async function repoWithHook(name) {
  const repo = await createTempRepo();
  repos.push(repo);
  const hooks = join(repo, ".git", "hooks");
  await mkdir(hooks, { recursive: true });
  const file = join(hooks, name);
  await writeFile(file, "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") await chmod(file, 0o755);
  await git(repo, ["reflog", "expire", "--expire=all", "--all"]);
  return repo;
}

const windowAroundNow = () => {
  const now = Date.now();
  return { startMs: now - 60_000, endMs: now + 60_000 };
};

// Usefulness: acceptance (#2184) — a hooked commit inside the turn window and outside every slot
// interval gives the field entry, so the runtime reports the hook it did not wrap. No other test
// reads the reflog evidence.
test("a hooked commit outside every slot interval is reported", async () => {
  const repo = await repoWithHook("pre-commit");
  await git(repo, ["commit", "--allow-empty", "-m", "outside"]);
  expect(await readHooksOutsideSlot({ cwd: repo, intervals: [], ...windowAroundNow() })).toEqual([
    "pre-commit HEAD",
  ]);
});

// Usefulness: acceptance (#2184) — the same hooked commit inside a recorded slot interval is not
// reported, so the field never flags a hook that a wrapper held a slot for.
test("a hooked commit inside a slot interval is not reported", async () => {
  const repo = await repoWithHook("pre-commit");
  await git(repo, ["commit", "--allow-empty", "-m", "inside"]);
  const now = Date.now();
  const intervals = [{ start: now - 60_000, end: now + 60_000 }];
  expect(await readHooksOutsideSlot({ cwd: repo, intervals, ...windowAroundNow() })).toEqual([]);
});

// Usefulness: acceptance (#2184) — a repository without a pre-commit hook is not reported, because
// the commit could not have run a hook test suite.
test("a commit in a repository with no hook is not reported", async () => {
  const repo = await createTempRepo();
  repos.push(repo);
  await git(repo, ["reflog", "expire", "--expire=all", "--all"]);
  await git(repo, ["commit", "--allow-empty", "-m", "no hook"]);
  expect(await readHooksOutsideSlot({ cwd: repo, intervals: [], ...windowAroundNow() })).toEqual(
    [],
  );
});

// Usefulness: acceptance (#2184) — a push through a local bare remote updates the remote-tracking
// reflog with "update by push", and a pre-push hook outside every interval names that ref. The
// remote is a local directory, so the case reaches no network.
test("a hooked push outside every slot interval names the remote-tracking ref", async () => {
  const repo = await repoWithHook("pre-push");
  const branch = (await git(repo, ["symbolic-ref", "--short", "HEAD"])).stdout.trim();
  const remote = await mkdtemp(join(tmpdir(), "hook-outside-slot-remote-"));
  remotes.push(remote);
  await git(remote, ["init", "--bare"]);
  await git(repo, ["remote", "add", "origin", remote]);
  await git(repo, ["push", "-u", "origin", branch]);
  expect(await readHooksOutsideSlot({ cwd: repo, intervals: [], ...windowAroundNow() })).toEqual([
    `pre-push refs/remotes/origin/${branch}`,
  ]);
});
