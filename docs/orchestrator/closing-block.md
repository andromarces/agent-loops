# Closing block list rules

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this when a child report holds a list, or when `report` is null and `raw` carries the response.

## JSON report record

A run started with `--report-format json` ends each child response with one tagged JSON record instead of the Markdown block. The record is a fenced block whose opening line holds the info string `agent-loop-report` at column 0, and the block holds one JSON object with `conclusion`, `why`, `blockers`, `checks`, `notes`, and `deferred`; a reviewer record also holds `verdict`. Only whitespace follows the closing fence. A null record takes no repair turn, carries `reportRepairOutcome: "not-run"` and `raw`, and the parent dispatches another turn of the same role when it needs a report.

In a `json` run, the child prompt asks for the JSON record and never for the Markdown label lines.

The list and Markdown shape rules below apply to a `markdown` run. The pointer and copied-task checks read the record values in a `json` run.

A block that lacks a required label is null, and `reportMissingLabels` names each missing label.

A child turn whose successful string response parses to a null report takes one repair turn in the same session. The repair asks for the closing block alone in a short canonical format and keeps the original findings, checks, and verdict. It runs inside the charged step, under the reviewer mutation check, and changes no work product. A reviewer repair runs under its own mutation check, so a write is still a mutation. A cancel that lands with a handled repair failure still ends the turn as a cancel. A repair that replaces the conversation keeps the replacement mark, so the next turn delivers the role preamble or task. The repair prompt, and the worker preamble, state that `Conclusion:` and `Why:` come first, in that order.

When a worker or reviewer envelope carries `report: null`, dispatch one `role dispatch` turn of the same role that asks only for the closing block of the previous turn, with the labels in order, and no new work. The parent never uses `raw` as the report and never reads a verdict from it. Key the rule on the envelope field `report: null`, never on the child CLI.

In a `json` run, a null-report follow-up asks for the JSON record instead of the Markdown labels.

For a reviewer follow-up, credit the restated verdict only when both the null-report reviewer turn and the follow-up have `reviewed.exact: true` and the same `reviewed.head` and `reviewed.digest`. Otherwise, when an `exact` value is not true, a `head` or `digest` differs, or either `reviewed` state is absent, treat the restated verdict as void and dispatch a full reviewer turn on the current state.

The repaired block is untrusted: a label that held a value must keep its normalized content, whatever list form it used. An absent label gains only a `none` finding, and a reviewer verdict must match an explicit original verdict. An explicitly empty label is not an absent label, so a repair may fill only a label that no line names and must leave an empty one empty. A repair never alters, adds, drops, or moves a word between labels; a value that holds no word, such as a dash, keeps the inherited comparison. The empty-label rule applies only when the parser returns per-label values for the original block; when the fold fails and the parser reads the raw block, the inherited comparison alone applies (issue #2015, [ADR 0169](https://github.com/andromarces/agent-loops/blob/main/adr/0169-name-the-outcome-of-a-repair-that-does-not-recover-a-block.md)). An accept needs a non-empty original value for every required label and for `Checks`, so an empty original label cannot become acceptance evidence. A lost or replaced session, a failed repair, a null repair, and a mismatched repair leave the original response in `raw`, and `reportRepairOutcome` names `not-run`, `failed`, `null`, or `mismatched` with no response text. A cancel during the repair ends the turn as a cancel on the original error path, with no result and no `raw`.

A report that parses but lacks the reviewer `Checks` line or the `Verdict` line takes no repair. `acceptanceFailure` rejects that report: a missing `Verdict` yields `verdict`, and an accept without a `Checks` line yields `checks`. The repair handles only a null report.

Each value of `report.notes` and `report.deferred` is one line, the label plain at column 0. A `- `
list or an ordered `N. ` list (a `-` or a number and a period at column 0, exactly one space U+0020, then the item) that directly follows a report
label line is that label's value, or joins the value that line already holds:
the markers drop and the items join into one line with `; `. A list under `Blockers: none` therefore reads `none; <item>`, never
`none`. The reviewer `Verdict:` line is no report label, so a list after it
stays unparseable.

Every nesting level folds the same way, each sub-item into its parent item. A sub-item line holds spaces U+0020 up to the parent item text column,
then a marker, one space U+0020, then the item. The indent is the parent text column: `- ` takes two spaces, `1. a` three, and `10. a` four. The sub-item directly after a `- ` or `N. ` item joins it with `, `, and several
consecutive sub-items fold the same way. So `- a`, two spaces then `- b`, and two spaces then `- c`
read `a, b, c`. A sub-item under `1. a` takes three spaces, so `1. a` and
`   - b` read `a, b`.

An ordered sub-item at the parent text column folds the same way. So `- a`, two spaces then `1. b`, and two spaces then `2. c` read `a, b, c`. A sub-item marker need not match the parent item or its sibling sub-items. An ordered sub-item that opens with a report label name or `Verdict` line stays unparseable.

An indented non-list line (ASCII spaces or tabs, then text) directly after an item or its sub-items folds into that item with a space, so `- a`, `  - b`, and `  more` read `a, b more`. An indented line never folds when it reads as a label line: after NFKC normalization, it skips every leading character that is no letter or digit and one optional number, then holds a report label name or `Verdict`, any case, optional whitespace, and a character that is no letter, digit, or whitespace. Any colon variant (`:`, `：`, `∶`), any other separator, and any count or kind of markup around the name then refuse (`**Verdict:** x`, `Verdict***: x`, `1 Verdict: x`, and `> Verdict： x` after two spaces are examples), so the items after it stay unparseable lists. A label word that a letter follows (`Notes about x`), or whitespace and then a letter (`Why this matters:`), is prose and folds. An indented list line there is no continuation and stays unparseable.

The run ends at the first line that is not a `- ` or `N. ` item, a sub-item, or an indented continuation
line. A blank line or unindented prose inside a list breaks it.

When the block does not parse, the parser reads it again with every named blank line left out in
one pass. A named blank line is one blank or whitespace-only line inside the block, after its start
and before its final `Verdict:` line or end, directly between a list item, sub-item, or continuation
of a list that starts directly under a label line (or after one blank line) and an indented
continuation line. A later blank may cross an earlier removed one to reach the list start. A blank
under a bare heading, in prose, or before the block stays. The retry removes each whole line with its
own terminator and changes no other byte, so a CRLF report keeps its line endings. It applies the
same rules. So `- a`, a line of two spaces, `  more`, and `- b` read `a more; b`, while
the same lines without `- b` read `a`, because the first parse already succeeds. The parser reads
the block first unchanged, before the retry. The retry never runs when any line reads as a `Verdict` line
other than the block's own final
column-0 `Verdict:` label line, whatever its indentation or item form, so a hidden rejection keeps
the block unparseable.

Under a `Label:` line, after the label value, any number of sections follow, with one blank line
before each. A section is a bare dash list, or a prose lead with its dash list. A run under one
label folds when a plain prose paragraph with no list is followed by a plain prose lead with its
dash list: the paragraph joins as `; <prose>`, and its lines join with a space. Shape 2's two-line
paragraph is that paragraph. A plain prose line for this run starts at column 0 with a Unicode
letter or digit, holds at least one letter, is no list item, and ends with no pipe. That excludes
`<`, `[`, `|`, `>`, `#`, `=`, `-`, `*`, `_`, a backtick, and a fence. Any other line starts no
such run. A paragraph followed by a bare dash list and no prose lead keeps the first-parse result, a bold
lead after a paragraph keeps the first-parse result, and a two-line paragraph after the lead followed by a
separate bare dash list also keeps the first-parse result. The lead follows the prose-lead rules, the whole-line bold
heading included. The list sits directly under the
lead, or after one blank line when the lead is plain prose. A section needs exactly one blank line
before it. Two blank lines, or no blank line before it, start no new section, so the existing rules
decide that shape.

The label's own list sits directly under the label or after one blank line. It takes dash or
ordered items. The items join the label value with `; `, so `Why: x`, a blank line, and `- a` read
`x; a`. An empty `Notes:` reads `a`. A bare dash section joins the same value after one blank line,
so `- a`, a blank line, and `- b` read `a; b`.

A prose lead joins the label value after one blank line. The prose line comes next, and its `- `
list sits directly under it or after one blank line. The list takes dash items only. An ordered
list there stays unparseable.

The prose and its list join the value of the label just above, as `; <prose>: <items>`. The prose
drops a trailing colon first, so `Why: x`, a blank line, `Design settled:`, and `- a` read
`x; Design settled: a`. A plain prose line starts with no whitespace (a nonbreaking or
ideographic space counts), `*`, `_`, a backtick, `>`, or `#`. It is no list, and it holds no report
label name or `Verdict` before any run of marks, whitespace, and a colon. A
whole-line bold heading is the one `*` exception. `**Reviewer notes.**` above `- a`
reads `**Reviewer notes.**: a`.

A report label name or `Verdict` in the line still blocks the fold, with any run of marks, optional
whitespace, and a colon. A `**bold** note` line with trailing text is no heading. A `*` line, a decorated or malformed label, and a `Verdict` line never introduce the list.

A paragraph holds a bold lead and more prose on the same line. Under a `Label:` line, its own dash
list between two labels makes the block unparseable: put the paragraph and its list under one label.

Put quoted or multi-paragraph text before the closing block, not inside it, and refer to it from one
label with a short line. The label keeps the short result that the parent reads. Under a `Label:`
line, a quoted paragraph alone supplies no value, and a dash list directly under a quoted prose
line makes the block unparseable. A quoted line under a lone heading supplies the value instead unless it reads as a label line.

A column-0 label line whose name and colon sit inside `**...**` is that label, for example
`**Blockers:** none`. Only the six report labels gain this form, so `**Rule:**`
stays text. `**Blockers**:` with the colon outside the bold still makes the block unparseable.
A report label of any shape inside a fenced code block stays text and supplies no value.

A column-0 line that holds only `**Label**`, with no colon and no other text, is that label too. The lines under it supply its value as they do for the plain form.

A column-0 line that holds only `Label`, with no colon and no other text, is that label too. A lone heading reads as its `Label: <first line>` form: the non-blank lines directly under it supply its value, joined with a space, so `Conclusion` above two prose lines reads them as one value, and a quoted line under it becomes the value unless it reads as a label line. The label and list rules of this file then apply to the lines under it. A blank line, a list, a Markdown table row, or another label line ends the value, so a table under the heading stays unparseable. A line that merely contains a pipe, such as a shell pipeline, stays part of the value. A line inside a fenced code block stays text. A label name with trailing text stays prose. So does a lone label name in earlier prose, or in a response with no `Conclusion` line: the form reads from the last `Conclusion:` line or lone `Conclusion` line to the end, and no earlier line supplies a value.

When no `Conclusion` line exists in any form, the non-blank plain prose line directly before the
first report label with a colon outside a fence becomes `Conclusion`; a lone heading directly there
supplies its own name instead. Earlier prose stays out of the report. A block with no known
label, or with no such prose line, stays unparseable. A duplicate bold label keeps the
last-occurrence-wins rule.

A bold-lead narration paragraph directly above the first label supplies no conclusion line. The
nearest plain prose line above that narration becomes `Conclusion` instead. All
narration lines above the block stay out of the report.

A lone required label line or a lone `Verdict:` line directly above `Conclusion:`, with only blank
lines between, also joins the block. So `**Blockers:** none` in its own paragraph before
`Conclusion:` still parses. That label must appear once in the response outside a fence. A label in
earlier prose, in a blockquote, or in a fenced code block stays out and neither starts nor extends
the block. A label repeated inside the block keeps its last occurrence. A `Verdict:` line inside the
block still governs over one above it.

A `Verdict:` line inside a fenced code block supplies no verdict. A response whose only `Verdict:`
line sits in a fence has none.

A response whose bold labels are needed to parse fails closed into `raw` when its OpenCode
response has more than one unidentified part. The guard reads the retried bold and plain parses of
the same text, so a bold report with a named gap still fails closed. The report is null in that
case. A single-part response, and every response whose labels use only the `Label:` form or the lone
`Label` form, keeps its result.

A `- ` item or sub-item that opens with a report label name, plain or bold, for example
`- Notes: ran` or `- **Deferred:** later`, is item text when it sits inside a run that folds under a label. The same line outside such a run, and any other decorated label,
makes the block unparseable (issues #1006 and #2013). A prose line directly after a `Label:` line
with no blank line leaves its list unfolded, so the block stays unparseable. Under that form, a
second prose line before the list, and a list under prose after the reviewer `Verdict:` line, stay
unparseable too, and so does a list that a later repeat of the label shadows.

Any other list in the closing block makes the block unparseable, so the list surfaces
through `raw` instead of being dropped. Examples are bullets after the reviewer `Verdict:` line,
a list outside any label, and a bullet with no space after the marker (`-item`, `*item`). A
separator other than one space (a tab, a nonbreaking space, two spaces) also fails, even under
an empty label. A `*` or `+` bullet and an `N)` item fail too. An ordered item under a plain
prose section below a `Label:` line fails as well. An indented bullet with no parent item or another indent width fails as well. A bold heading line that groups a `- ` list
outside the fold rule above fails too.

A child that mirrors the parent prompt's ordered list still puts the list under a label. An indented
or decorated colon-bearing label does the same. A label occurrence that a later repeat shadows drops a
list that the repeat shadows. A non-list line, for example a closing sentence, does not make the
block unparseable.

A `*` line is not always a
list, and one shape is the case that matters here: a `*` line whose closing
`*` a letter precedes, where the character right after the close is not a word
character or `*`, and where nothing glued from that character on is a letter
or an ASCII digit, for example `*file*` or `*use a* b`. Such a line is
dropped without `raw` under a `Label:` line, and every matching line there
drops the same way, so the block still parses with the text gone; a matching
line that keeps a list from folding, that follows a bare dash section, or that
follows a prose lead whose list sits after one blank line, makes the block
unparseable instead. A lone heading takes a matching line in its value run as
its value.

A `*` line that is not the dropped shape above either is a list and blanks the block, for example
`*item`, `* item`, or `*file*.mjs`, or is not a list and drops as prose under a `Label:` line, for
example `**bold** note`, with the same refusals. Under a `Label:` line, a whole-line bold heading,
such as `**Reviewer notes.**`, can fold as a prose lead instead. A lone heading takes such a
non-list line in its value run as its value.

A table pair is a line with a `|` and a delimiter row directly below it. A Markdown table in the block makes it unparseable: put tabular data in `- ` items, one row per item.

## Report text outside the block

A parsed worker or reviewer report can hold a label that points at response text outside the closing block. One example is `Why: the inference above`. The runtime adds `reportOutsideBlockLabels`, which names each such label and holds no response text, for example `["Why"]`. A turn with no match carries no field. The report stays in the envelope unchanged, and the step stays charged.

Nothing outside the block exists, so a response with empty or whitespace-only text before the block carries no field.

Dispatch one worker turn that asks for the named result inside the closing block. On a reviewer envelope with the field, dispatch one reviewer turn for that named result inside the block.

The parent dispatches no restatement turn when the pointer names the content of another label of the same report that holds the result.

The detection is a heuristic over a small pattern list, anchored to a pointer to earlier response text. It reads a noun phrase whose `above` ends it, a verb before `above`, or a reference to the closing block. A word after `above`, such as `above target` or `above the limit`, reads as a comparison and stays out. A value that names a report label or `Verdict` stays inside the block, for example `Why: as shown above in Conclusion` or `Why: As listed above in Checks: all three jobs passed`. A folded item lead is an unformatted or bold report label name and a colon that starts a dash item, at any nesting depth, including a dash item that follows a prose line. The check reads one text per label: the folded value with each item's own lead left out, built as diagnostic text for this check. Its separators and lead markup can differ from the folded value, so it is no copy of the value. A continuation line stays in the item text it continues. A pointer inside an item keeps its signal, and a label name anywhere else in that text keeps the whole value internal. A label name inside prose text, after a colon or any other punctuation included, stays an internal reference, and so does a name in another item's text. A code-formatted name in inline text also stays an internal reference. A pointer that the list misses stays undetected.

One documented worker exception returns no label. Exactly one label points outside the block, and the response text before the block holds quoted text or at least two paragraphs. Quoted text is a blockquote line or a fenced code block. This exception sends the full response once as `raw` in both envelopes. The report stays in the envelope unchanged, and the step stays charged. A reviewer turn has no exception, because its prompt bars every reference to text outside the block.

## Report values copied from the init task

A child can copy the `Init task:` label lines as plain lines at column 0. The parser cannot tell that shape from a valid block, so the report holds task values. The runtime compares each parsed report value with the value of the same label in the init task. When the report comes from the retry, the comparison reads the task value both with the first parse and with the retry parse, and a report value equal to either counts as a copy. A report value equal to an init task value of the same label adds `reportCopiedTaskLabels`. The field names each copied label, holds no response text, and gives `["Conclusion"]` as an example. A turn with no match carries no field.

Dispatch one turn of the same role that asks for the copied result, restated inside the closing block. The task supplies no comparison value for a line inside a fence, an empty value, or a value of `none` or `n/a`. A correct report can hold `none`, so the field leaves it out. The comparison reads the same label only, and a value under another label stays out. A task `Verdict:` line supplies no comparison, because `accept` is a normal reviewer answer. The field is a heuristic: an exact match costs one restatement turn.
