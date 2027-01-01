# 0434. Read a complete report at the end of a child response

## Status

accepted

## Date

2026-12-31

## Supersedes

This ADR partially supersedes [ADR 0190: Replace the Markdown closing block with a validated JSON report record](0190-replace-the-markdown-closing-block-with-a-json-report-record.md) and [ADR 0304: Accept one escaped report record opening line](0304-accept-one-escaped-report-record-opening-line.md).

| Old decision        | Replaced part                                                                | Replaced by | In force                                                                                                                                                                                                                                      |
| ------------------- | ---------------------------------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADR 0190 decision 1 | The requirement that a child response closes its record with a closing fence | ADR 0434    | One JSON object in the block, whitespace only after a closing fence that is present, prose and quoted text before the record, the outside-every-fence rule, no other unfenced tagged opening line, and the opening line as ADR 0304 states it |
| ADR 0304 decision 2 | The same closing fence requirement for a child response                      | ADR 0434    | One tagged opening line, whitespace only after a closing fence that is present, the closed schema, the competing-verdict check, no added envelope field, and no prompt text change                                                            |

Every other decision of both ADRs stays in force. An init task still needs the closing fence.

## Context

In [issue #2857](https://github.com/andromarces/agent-loops/issues/2857), a worker twice ended its response at the last brace of a valid report. The parent spent a second turn asking for a report it had already received. The envelope held `report: null` both times.

## Decision

For a child response with one tagged opening line outside other fences and no closing fence, read the rest of the response as the record body. Run the same JSON, duplicate-key, schema and reviewer verdict checks as for a closed record. The opening-line rules stay the same.

An init task can include instructions after the record. It still needs a closing fence to separate them.

## Consequences

A complete record can end at its last brace or with trailing whitespace that JavaScript `trimEnd` removes. A truncated object, trailing prose, a second object or a second tagged opening line still gives no report. The envelope and prompts stay the same.

A transcript from an earlier version can hold a last reviewer record with no closing fence and a saved gate with no accept. When the replay reads an accept from that record, `--continue-from` finds a mismatch and resets the gate, which costs a reviewer turn and gives no accept.

## Alternatives

Naming the missing fence in the envelope would explain a refusal but would still cost the parent another turn. Searching for a closing brace would risk dropping text after the object.

## Authors

4onv with OpenAI Codex

## Links

- [Issue #2857](https://github.com/andromarces/agent-loops/issues/2857)
- [Pull request #2858](https://github.com/andromarces/agent-loops/pull/2858)
- [Record parser](../src/lib/report-record.mjs)
- [Parser tests](../tests/lib/report-record.test.mjs)
- [ADR index](README.md)
