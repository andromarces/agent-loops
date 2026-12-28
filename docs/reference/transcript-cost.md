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

## What it prints

The output holds numbers, fixed words, model and CLI names, issue numbers, and opaque labels.
It prints no path, repository name, prompt, tool output, reason text, or input line.
A model or effort value with an unexpected shape prints as `other`.

| Field               | Content                                                                      |
| ------------------- | ---------------------------------------------------------------------------- |
| `coverage`          | Bad lines, missing baselines, resets, log conflicts, and invocation counts   |
| `totals`            | Attempts, completions, accepted issues, turns, and rejects                   |
| `consumption`       | Tokens by model and cost: `loops`, `parent`, `prep`, and `total`             |
| `perCompletedIssue` | `total` divided by completed issues                                          |
| `routing`           | Switches by cause, the simple completion rate, and capability changes        |
| `context`           | Peak and median `contextTokens`, compactions, replacements, and prompt bytes |
| `idle`              | First and resumed turns, idle seconds, zero-read turns, and suspected expiry |
| `allowance`         | Allowance changes from the experiment log                                    |
| `loops`             | One row for each loop                                                        |
| `groups`            | One row for each run, issue, role, CLI, model, effort, and session           |

`ratesDate`, `rateSources`, and `unpricedModels` describe the rates.

## Definitions

### Loops, attempts, and issues

- A loop is one chain of files that share an event, a role session id, or a batch loop record.
- An attempt is one run of a loop. A `continued` event starts the next attempt.
- A batch attempt with no transcript counts as an attempt with unknown consumption.
- A file with no such identity stays a separate loop. `coverage.incompleteHistory` counts a loop with missing earlier events.
- A completed issue is a distinct repository and issue number with a recorded finish and no unresolved compare. It counts once.
- An accepted issue is a completed issue with `accept` as its latest reviewer verdict before the finish, and no later worker turn.
- A run in progress counts as an attempt with the outcome `incomplete`.

The consumption numerator holds every attempt, also the failed and aborted ones.
`completionPerAttempt` divides completed issues by attempts. `completionPerIssue` divides them by attempted issues.
A loop with no issue identity is in no issue count, and it marks these ratios partial.

### Turns and rejects

- A worker or reviewer turn is one charged step, so a repeated call in one step counts once.
- An orchestrator turn is one orchestrator invocation.
- A valid reject is a reviewer result with a parsed report and the verdict `reject`.
- A null report is neither an accept nor a reject.

The script cannot judge the merit of a reject.
`reviewerTurnsPerAcceptedIssue` divides all reviewer turns, failed attempts included, by accepted issues.

### Unknown values

Unknown is never zero.

- A complete sum is a number.
- A sum with unknown parts is `{ "sum", "partial": true, "known", "total" }`.
- A sum with no known part is `"unavailable"`.
- A ratio with a zero or unknown denominator is `"unavailable"`.
- A cost with a missing part is a lower bound with `"partial": true`.
- A cost range is `{ "low", "high", "ambiguous": [reasons] }`.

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

- `mainLoop` holds one turn. `models` holds running totals of the session, subagents and compaction requests included.
- The script takes the growth of `models` between two turns of one session, and never adds `mainLoop` to it.
- A turn continues a session when no total falls and the growth covers `mainLoop`. Else a new session starts.
- With no baseline, or with no `models`, the turn takes `mainLoop` only and is partial.

Codex:

- The counters are running totals of the thread. The script takes the difference between two turns.
- `input_tokens` holds the cached and written input, so the script removes both from `input`.
- A lower counter is a reset. The script then counts the new value and marks `coverage.counterResets`.
- With no baseline, the turn is unknown. The running total is never counted as the use of one turn.

A headless transcript with every attempt gives each role a baseline. A JSONL file gives one when its child steps start at 1 with no gap.

OpenCode:

- `mainLoop` sums the completed steps of one turn. A closing step can report no usage, so each turn is partial.
- `output` adds reasoning tokens to output tokens.

Copilot, Antigravity, and Muse usage is not normalized, so their tokens are unknown. The script invents no Copilot token count.

### Rates

The rates are in one table in the script, dated `ratesDate`, with a source URL for each entry.
A model id must match exactly. Two alias steps apply: the suffix `[1m]`, and the prefix `anthropic/`, `openai/`, or `deepseek/`.
A model with no rate has `"unavailable"` cost and weighted tokens, and `unpricedModels` names it.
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
- A replacement is a counter break, a recorded model or CLI change, or a context-limit failure.
- A session is a role conversation between two replacements. The first turn of a session is a first turn.

Idle time runs from the end of the preceding invocation to the start of the next one in the same session.
A headless child turn starts at its dispatch `action`. A headless orchestrator turn starts at the event before it.
JSONL records no start, so its idle time is unavailable.
A missing, equal, or overlapping pair counts in `idleUnavailable`.

`zeroReadResumed` counts resumed turns with a recorded cache read of zero.
`suspectedExpiry` counts those turns that also wrote the cache with no compaction. Elapsed time alone never counts.

## Experiment log

`--log <file>` names one JSONL file with facts that no transcript records.
An unknown field or a wrong value refuses the whole log, with the line number.
A transcript fact wins over the log, and `coverage.logConflicts` names the field.

| `type`      | Fields                                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `run`       | `run` or `batch` with `issue`, then `repo`, `complexity`, `complexityReason`, `roles`, `outcome`, `parentSession`, `switches`              |
| `parent`    | `parentSession`, `model`, `inputTokens`, `cacheReadTokens`, `cacheWrite5mTokens`, `cacheWrite1hTokens`, `cacheWriteTokens`, `outputTokens` |
| `prep`      | `batch`, `model`, and the same token fields                                                                                                |
| `allowance` | `cli`, `window`, `unit`, `before`, `after`                                                                                                 |

- `run` is the `run` label of a `loops` row. Run the report once to read it.
- `repo` must equal the `repo` value of `batch.json` to join the two forms of one issue.
- `complexity` is `simple`, `complex`, or `unknown`.
- `complexityReason` is `simple-criteria-met`, `uncertainty`, `cross-module`, `concurrency`, `migration`, `security`, `data-loss`, or `other`.
- `roles` holds `orchestrator`, `worker`, and `reviewer`, each with `cli`, `model`, and `effort`. `worker` is the initial worker.
- `outcome` is `finished`, `unresolved-compare`, `aborted`, or `failed`.
- `switches` holds objects with `atStep`, `cause`, `trigger`, `toCli`, `toModel`, and `toEffort`.
- `cause` is `availability`, `timeout-promotion`, `stall`, or `unknown`.
- `trigger` is `quota`, `worker-timeouts`, `no-change-turns`, `confirmed-blocker`, or `unknown`.
- `window` is `5-hour`, `weekly`, or `monthly`, and `unit` is `percent` or `requests`.

A parent total counts once for each parent session and model. An interactive loop with no parent total marks `parentTotals` partial.
An allowance change stays apart from cost. The script never derives a subscription debit from API dollars.

### Routing fields

A headless transcript records a worker model or CLI change. An interactive file records none, so its log states `switches`, also when the list is empty.

The script derives the trigger `quota` or `worker-timeouts` from the worker results. A transcript records no cause, so an unlogged switch is `unknown`.

`simpleRate` divides simple issues completed without a stall switch by all attempts of simple issues.
An unclassified issue never enters it. A switch of unknown cause keeps its issue out of the numerator and marks the rate partial.
A stall switch and a timeout promotion are capability changes. An availability change is not.

## Limitations

- The script reads saved transcripts only. It cannot recover a removed batch.
- A fresh Claude session with more subagent use than the whole earlier session can read as a continuation.
- A new Codex thread whose first total is not below the earlier one reads as a continuation, and its use is too low.
- A JSONL file records no CLI, model, or effort. The script infers the CLI from the usage shape, and the log supplies the rest.
- A file reads as one run of each loop. It does not compare two cohorts.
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
          "costUsd": { "low": 0.418, "high": 0.791, "ambiguous": ["long-context", "service-tier"] }
        }
      },
      "costUsd": {
        "low": 1.680256,
        "high": 2.053256,
        "ambiguous": ["long-context", "service-tier"]
      }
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
