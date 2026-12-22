# 0305. Accept 8 or 32 hex characters in the pnpm probe file

## Status

accepted

Partially supersedes [ADR 0291: Leave the pnpm probe file out of the in-turn field](0291-leave-the-pnpm-probe-file-out-of-the-in-turn-field.md) decision 1's hex-length rule. ADR 0291's end-of-turn ENOENT condition and its end-state rule stay in force.

## Date

2026-12-22

## Context

pnpm writes a probe file named `_tmp_<pid>_<hex characters>` in its current directory and removes it at once. ADR 0291 left out only the 8-character form, from a measurement of pnpm 12.29.0. pnpm 11.4.0 bundles `path-temp` 3.0.0, whose `uniqueString()` returns 32 hex characters (issue #2483). A worker turn that runs pnpm 11.4.0 in the main work tree therefore reports the probe file in `mainWorkTreeChangedInTurn` with no work tree edit.

## Decision

1. **Two accepted lengths.** `PNPM_PROBE_FILE` in `src/lib/evidence/main-work-tree-watch.mjs` stays anchored and accepts exactly 8 or exactly 32 lowercase hex characters after the pid: `^_tmp_\d+_(?:[0-9a-f]{8}|[0-9a-f]{32})$`. Uppercase hex, a nested path, and any other length stay reported.
2. **Unchanged end state.** The end-of-turn ENOENT condition of ADR 0291 and its handling of a file that is present before or after the turn stay as they are.

## Consequences

- A pnpm 11.4.0 probe file of 32 hex characters that is absent at the turn end leaves no `mainWorkTreeChangedInTurn` entry.
- The 8-character form of pnpm 12.29.0 keeps its exception.
- A 16- or 33-character near miss stays reported.

## Alternatives

1. **Accept every even hex length.** Rejected. It hides near misses that the contract keeps, with no measured source.
2. **Match any hex length of 8 or more.** Rejected. It hides a nested path and a longer near miss that no pnpm version writes.

## Authors

Andro Marces

## Links

- [Issue #2483](https://github.com/andromarces/agent-loops/issues/2483)
- [Pull request #2493](https://github.com/andromarces/agent-loops/pull/2493)
- [ADR 0291](0291-leave-the-pnpm-probe-file-out-of-the-in-turn-field.md) (decision 1 partially superseded)
- Implementation: `startMainWorkTreeWatch` in `src/lib/evidence/main-work-tree-watch.mjs`
- Documented in [runtime advisory fields](../docs/orchestrator/runtime-advisory-fields.md)
- [ADR Index](README.md)
