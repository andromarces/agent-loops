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
A CLI or effort outside the known values prints as `other`.

| Field               | Content                                                                      |
| ------------------- | ---------------------------------------------------------------------------- |
| `coverage`          | Bad lines, omitted usage, baselines, log conflicts, and invocation counts    |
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
- A batch attempt with no transcript counts as an attempt with unknown consumption.
- A run in progress counts as an attempt with the outcome `incomplete`.

The start of a loop is proven by a headless file that continues no run, by a batch loop record, or by a JSONL file with no absent child step.
An earlier-run event, such as a restored pull request, removes the proof of a headless start.
With no proven start, the first turn of each role has no baseline.
`coverage.incompleteHistory` counts a loop with an absent predecessor, an absent earlier run, or an absent child step.

### Issues

- A completed issue is a distinct repository and issue number whose latest recorded finish has no unresolved compare.
- An accepted issue is a completed issue whose gate holds an accept at that finish.
- The script applies the gate transition of the runtime, `applyResult`: an accept needs the verdict `accept` and non-empty `checks`.
- A later worker or reviewer invocation clears the accept until a result sets it again.
- An interactive loop with omitted usage has `accepted` `"unknown"`.

The consumption numerator holds every attempt, also the failed and aborted ones.
`completionPerAttempt` divides completed issues by attempts. `completionPerIssue` divides them by attempted issues.
A loop with no issue identity is in no issue count.
It, omitted usage, or an unknown acceptance marks the ratios partial.

### Turns and rejects

- A worker or reviewer turn is one charged step of one attempt, so a repeated call in one step counts once.
- An orchestrator turn is one orchestrator invocation.
- A valid reject is a reviewer result with a parsed report and the verdict `reject`.
- A null report is neither an accept nor a reject.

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

Omitted usage is recorded usage that the inputs do not hold: an attempt with no transcript, a bad line, an absent child step, or an absent history.
`coverage.omitted` counts it. It marks the dependent sums, ratios, costs, and blocks `"partial": true`.
A bad line that reaches no loop marks the totals only.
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
- A turn takes the growth of `models` since the previous turn of its session, when no bucket decreases and the growth covers `mainLoop` in each bucket.
- The first turn of a proven new session takes the whole map.
- Otherwise the turn takes `mainLoop` only, as a partial lower bound. So does a turn with no baseline, no `models`, or a preceding context-limit failure.
- A turn with no `models` also leaves the next turn with no baseline.

Codex:

- The counters are running totals of the thread. The script takes the difference between two turns.
- `input_tokens` holds the cached and written input, so the script removes both from `input`.
- A lower counter is a reset. The script then counts the new value and marks `coverage.counterResets`.
- With no baseline, the turn is unknown.

When a Claude or Codex invocation leaves no usage, the next growth of that session covers both.
It counts in the totals, `coveringSeveralInvocations` counts it, and the zero-read figures omit it.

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

A JSONL file records no CLI, model, or effort.
The script reads the CLI from the usage payload when its shape names one CLI, else from the log, else it is unknown.
The model comes from a refused result, else the log, else the single model of the usage.
Claude usage names its models, so its tokens go under those names.
`configuredWorker` is the worker of the log. `initialWorker` is the first worker route that the invocations state.
A refused first turn refunds its step, so it counts as no charged step.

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
- Claude, Codex, and OpenCode can report a compaction. `compactionObservable` counts their invocations.
- A replacement is a counter break, a model or CLI change, or a context-limit failure.
- A session is a role conversation between two replacements. A JSONL step count that falls also starts one. The first turn of a session is a first turn.

Idle time runs from the end of the preceding invocation of a session to the start of the next one.
The start is a proxy from the preceding event: the dispatch `action` of a child turn, and the event before an orchestrator turn.
JSONL records no start.
A missing, equal, or earlier start counts in `idleUnavailable`.

`zeroReadResumed` counts resumed turns with a recorded cache read of zero.
`suspectedExpiry` counts those turns that also wrote the cache with no compaction. Elapsed time alone never counts.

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
- `switches` holds objects with `role`, `atStep`, `cause`, `trigger`, `toCli`, `toModel`, and `toEffort`.
- `role` is `worker` (the default) or `reviewer`. `atStep` is the count of charged child turns before the switch.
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
An interactive file records none, so its log states `switches`, also when the list is empty.

The script derives the cause of a recorded change from the results before it:

| Role     | Result                                  | Cause and trigger                      |
| -------- | --------------------------------------- | -------------------------------------- |
| worker   | quota exhausted                         | `availability`, `quota`                |
| worker   | refused model                           | `availability`, `refused-model`        |
| worker   | no route                                | `availability`, `no-route`             |
| worker   | the last two turns of one run timed out | `timeout-promotion`, `worker-timeouts` |
| reviewer | provider-safety refusal                 | `availability`, `provider-safety`      |

Any other recorded change is `unknown` until the log states its cause.

- A log entry joins a recorded change by `role`, `atStep`, and the target that it names.
- `coverage.unmatchedSwitchRecords` counts entries with no recorded change. Each entry of an interactive loop is one.
- An unmatched entry of a headless loop is also a `switch` conflict.
- An unmatched entry is listed as a switch when no recorded change of its role has that step or target model.
- `stepsBefore` and `stepsAfter` count child turns of the joined loop. Omitted usage makes them `"unavailable"`.
- `switchesByCause` counts each role apart. The issue figures use worker switches only.

`simpleRate` divides simple issues completed without a stall switch by all attempts of simple issues.
An unclassified issue never enters it.
An issue with an unknown or possibly unrecorded worker switch stays out of the numerator and marks the rate partial.
A stall switch and a timeout promotion are capability changes. An availability change is not.

## Limitations

- The script reads saved transcripts only. It cannot recover a removed batch.
- Claude running totals are confirmed for Claude Code 2.1.358 only.
- A new Claude session with no recorded change reads as a continuation when no total falls and the growth covers `mainLoop`.
- A new Codex thread with no recorded change reads as a continuation when no counter falls, and its use is too low.
- A rewrite of a transcript drops the change records of earlier runs, so an earlier switch can be absent.
- A `role set-model` call leaves no event. The log states it.
- A file reads as one run of each loop. The script does not compare two cohorts.
- A headless transcript is one JSON document, so the script reads it whole.

## Sample report

This excerpt comes from synthetic data: one finished batch loop with one reject and one accept. The full report holds more keys.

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
      "worker": { "contextTokensPeak": 150000, "contextTokensMedian": 135000, "compactions": 0 }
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
