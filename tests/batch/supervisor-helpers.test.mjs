import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { expect, test } from "vite-plus/test";
import { removePath } from "../fs-helpers.mjs";
import { batchRepo } from "./supervisor-helpers.mjs";

// The session id of each traced Git process. A child of a Git process has a `/` in its id.
async function tracedSessions(dir) {
  return Promise.all(
    (await readdir(dir)).map(async (name) => {
      const [first] = (await readFile(join(dir, name), "utf8")).split("\n");
      return JSON.parse(first).sid;
    }),
  );
}

// Usefulness: the first case of each batch file pays for this setup inside its own time limit, so
// no other case checks that the pair works and that it costs no Git process.
test("the shared batch pair is ready to use and its setup starts no Git process", async () => {
  const trace = await mkdtemp(join(tmpdir(), "batch-setup-trace-"));
  const saved = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    const { main, remote: bare, base } = await batchRepo();
    expect(await tracedSessions(trace)).toEqual([]);

    // The control: one traced command, which also reads the remote through `origin`.
    const remote = await execa("git", ["ls-remote", "--symref", "origin"], { cwd: main });
    expect((await tracedSessions(trace)).filter((sid) => !sid.includes("/"))).toHaveLength(1);

    const isBare = await execa("git", ["rev-parse", "--is-bare-repository"], { cwd: bare });
    expect(isBare.stdout).toBe("true");

    const local = await execa(
      "git",
      ["rev-parse", "HEAD", "origin/HEAD", `origin/${base}`, `${base}@{upstream}`],
      { cwd: main },
    );
    const [head] = local.stdout.split("\n");
    expect(local.stdout.split("\n")).toEqual([head, head, head, head]);
    expect(remote.stdout.split("\n")).toEqual([
      `ref: refs/heads/${base}\tHEAD`,
      `${head}\tHEAD`,
      `${head}\trefs/heads/${base}`,
    ]);
  } finally {
    if (saved === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = saved;
    await removePath(trace);
  }
});
