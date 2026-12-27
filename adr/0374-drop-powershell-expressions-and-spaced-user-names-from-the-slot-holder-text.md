# 0374. Drop PowerShell expressions and spaced user names from the slot holder text

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0347](0347-keep-no-arrival-order-and-name-the-slot-holder.md). Every part that this section does not name stays in force.

- Decision 2, Value end: the rule that a value ends by the shell quoting rules. The replaced case is a `$env:NAME` or `${env:NAME}` assignment in a PowerShell script.
- Decision 2, Name end: the rule that an unquoted user name ends at white space. The replaced case is a home path at the start of a script in quotes or of a vector script.

## Date

2026-12-27

## Context

The slot record of ADR 0347 kept a part of a user name or of a value for some commands (issue #2689). For `pwsh -Command '/Users/jane Doe/x'`, it kept `Doe`. For `pwsh -c '$env:A = "x" + "y"'`, it kept `+ "y"`. The rules of ADR 0347 end an unquoted name and a value at white space there.

## Decision

1. **PowerShell statement.** In a PowerShell script, the value of a `$env:NAME` or `${env:NAME}` assignment ends with its statement. The script stands in quotes in a shell string, or it is one vector argument. The start of the value tells a command from an expression, because a command takes a word such as `-Raw` as an argument. When the end is in doubt, more text drops.
2. **Name at a script start.** Where a home path starts a script in quotes or a vector script, white space belongs to the user name. The name ends at the next slash, a line break, a quote, a backtick, or an operator. A word that starts with `-` or `$`, or that holds `=`, ends it too. So an option stays in the record, and an assignment there still loses only its value.
3. **Shell syntax before a shell name.** A shell name directly after a backtick, `<`, `>`, `)`, `{`, or `=` adds only the later-word cuts of `docs/reference/test-slot.md`. It changes no value end and no home path.
4. **Limits.** `docs/reference/test-slot.md` names the forms that still keep a part of a value or of a user name. The rules read only ASCII quotes and dashes, so a part of a value with curly quotes or long dashes can stay. A line break is a line feed, so a part of a value with a lone carriage return can stay too.

## Consequences

- The record loses more text. A whole expression drops, and so do the words after a user name with no slash.
- An expression stays in the record when the PowerShell command has no quotes, or when the expression continues in later shell words.
- A user name with an operator, a quote, or a later word that decision 2 excludes keeps that part.

## Alternatives

1. **Name both forms as limits only.** Not taken. The record then keeps a part of a user name or of a value.
2. **Parse the PowerShell script.** Rejected. It needs a parser dependency or a process for each record.
3. **Read each shell name after shell syntax as a script start.** Rejected. An added script quote can hide a value end or a cut that ADR 0347 gives.

## Authors

Andro Marces

## Links

- [Issue #2689](https://github.com/andromarces/agent-loops/issues/2689)
- [Pull request #2696](https://github.com/andromarces/agent-loops/pull/2696)
- Partially supersedes [ADR 0347](0347-keep-no-arrival-order-and-name-the-slot-holder.md)
- Code: `src/lib/slot-holder.mjs`
- Docs: `docs/reference/test-slot.md`
- Tests: `tests/lib/test-slot.test.mjs`
- [ADR Index](README.md)
