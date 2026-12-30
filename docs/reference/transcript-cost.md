# Transcript cost report

`scripts/transcript-cost.mjs` reports context growth, cache use, and API-equivalent cost from saved transcripts.
It is a script of a repository clone, not an `agent-loop` command.
It opens its inputs for reading only and writes one JSON object to stdout. It calls no service.

## Run it

```bash
node scripts/transcript-cost.mjs [--log <file>] <input>...
```

An input is one of these:

- A transcript file: a headless `--transcript` JSON file, or an interactive JSONL file.
- A batch directory, `<runs root>/batches/<batch id>`.
- A directory of batch directories, `<runs root>/batches`.

The runs root is `AGENT_LOOP_RUNS_ROOT`, else `<os tmpdir>/agent-loops/runs`.
`batch remove` deletes a batch directory, so run the report or copy the directory first.

A batch directory supplies the issue number and the repository of each loop. A single file holds neither, so the experiment log supplies them.

An interactive run needs one external file for each loop, with `--transcript` on every dispatch.

The script reads JSONL line by line. It accepts CRLF, a byte order mark, an empty file, and a truncated last line.
It counts each bad line in `coverage.badLines`, by input position and line number.
The input order changes only those input positions.

## What it prints

The output holds numbers, booleans, fixed words, rate source URLs, listed model ids, CLI and effort names, and opaque labels.
It prints no path, repository name, prompt, tool output, reason text, or input line.

A model id prints as written only when the script lists it.
The list holds the rate table, the aliases `auto`, `fable`, `opus`, `sonnet`, and `haiku`, and the public ids that the repository docs name.
A listed id also prints with the suffix `[1m]`, or the prefix `anthropic/`, `openai/`, or `deepseek/`.
Every other model prints as `model-<8 hex>`, a hash of its id.
A repository prints as `repo-<8 hex>`, a hash of its name.
A CLI or effort outside the known values prints as `other`.

A hashed label is a pseudonym, not a secret.
A person who guesses a model id or a repository name can hash it and confirm the guess.

| Field               | Content                                                                      |
| ------------------- | ---------------------------------------------------------------------------- |
| `coverage`          | Bad lines, omitted usage, open runs, lost records, conflicts, and counts     |
| `totals`            | Attempts, completions, accepted issues, turns, and rejects                   |
| `consumption`       | Tokens by model and cost: `loops`, `parent`, `prep`, and `total`             |
| `perCompletedIssue` | `total` divided by completed issues                                          |
| `routing`           | Switches by role and cause, the simple completion rate, capability changes   |
| `context`           | Peak and median `contextTokens`, compactions, replacements, and prompt bytes |
| `idle`              | First and resumed turns, idle seconds, zero-read turns, and suspected expiry |
| `allowance`         | Allowance changes from the experiment log                                    |
| `loops`             | One row for each loop                                                        |
| `groups`            | One row for each run, issue, role, CLI, model, effort, and session           |

`ratesDate`, `rateSources`, and `unpricedModels` describe the rates.

## Definitions

The script reads each file, decides which files form one loop, joins their events, applies the log, and only then normalizes usage.

### Loops and attempts

Files form one loop by any of these, in this order:

1. The same batch loop record.
2. An event list that starts with the whole event list of another file of the same format and `cwd`.
3. A recorded predecessor, `options.continueFrom`: the same path, or the same file name and a shared role session id. The predecessor has the same `cwd` and ends before the successor starts.
4. A shared role session id and `cwd`.

- Files of two issues never join. An event of several files of one loop counts once.
- A file that no rule joins stays a separate loop.
- An attempt is one run of a loop. A `continued` event starts the next attempt.
- A copy of an attempt that holds all events of the other copies replaces them.
- Of two copies with equal events, the ended one holds.
- An empty file is a copy, not an attempt, when another file of the loop holds events.
- When no copy holds all events, each event counts once, and the loop is conflicting.
- The outcome of conflicting copies comes from the log or another attempt, else it is `unknown`.
- A batch record states the attempt count of a conflicting loop. Without one, `attempts` is `"unknown"`.
- Batch records of one loop can differ. The highest attempt count holds.
- A batch attempt with no transcript counts as an attempt with unknown consumption.
- A run with no recorded end counts as an attempt with the outcome `incomplete`.

A headless file that continues no run proves the start of a loop.
So does a batch loop record, or a JSONL file with no absent child step.
An earlier-run event, such as a restored pull request, removes the proof of a headless start.
With no proven start, the first turn of each role has no baseline.
A continuation into another file can start with a copy of a stopped worker result ([ADR 0405](https://github.com/andromarces/agent-loops/blob/main/adr/0405-stop-a-headless-run-on-a-main-work-tree-change.md)).
The script counts that result only in the file of the stopped run. Without that file, the earlier run is absent.

`coverage.incompleteHistory` counts a loop with an absent predecessor, an absent earlier run, or an absent child step.

### Run state

A headless transcript holds exit code 1 and no error until its run ends, so that pair records no end.
An earlier run of a continued file keeps its exit code and error in the `continued` event.
A run ends with one of these records:

| Record                                                           | What ended the run                                         |
| ---------------------------------------------------------------- | ---------------------------------------------------------- |
| Exit 0                                                           | A finish                                                   |
| Exit 4                                                           | A finish with an unresolved compare                        |
| Exit 2                                                           | The step limit                                             |
| Exit 130                                                         | A cancel, or a second interrupt                            |
| Exit 1 with an error                                             | An abort, a refusal, a child failure, or a failed start    |
| A batch status of `succeeded`, `failed`, `skipped`, or `stopped` | The batch ended the loop, which ends every run of the loop |

A hard kill, a crash, or `SIGTERM` records no end.

- A run with none of these records is an open run. `coverage.openRuns` counts it.
- An ended run can still miss usage. `coverage.runsWithLostRecords` counts it.
- Such a run has a child dispatch that left no invocation and no refusal, or only the batch status ends it.
- An interactive file records no end, so neither count holds it.

### Issues

- A completed issue is a distinct repository and issue number whose latest recorded finish has no unresolved compare.
- An accepted issue is a completed issue whose gate holds an accept at that finish.
- A headless loop takes `accepted` from the gate event of the finishing run. Without that event, or with conflicting copies of that run, it is `"unknown"`.
- An interactive file records no gate, so the script replays its results.
- The replay mirrors `applyResult` of the runtime: an accept needs the verdict `accept` and non-empty `checks`.
- In the replay, a later worker or reviewer invocation clears the accept until a result sets it again.
- A reviewer result that ended `ok` with no `verdict` field makes the accept unknown. A null verdict is a known non-accept.
- An interactive loop with omitted usage has `accepted` `"unknown"`.
- An issue with an unknown accept marks `issuesAccepted` and `reviewerTurnsPerAcceptedIssue`.

The consumption numerator holds every attempt, also the failed and aborted ones.
`completionPerAttempt` divides completed issues by attempts. `completionPerIssue` divides them by attempted issues.
A loop with no issue identity is in no issue count.

### Turns and rejects

- A worker or reviewer turn is one charged step of one attempt, so a repeated call in one step counts once.
- A refused first turn refunds its step. It keeps its usage and its place in the route, and counts as no turn.
- `refundedCalls` counts those calls. Switch positions and `reviewerTurnsPerAcceptedIssue` omit them.
- An orchestrator turn is one orchestrator invocation.
- A valid reject is a reviewer result with a parsed report and the verdict `reject`.
- A null report is neither an accept nor a reject.
- A reviewer turn that ended `ok` with no `verdict` field is unknown, so the accept and reject counts are partial.

The script cannot judge the merit of a reject.
`reviewerTurnsPerAcceptedIssue` divides all reviewer turns, failed attempts included, by accepted issues.

### Unknown and omitted values

The script never reads an unknown value as zero.

- A complete sum is a number.
- A sum with unknown parts is `{ "sum", "partial": true, "known", "total" }`.
- A sum with no known part is `"unavailable"`.
- A ratio with a zero or unknown denominator is `"unavailable"`.
- A cost with a missing part is a lower bound with `"partial": true`.
- A cost range is `{ "low", "high", "ambiguous": [reasons] }`.

A coverage count, such as `contextKnown` or `compactionObservable`, counts the calls that hold the telemetry.
A count of 0 is a number, not `"unavailable"`.
With `contextKnown` 0, `contextTokensPeak` and `contextTokensMedian` are `"unavailable"`.

Omitted usage is usage that the inputs do not hold.
Its sources are an attempt with no transcript, a bad line, an absent child step, and an absent history.
An open run and a run with lost records are two more.
`coverage.omitted` counts it. A bad line that reaches no loop marks the totals only.

A sum, ratio, cost, or per-issue figure is `partial` when its numerator or its denominator has a gap.

| Gap                           | Figures that it can mark                                      |
| ----------------------------- | ------------------------------------------------------------- |
| Omitted usage                 | Every dependent figure of the loop and of the report          |
| A loop with no issue identity | The ratios of `totals`, the per-issue figures, and `routing`  |
| A conflicting loop            | Its row, and the figures that need its unknown values         |
| An unknown acceptance         | `totals`, `issuesAccepted`, and the ratio per accepted issue  |
| An unmatched logged switch    | The switch counts of its role, and the `routing` issue counts |
| An unknown attempt count      | `totals`, `completionPerAttempt`, and `routing`               |
| Incomplete parent usage       | `parent` and `total` consumption, and `perCompletedIssue`     |

### Fields of older transcripts

A later writer added each of these event fields. A JSON report format wrote `verdict` from `dc060191`. An absent field is unknown, never zero.
A figure is then `"unavailable"`, or a known subtotal with `partial`.

| Field                   | First commit | Figures that need it                                        |
| ----------------------- | ------------ | ----------------------------------------------------------- |
| `usage`                 | `a6a9a75e`   | Tokens, costs, and the zero-read figures                    |
| `acceptedSinceWorker`   | `f872b65f`   | The acceptance of a headless loop                           |
| `promptBytes`           | `ff7b56a0`   | `promptBytes`                                               |
| `contextTokens`         | `ff7b56a0`   | `contextKnown`, the peak, the median, and `contextLimit`    |
| `quotaExhausted`        | `7503777d`   | The cause of a switch, else `unknown`                       |
| `conversationCompacted` | `3a00debb`   | `compactions`, `compactionObservable`, and suspected expiry |
| `verdict` of a reviewer | `fbb9766b`   | Accept and reject counts, and an interactive accept         |

A usage of an unknown model can belong to any model. `unattributedInvocations` counts it, and each model total of that block is partial.

### Tokens and cache ratios

Each token total sits under one model, because tokens of different models never add.

| Field               | Content                                         |
| ------------------- | ----------------------------------------------- |
| `input`             | Ordinary input, with no cache read or write     |
| `cacheRead`         | Cache reads                                     |
| `cacheWrite5m`      | Writes with a five-minute lifetime              |
| `cacheWrite1h`      | Writes with a one-hour lifetime                 |
| `cacheWriteUnknown` | Writes with no recorded lifetime                |
| `output`            | Output, reasoning included                      |
| `weightedInput`     | Ordinary input, plus reads and writes, weighted |
| `weightedOutput`    | Output, weighted                                |

A weighted value uses the rate of the token kind divided by the ordinary input rate of the same model.
`cacheReadRatio` and `cacheWriteRatio` divide summed reads or writes by summed normalized input.
Normalized input is ordinary input, reads, and writes. The script never averages the ratios of single turns.

### How each CLI records usage

Claude:

- `mainLoop` holds one turn.
- On resumed turns of saved Claude Code 2.1.358 runs, `models` held running totals of the session. The script reads it that way.
- A turn takes the growth of `models` since the previous turn of its session. That needs no bucket to decrease, and growth that covers `mainLoop` in each bucket.
- The first turn of a proven new session takes the whole map.
- Otherwise the turn takes `mainLoop` only, as a partial lower bound. So does a turn with no baseline, no `models`, or a preceding context-limit failure.
- A turn with no `models` also leaves the next turn with no baseline.

Codex:

- The counters are running totals of the thread. The script takes the difference between two turns.
- `input_tokens` holds the cached and written input, so the script removes both from `input`.
- A lower counter is a reset. The script then counts the new value and marks `coverage.counterResets`.
- With no baseline, the turn is unknown. So is the turn after a context-limit failure.

When a Claude or Codex invocation leaves no usage, the next growth of that session covers both.
It counts in the totals, `coveringSeveralInvocations` counts it, and its zero-read state is unknown.

OpenCode:

- `mainLoop` sums the completed steps of one turn. A closing step can report no usage, so each turn is partial.
- `output` adds reasoning tokens to output tokens.

Copilot, Antigravity, and Muse usage is not normalized, so their tokens are unknown. The script invents no Copilot token count.

### CLI, model, and effort

A headless file holds the final role configuration and the recorded changes.
For an earlier carried attempt, the script takes a value only when those records prove it:

- A recorded change gives the model and CLI before it.
- After a possible change that no record holds, the model is unknown, and also the reviewer CLI and effort.
  A change is possible after a provider-safety refusal, a refused model, no route, or a rate limit.
- A worker model before a possible timeout promotion is unknown.
- A carried copy of the file that still holds a change record supplies it.

A JSONL file records no role configuration, so it states no configured CLI, model, or effort.
Its usage and its refusal results can still name a model.
The script reads the CLI from the usage payload when its shape names one CLI, else from the log, else it is unknown.
The model comes from a refused result, else the log, else the single model of the usage.
Claude usage names its models, so its tokens go under those names.

In a headless loop, a logged switch names no CLI, model, or effort of a call.

`configuredWorker` is the worker of the log. `initialWorker` is the first worker route that the invocations state.

### Rates

The rates are in one table in the script, dated `ratesDate`, with a source URL for each entry.
A model id must match exactly. Two alias steps apply: the suffix `[1m]`, and the prefix `anthropic/`, `openai/`, or `deepseek/`.
A model with no rate has `"unavailable"` cost and weighted tokens, and `unpricedModels` lists its label.
An OpenCode `opencode/` or `opencode-go/` model has no rate, because no official rate of that provider is in the table.

A free or subscription turn shows the API-equivalent cost only when its model has a rate.
The cost excludes tool fees, such as web search.

| Reason                 | Meaning                                                                         |
| ---------------------- | ------------------------------------------------------------------------------- |
| `long-context`         | OpenAI bills a request above 272,000 input tokens at higher rates.              |
| `service-tier`         | The transcript records no OpenAI tier. The range assumes the standard tier.     |
| `prompt-length`        | Claude Haiku 5.5 bills a prompt above 100,000 tokens at higher rates.           |
| `time-of-day`          | DeepSeek has peak and off-peak rates, and one turn can span both.               |
| `speed-or-region`      | Claude recorded a non-standard speed or region. The value is the standard rate. |
| `cache-write-lifetime` | A write has no recorded lifetime.                                               |

A fast OpenAI tier costs more than the high end of the range.

### Context, sessions, and idle time

- `contextTokens` is the current context of one request. Token totals are cumulative use, and `promptBytes` is prompt size.
- Claude, Codex, and OpenCode can report a compaction. A transcript records it only when it happens.
- A recorded compaction counts for its call, also when the CLI of that call is unknown.
- Only a run with a recorded compaction proves that its other calls record the signal.
- A call with `compactionUnknown: true` and no recorded compaction is unknown.
- `compactionObservable` counts each recorded compaction, and the other Claude, Codex, and OpenCode calls of such a run.
- `compactions` of every other call is unknown.
- A replacement is a counter break, a model or CLI change, or a context-limit failure.
- A session is a role conversation between two replacements. A JSONL step count that falls also starts one. The first turn of a session is a first turn.
- In a headless loop, a recorded change or a new recorded session id starts a new session. The log starts none.
- In an interactive loop, no event records a switch, so a logged switch starts a new session.
- An interactive role keeps its session at a switch before its first successful turn, with the same CLI.
- Even then, a worker session ends after quota exhaustion or no route.
- A reviewer session ends after a provider-safety refusal, also before a success.

Idle time runs from the end of the preceding invocation of a session to the start of the next one.
The start is a proxy from the preceding event: the dispatch `action` of a child turn, and the event before an orchestrator turn.
JSONL records no start.
A missing, equal, or earlier start counts in `idleUnavailable`.

`zeroReadResumed` counts resumed turns with a recorded cache read of zero.
`suspectedExpiry` counts those turns that also wrote the cache with no compaction. Elapsed time alone never counts.
A resumed turn with no reading of its own is unknown in both counts.
A recorded compaction still rules out a suspected expiry of its turn.
A turn that wrote the cache in a run with no recorded compaction is unknown in `suspectedExpiry`.

A rewrite drops the change records of earlier runs. After a possible change with no record, the script compares session ids.
A file names one id for each role: that of the last call of its last run.
A new id starts a new session, an equal id continues it, and without both ids the baseline is unknown.
The count of model or CLI replacements is then partial.

## Experiment log

`--log <file>` names one JSONL file with facts that no transcript records.
An unknown field or a wrong value refuses the whole log, with the line number.
Where a transcript and the log differ, the transcript wins, and `coverage.logConflicts` names the field.

| `type`      | Fields                                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `run`       | `run` or `batch` with `issue`, then `repo`, `complexity`, `complexityReason`, `roles`, `outcome`, `parentSession`, `switches`              |
| `parent`    | `parentSession`, `model`, `inputTokens`, `cacheReadTokens`, `cacheWrite5mTokens`, `cacheWrite1hTokens`, `cacheWriteTokens`, `outputTokens` |
| `prep`      | `batch`, `model`, and the same token fields                                                                                                |
| `allowance` | `cli`, `window`, `unit`, `reading`, `before`, `after`                                                                                      |

- `type` is a string. `parent` needs `parentSession` and `model`, `prep` needs `model`, and `allowance` needs `cli`, `reading`, `before`, and `after`.
- `run` is the `run` label of a `loops` row. Run the report once to read it.
- `repo` must equal the `repo` value of `batch.json` to join the two forms of one issue.
- `complexity` is `simple`, `complex`, or `unknown`.
- `complexityReason` is `simple-criteria-met`, `uncertainty`, `cross-module`, `concurrency`, `migration`, `security`, `data-loss`, or `other`.
- `roles` holds `orchestrator`, `worker`, and `reviewer`, each with `cli`, `model`, and `effort`. `worker` is the initial worker.
- `outcome` is `finished`, `unresolved-compare`, `aborted`, or `failed`.
- `switches` holds objects with `role`, `atStep`, `attempt`, `cause`, `trigger`, `toCli`, `toModel`, and `toEffort`.
- `role` is `worker` (the default) or `reviewer`. `atStep` is the count of charged child turns before the switch.
- `attempt` is optional. It is a positive integer: the position of the attempt in the loop, from 1.
- An interactive switch applies from that attempt.
- `cause` is `availability`, `timeout-promotion`, `stall`, or `unknown`.
- `trigger` is `quota`, `worker-timeouts`, `no-change-turns`, `confirmed-blocker`, `provider-safety`, `refused-model`, `no-route`, or `unknown`.
- `window` is `5-hour`, `weekly`, or `monthly`, and `unit` is `percent` or `requests`.
- `reading` states whether `before` and `after` are `used` or `remaining`.

A parent total counts once for each parent session and model.
An interactive loop with no parent record that holds input, cache reads, writes, and output marks `parentTotals` partial.
An allowance row reports `change`, `after` minus `before`, with its sign.
The script never derives a subscription debit from API dollars.

### Routing fields

A headless transcript records a worker model or CLI change, and a reviewer change after a provider-safety refusal.
There a log entry only adds the cause and the trigger of a switch.
It changes no token, cost, replacement, or step figure, also when it matches no change.

An interactive file records no change, so there the log states each switch and its boundary.
Its log states `switches`, also when the list is empty.

The script derives the cause of a recorded change from the results before it:

| Role     | Result                                  | Cause and trigger                      |
| -------- | --------------------------------------- | -------------------------------------- |
| worker   | quota exhausted                         | `availability`, `quota`                |
| worker   | refused model                           | `availability`, `refused-model`        |
| worker   | no route                                | `availability`, `no-route`             |
| worker   | the last two turns of one run timed out | `timeout-promotion`, `worker-timeouts` |
| reviewer | provider-safety refusal                 | `availability`, `provider-safety`      |

Any other recorded change is `unknown` until the log states its cause.

- A log entry joins a recorded change by `role`, `atStep`, and each of `attempt`, `toCli`, and `toModel` that it names.
- The entry that names the most of these joins first.
- Every other entry is listed as its own switch.
- Such an entry is unmatched in a headless loop.
- In an interactive loop, the log is the normal source of switches, so such an entry is settled.
- It is unmatched there only when its attempt does not exist, or its `atStep` is past the recorded turns.
- An unmatched entry is a `switch` conflict with `unsettled` in its row, and `coverage.unmatchedSwitchRecords` counts it.
- A repeated entry counts once.
- Entries that agree on role, `atStep`, `attempt`, and target, and differ elsewhere, are a `switch` conflict.
- `stepsBefore` and `stepsAfter` count child turns of the joined loop. Omitted usage makes them `"unavailable"`.
- `switchesByCause` counts each role apart. The issue figures use worker switches only.

`simpleRate` divides simple issues completed without a stall switch by all attempts of simple issues.
An unclassified issue never enters it.
With no stall, an issue with an unknown, unmatched, or possibly unrecorded worker switch stays out of the numerator, and the rate is partial.
A stall switch and a timeout promotion are capability changes. An availability change is not.

The cause of an unmatched entry is a claim, so it settles no count.

- Each `switchesByCause` count of its role is partial, or `"unavailable"` with no settled switch.
- A completed issue with such a worker entry and no settled capability change is unknown in each `completionsWith` count.
- A simple completed issue with such an entry and no settled stall is unknown in the two simple counts.

## Limitations

- The script reads saved transcripts only. It cannot recover a removed batch.
- Claude running totals are confirmed for Claude Code 2.1.358 only.
- A new Claude session with no recorded change reads as a continuation when no total falls and the growth covers `mainLoop`.
- A new Codex thread with no recorded change reads as a continuation when no counter falls, and its use is too low.
- A rewrite of a transcript drops the change records of earlier runs, so an earlier switch can be absent.
- A compaction count stays unknown for a run with no compaction, also when its writer records the signal.
- A run that a kill ended stays open unless a batch status ends its loop.
- A `role set-model` call leaves no event. The log states it.
- A wrong log entry within the recorded turns of an interactive loop counts as a switch.
- A file reads as one run of each loop. The script does not compare two cohorts.
- A headless transcript is one JSON document, so the script reads it whole.

## Sample report

This excerpt comes from synthetic data: one finished batch loop with one reject and one accept. The full report holds more keys.
Its run records no compaction, so `compactions` is unknown.

```json
{
  "ratesDate": "2026-12-28",
  "totals": {
    "attempts": 1,
    "issuesCompleted": 1,
    "issuesAccepted": 1,
    "workerTurns": 2,
    "reviewerTurns": 2,
    "validRejects": 1,
    "reviewerTurnsPerAcceptedIssue": 2
  },
  "consumption": {
    "total": {
      "byModel": {
        "claude-sonnet-5-6": {
          "tokens": {
            "input": 100,
            "cacheRead": 1600000,
            "cacheWrite5m": 0,
            "cacheWrite1h": 110000,
            "cacheWriteUnknown": 0,
            "output": 14000,
            "weightedInput": 300100,
            "weightedOutput": 70000
          },
          "cacheReadRatio": 0.9356,
          "cacheWriteRatio": 0.0643,
          "costUsd": 0.7402
        },
        "gpt-6.2-sol": {
          "costUsd": { "low": 0.188, "high": 0.331, "ambiguous": ["long-context", "service-tier"] }
        }
      },
      "costUsd": { "low": 1.4786, "high": 1.6216, "ambiguous": ["long-context", "service-tier"] }
    }
  },
  "context": {
    "roles": {
      "worker": {
        "contextTokensPeak": 150000,
        "contextTokensMedian": 135000,
        "compactions": "unavailable"
      }
    }
  },
  "idle": {
    "worker": {
      "firstTurns": 1,
      "resumedTurns": 1,
      "idleSeconds": { "count": 1, "median": 320, "max": 320 },
      "zeroReadResumed": 0
    }
  }
}
```
