# 0434. Read a complete report at the end of a child response

## Status

proposed

## Date

2026-12-31

## Context

In [issue #2857](https://github.com/andromarces/agent-loops/issues/2857), a worker twice ended its response at the last brace of a valid report. The parent spent a second turn asking for a report it had already received. The envelope held `report: null` both times.

## Decision

For a child response with one tagged opening line outside other fences and no closing fence, read the rest of the response as the record body. Run the same JSON, duplicate-key, schema and reviewer verdict checks as for a closed record. The opening-line rules stay the same.

An init task can include instructions after the record. It still needs a closing fence to separate them.

This changes only the closing fence requirement for child responses in [ADR 0190](0190-replace-the-markdown-closing-block-with-a-json-report-record.md) decision 1 and [ADR 0304](0304-accept-one-escaped-report-record-opening-line.md) decision 2.

## Consequences

A complete record can end at its last brace or with JSON whitespace. A truncated object, trailing prose, a second object or a second tagged opening line still gives no report. The envelope and prompts stay the same.

## Alternatives

Naming the missing fence in the envelope would explain a refusal but would still cost the parent another turn. Searching for a closing brace would risk dropping text after the object.

## Authors

4onv with OpenAI Codex

## Links

- [Issue #2857](https://github.com/andromarces/agent-loops/issues/2857)
- [Record parser](../src/lib/report-record.mjs)
- [Parser tests](../tests/lib/report-record.test.mjs)
- [ADR index](README.md)
