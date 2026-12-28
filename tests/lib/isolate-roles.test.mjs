import { expect, test } from "vite-plus/test";
import {
  isolateCliRefusal,
  isolateRolesRefusal,
  normalizeStoredIsolateRoles,
  parseIsolateRoles,
} from "../../src/lib/isolate-roles.mjs";
import { isolateAgents } from "../../src/agents/index.mjs";

// Usefulness: verifies normalization trims names, drops duplicates, and keeps one fixed role order.
test("parseIsolateRoles trims, deduplicates, and orders role names", () => {
  expect(parseIsolateRoles(" reviewer, worker ,worker ")).toEqual(["worker", "reviewer"]);
  expect(parseIsolateRoles("reviewer,orchestrator,worker")).toEqual([
    "orchestrator",
    "worker",
    "reviewer",
  ]);
  expect(parseIsolateRoles("worker")).toEqual(["worker"]);
});

// Usefulness: verifies an empty list, empty name, or unknown name is refused with the accepted names.
test("parseIsolateRoles refuses an empty list, empty name, or unknown role", () => {
  for (const value of ["", " , ", "worker,", "bogus"]) {
    expect(() => parseIsolateRoles(value)).toThrow(/orchestrator, worker, reviewer/);
  }
});

// Usefulness: verifies the role parser accepts only child roles and names the accepted role set.
test("parseIsolateRoles refuses orchestrator for role dispatch", () => {
  expect(() =>
    parseIsolateRoles("worker,orchestrator", { allowed: ["worker", "reviewer"] }),
  ).toThrow(/orchestrator/);
  try {
    parseIsolateRoles("orchestrator", { allowed: ["worker", "reviewer"] });
  } catch (err) {
    expect(err.message).toContain("worker, reviewer");
  }
});

// Usefulness: verifies stored values are validated strictly, so malformed state is never ignored.
test("normalizeStoredIsolateRoles reads absent as none and refuses malformed values", () => {
  expect(normalizeStoredIsolateRoles(undefined)).toEqual([]);
  expect(normalizeStoredIsolateRoles(null)).toEqual([]);
  expect(normalizeStoredIsolateRoles(["worker", "reviewer"])).toEqual(["worker", "reviewer"]);
  for (const value of ["worker", ["bogus"], ["worker", "worker"], ["reviewer", "worker"], [1]]) {
    expect(() => normalizeStoredIsolateRoles(value)).toThrow(/isolateRoles/);
  }
});

// Usefulness: verifies the shared CLI refusal names the role and CLI and accepts only verified CLIs.
test("isolateCliRefusal names the role and CLI for an unverified CLI", () => {
  expect([...isolateAgents]).toEqual(["claude"]);
  expect(isolateCliRefusal("worker", "claude")).toBeNull();
  for (const cli of ["codex", "agy", "copilot", "opencode"]) {
    const refusal = isolateCliRefusal("reviewer", cli);
    expect(refusal).toContain("reviewer");
    expect(refusal).toContain(cli);
    expect(refusal).toContain("--isolate-roles");
  }
  const fallback = isolateCliRefusal("the fallback reviewer", "agy");
  expect(fallback).toContain("fallback reviewer");
  expect(fallback).toContain("agy");
});

// Usefulness: verifies a named role without a CLI is refused, and a supported role list passes.
test("isolateRolesRefusal requires a CLI for every named role", () => {
  const missing = isolateRolesRefusal(["worker"], { worker: null, reviewer: "claude" });
  expect(missing).toContain("--isolate-roles requires --worker");
  expect(
    isolateRolesRefusal(["worker", "reviewer"], { worker: "claude", reviewer: "agy" }),
  ).toContain("reviewer");
  expect(
    isolateRolesRefusal(["worker", "reviewer"], { worker: "claude", reviewer: "claude" }),
  ).toBeNull();
});
