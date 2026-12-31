# Closing block list rules

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this when `report` is null, when `reportMissingLabels` or `reportUnknownKeys` is present, or when a repair outcome is present.

## JSON report record

Each child response ends with one tagged JSON record. The record is a fenced block whose opening line holds the fence and its tag `agent-loop-report` at column 0, or one backslash directly before the fence when the response holds no exact tagged line. The block holds one JSON object with `conclusion`, `why`, `blockers`, `checks`, `notes`, and `deferred`; a reviewer record also holds `verdict`. Only whitespace follows the closing fence. If a child omits that fence, everything after the opening line must parse as one complete, valid report object. An init task still needs the closing fence. Prose, quoted text, and ordinary fenced code may come before the record.

A null record takes no repair turn. It carries `reportRepairOutcome: "not-run"` and `raw`, and `reportMissingLabels` names each required key that a parsed record lacks. An unknown key adds `reportUnknownKeys`, which names each unknown key and holds no response text; the parent names each unknown key in the follow-up prompt and asks for its content under an allowed key. The parent dispatches another turn of the same role (`role dispatch` in an interactive run) when it needs a report. A `report: null` envelope gets a `role dispatch` turn of the same role for the report record and keys in order, and no new work. The parent never uses `raw` as the report and never reads a verdict from it. Key the rule on the envelope field `report: null`, never on the child CLI.

For a reviewer follow-up, credit the restated verdict only when both the null-report reviewer turn and the follow-up have `reviewed.exact: true` and the same `reviewed.head` and `reviewed.digest`. Otherwise, when an `exact` value is not true, a `head` or `digest` differs, or either `reviewed` state is absent, treat the restated verdict as void and dispatch a full reviewer turn on the current state.

A report that parses but lacks a reviewer `checks` value or a `verdict` of `accept` is not accepted. A missing `verdict` yields `verdict`, and an accept without a non-empty `checks` value yields `checks`.

## Report text outside the record

A parsed worker or reviewer report can hold a value that points at response text outside the report record. One example is a `why` value that refers to text above. The runtime adds `reportOutsideBlockLabels`, which names each such label and holds no response text, for example `["Why"]`. A turn with no match carries no field. The report stays in the envelope, or becomes its excerpt over the limit, and the step stays charged.

Nothing outside the record exists, so a response with empty or whitespace-only text before the tagged opening line carries no field.

Dispatch one worker turn that asks for the named result inside the report record. On a reviewer envelope with the field, dispatch one reviewer turn for that named result inside the record.

The parent dispatches no restatement turn when the pointer names the content of another label of the same report that holds the result.

The detection is a heuristic over a small pattern list, anchored to a pointer to earlier response text. It reads a noun phrase whose `above` ends it, a verb before `above`, or a reference to the closing block. A word after `above`, such as `above target` or `above the limit`, reads as a comparison and stays out. A value that names a report label or `Verdict` stays inside the report. A pointer that the list misses stays undetected.

One documented worker exception returns no label. Exactly one label points outside the record, and the response text before the tagged opening line holds quoted text or at least two paragraphs. Quoted text is a blockquote line or a fenced code block. This exception sends the response or its excerpt over the limit once as `raw` in both envelopes. A reviewer turn has no exception, because its prompt bars every reference to text outside the record.

## Report values copied from the init task

A child can copy a value from a tagged record in the init task into its own report. The runtime compares each parsed report value with the value of the same key in a tagged record in the init task only. A report value equal to an init task record value of the same key adds `reportCopiedTaskLabels`. The field names each copied label, holds no response text, and gives `["Conclusion"]` as an example. A turn with no match carries no field.

A task with no tagged record supplies no comparison value.

Dispatch one turn of the same role that asks for the copied result, restated inside the report record. The task supplies no comparison value for a line inside a fence, an empty value, or a value of `none` or `n/a`. A correct report can hold `none`, so the field leaves it out. The comparison reads the same key only, and a value under another key stays out. A task `verdict` supplies no comparison, because `accept` is a normal reviewer answer. The field is a heuristic: an exact match costs one restatement turn.
