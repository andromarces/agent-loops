import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { bodyLocksRoot, rootPins, tmpRoot } from "../../src/lib/root-pins.mjs";

const NAME = "AGENT_LOOP_TMP_ROOT_TEST";
const BODY_LOCKS = "AGENT_LOOP_BODY_LOCKS_ROOT";
afterEach(() => {
  delete process.env[NAME];
  delete process.env[BODY_LOCKS];
});

// Usefulness: the three machine-wide roots share this rule, so a set variable wins and an unset or
// empty one falls back to the leaf under the temporary directory.
test("tmpRoot returns the resolved override, else the leaf under the temporary directory", () => {
  const fallback = join(tmpdir(), "agent-loops", "leaf");
  expect(tmpRoot(NAME, "leaf")).toBe(fallback);
  process.env[NAME] = "";
  expect(tmpRoot(NAME, "leaf")).toBe(fallback);
  process.env[NAME] = "relative-root";
  expect(tmpRoot(NAME, "leaf")).toBe(resolve("relative-root"));
});

// Usefulness: acceptance (#2185) — the parent pins one absolute body-lock root for every override
// form, so child turns with different temporary directories inherit the same lock root.
test("rootPins always pins one absolute body-lock root", () => {
  const saved = process.env[BODY_LOCKS];
  try {
    for (const value of [undefined, "", "relative-body-locks", join(tmpdir(), "abs-body-locks")]) {
      if (value === undefined) delete process.env[BODY_LOCKS];
      else process.env[BODY_LOCKS] = value;
      const pin = rootPins()[BODY_LOCKS];
      expect(isAbsolute(pin), String(value)).toBe(true);
      expect(pin).toBe(bodyLocksRoot());
    }
    process.env[BODY_LOCKS] = "relative-body-locks";
    expect(rootPins()[BODY_LOCKS]).toBe(resolve(tmpdir(), "relative-body-locks"));
  } finally {
    if (saved === undefined) delete process.env[BODY_LOCKS];
    else process.env[BODY_LOCKS] = saved;
  }
});
