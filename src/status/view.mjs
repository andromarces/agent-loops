// The screens of `agent-loop status` as pure functions from a snapshot to lines. A screen holds a
// header, a body, and a footer. A body item with an id is selectable, and an item with `wrap` is
// never cut, because it holds a command or a next step.
import { batchResumeCommand } from "./snapshot.mjs";

export const EMPTY_STORE = "No batch or role run in the runs root.";

// Symbol, word, and rank in the loop list of each stored or derived state.
const STATES = new Map([
  ["needs-owner", ["!", "needs you", 0]],
  ["stale", ["!", "stale", 0]],
  ["unreadable", ["!", "unreadable", 0]],
  ["interrupted", ["!", "interrupted", 1]],
  ["failed", ["x", "failed", 1]],
  ["halted", ["x", "halted", 1]],
  ["partial", ["*", "partial", 2]],
  ["running", [">", "running", 3]],
  ["active", [">", "active", 3]],
  ["dispatched", [">", "dispatched", 3]],
  ["waiting", ["~", "waiting", 4]],
  ["paused", ["~", "paused", 4]],
  ["succeeded", ["+", "done", 5]],
  ["completed", ["+", "completed", 5]],
  ["finished", ["+", "finished", 5]],
  ["stopped", ["-", "stopped", 6]],
  ["skipped", ["-", "skipped", 6]],
  ["aborted", ["-", "aborted", 6]],
  ["queued", [".", "queued", 8]],
]);
const stateOf = (state) => STATES.get(state) ?? ["?", state, 7];

const segments = new Intl.Segmenter();
const ZERO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}]+$/u;
const WIDE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1f64f}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]|\ufe0f|\p{Emoji_Presentation}/u;
const graphemeWidth = (grapheme) => (ZERO_WIDTH.test(grapheme) ? 0 : WIDE.test(grapheme) ? 2 : 1);

/** The terminal columns that `text` takes. */
export function textWidth(text) {
  let width = 0;
  for (const { segment } of segments.segment(text)) width += graphemeWidth(segment);
  return width;
}

// `text` within `width` columns, cut between two characters as the reader sees them.
function cut(text, width) {
  if (textWidth(text) <= width) return text;
  let head = "";
  let used = 0;
  for (const { segment } of segments.segment(text)) {
    used += graphemeWidth(segment);
    if (used > width - 3) break;
    head += segment;
  }
  return `${head}...`;
}

const pad = (text, width) => text + " ".repeat(Math.max(0, width - textWidth(text)));
const widest = (values) => Math.max(0, ...values.map(textWidth));
const joined = (parts, separator) => parts.filter(Boolean).join(separator);
const lines = (...texts) => texts.map((text) => ({ text }));
const keys = (...parts) => lines("", parts.join(" · "));
const count = (number, one, many = one) =>
  number === 0 ? "" : `${number} ${number === 1 ? one : many}`;
const prText = (pr) => (pr === undefined ? "" : `PR #${pr}`);

const NEEDS_OWNER = new Set(["needs-owner", "stale"]);

// The state that a list line shows. A batch with a loop that waits for its owner shows that,
// unless its own state already calls for the owner.
function listState(kind, entry) {
  if (kind === "role" || ["interrupted", "stale", "unreadable"].includes(entry.state)) {
    return entry.state;
  }
  return entry.loops.some((loop) => NEEDS_OWNER.has(loop.state)) ? "needs-owner" : entry.state;
}

// The groups of the first list: needs the owner, running, waiting, ended.
function listGroup(state) {
  if (["needs-owner", "interrupted", "stale", "unreadable"].includes(state)) return 0;
  if (["running", "active", "dispatched"].includes(state)) return 1;
  return state === "waiting" || state === "paused" ? 2 : 3;
}

const startOf = (entry) => entry.createdAt ?? entry.startedAt ?? "";

/** Every batch and role run in list order: by group, then newest first. */
export function orderEntries({ batches, roleRuns }) {
  return [
    ...batches.map((entry) => ({ kind: "batch", entry })),
    ...roleRuns.map((entry) => ({ kind: "role", entry })),
  ]
    .map((item) => {
      const state = listState(item.kind, item.entry);
      return { ...item, state, group: listGroup(state) };
    })
    .sort((a, b) => {
      const [left, right] = [startOf(a.entry), startOf(b.entry)];
      return a.group - b.group || (left === right ? 0 : left < right ? 1 : -1);
    });
}

/** The snapshot as the JSON document, with each array in list order. */
export function jsonDocument(snapshot) {
  const ordered = orderEntries(snapshot);
  const of = (kind) => ordered.filter((item) => item.kind === kind).map((item) => item.entry);
  return { batches: of("batch"), roleRuns: of("role") };
}

function listHeadline(ordered) {
  const counted = (...states) => ordered.filter((item) => states.includes(item.state)).length;
  const inGroup = (group) => ordered.filter((item) => item.group === group).length;
  const done = counted("completed", "finished");
  const failed = counted("failed", "halted");
  const stopped = counted("aborted");
  return joined(
    [
      count(inGroup(0), "needs you", "need you"),
      count(inGroup(1), "running"),
      count(counted("waiting"), "waiting"),
      count(counted("paused"), "paused"),
      count(done, "done"),
      count(failed, "failed"),
      count(stopped, "stopped"),
      count(inGroup(3) - done - failed - stopped, "other"),
    ],
    " · ",
  );
}

const doneText = (loops) =>
  `${loops.filter((loop) => loop.state === "succeeded").length}/${loops.length} done`;

/** The first screen: one headline, then one line per batch and role run. */
export function listScreen(snapshot) {
  const ordered = orderEntries(snapshot);
  const repoWidth = Math.min(20, widest(ordered.map((item) => item.entry.repo ?? "")));
  const wordWidth = (kind) =>
    widest(ordered.filter((item) => item.kind === kind).map((item) => stateOf(item.state)[1]));
  const widths = { batch: wordWidth("batch"), role: wordWidth("role") };
  const body = ordered.map(({ kind, entry, state }) => {
    const [symbol, word] = stateOf(state);
    const repo = pad(cut(entry.repo ?? "", repoWidth), repoWidth);
    let columns;
    if (kind === "role") {
      const name = entry.repo === undefined ? entry.id : repo;
      columns = [name, pad(word, widths.role), prText(entry.pr) || entry.title];
    } else if (state === "unreadable") {
      columns = [entry.id, word];
    } else {
      columns = [entry.id, repo, pad(word, widths.batch), doneText(entry.loops)];
    }
    return {
      id: `${kind}:${entry.id}`,
      text: `${symbol} ${pad(kind, 5)}  ${joined(columns, "  ")}`.trimEnd(),
    };
  });
  return {
    header: lines(ordered.length === 0 ? EMPTY_STORE : listHeadline(ordered), ""),
    body,
    footer: keys("Up/Down move", "Enter open", "r refresh", "q quit"),
  };
}

const headlineWord = (state) => STATES.get(state)?.[1].toUpperCase() ?? state;

// The pause reason and the resume command of a stopped batch, on one line. The reason follows as a
// shell comment, so the whole line can be copied.
function resumeLine(batch, columns) {
  if (!["interrupted", "stale", "paused"].includes(batch.state)) return [];
  const command = batchResumeCommand(batch.id);
  const room = columns - textWidth(command ?? "") - 4;
  if (command === undefined) {
    return batch.pauseReason === undefined ? [] : lines(batch.pauseReason);
  }
  return batch.pauseReason !== undefined && room > 3
    ? lines(`${command}  # ${cut(batch.pauseReason, room)}`)
    : [{ text: command, wrap: true }];
}

function loopNote(loop) {
  if (loop.state === "needs-owner" && loop.decision?.state === "pending") return "pick an option";
  if (loop.state === "needs-owner" && loop.decision?.state === "answered") return "answered";
  return ["succeeded", "running"].includes(loop.state) ? undefined : loop.reason;
}

/** One batch: its state line, then one line per loop and one count of the queued loops. */
export function batchScreen(batch, columns) {
  const shown = batch.loops
    .filter((loop) => loop.state !== "queued")
    .sort((a, b) => stateOf(a.state)[2] - stateOf(b.state)[2]);
  const keyWidth = widest(shown.map((loop) => loop.key));
  const wordWidth = widest(shown.map((loop) => stateOf(loop.state)[1]));
  const queued = batch.loops.length - shown.length;
  const body = shown.map((loop) => {
    const [symbol, word] = stateOf(loop.state);
    const rest = joined([prText(loop.pr), loopNote(loop)], "  ");
    return {
      id: loop.key,
      text: `${symbol} ${pad(loop.key, keyWidth)}  ${pad(word, wordWidth)}  ${rest}`.trimEnd(),
    };
  });
  if (queued > 0) body.push({ text: `. ${queued} queued` });
  const needsOwner = batch.loops.filter((loop) => NEEDS_OWNER.has(loop.state)).length;
  const headline = joined(
    [
      headlineWord(batch.state),
      batch.state === "unreadable" ? "" : doneText(batch.loops),
      count(needsOwner, "needs you", "need you"),
      count(batch.overlapGroups ?? 0, "overlap group", "overlap groups"),
    ],
    " · ",
  );
  return {
    header: [...lines(headline), ...resumeLine(batch, columns), ...lines("")],
    body,
    footer: keys("Up/Down move", "Enter open", "Esc back", "r refresh", "q quit"),
  };
}

const DETAIL_KEYS = ["Up/Down scroll", "Esc back", "r refresh", "q quit"];
const labelled = (label, text, more) =>
  text === undefined ? [] : [{ text: `${label}: ${text}`, ...more }];

function decisionLines(decision) {
  if (decision === undefined) return [];
  if (decision.state === "answered") {
    return lines("", `Decision answered: ${decision.answer ?? "unknown option"}`);
  }
  if (decision.state !== "pending") return lines("", `Decision: ${decision.state}`);
  const width = widest(decision.options.map((option) => option.key ?? ""));
  const command = (label, text) =>
    text === undefined ? [] : [...lines("", label), { text, wrap: true }];
  return [
    ...lines("", "Options:"),
    ...decision.options.map((option) => ({
      text: `  ${pad(option.key ?? "", width)}  ${option.label ?? ""}`,
    })),
    // Its own line, so a cut label never hides the recommendation.
    ...labelled("Recommended", decision.recommended),
    ...command("Answer with:", decision.command),
    ...command("After the answer, run:", decision.followUp),
  ];
}

/** One loop of a batch: state, pull request, reason, next step, and its decision. */
export function loopScreen(batch, loop) {
  return {
    header: lines(`${loop.key} · ${stateOf(loop.state)[1]}`, ""),
    body: [
      ...(loop.pr === undefined ? [] : lines(prText(loop.pr))),
      ...labelled("Reason", loop.reason ?? loop.decision?.reason),
      ...labelled("Next", loop.next, { wrap: true }),
      ...decisionLines(loop.decision),
    ],
    footer: keys(...DETAIL_KEYS),
  };
}

/** One role run: state, pull request, task, reason, and next step. */
export function roleScreen(run) {
  return {
    header: lines(`role · ${run.repo ?? run.id} · ${stateOf(run.state)[1]}`, ""),
    body: [
      ...(run.pr === undefined ? [] : lines(prText(run.pr))),
      ...labelled("Task", run.title),
      ...labelled("Reason", run.reason),
      ...labelled("Next", run.next, { wrap: true }),
    ],
    footer: keys(...DETAIL_KEYS),
  };
}

/**
 * Lays one screen out on a terminal. A screen with selectable items marks the item at `cursor` and
 * scrolls to show it. A screen without them scrolls to `offset`. Returns the lines to draw and the
 * offset in use.
 * @returns {{ lines: string[], offset: number }}
 */
export function frame({ header, body, footer }, { cursor, offset, columns, rows }) {
  const ids = body.filter((item) => item.id !== undefined).map((item) => item.id);
  const items =
    ids.length === 0
      ? body
      : body.map((item) => ({
          ...item,
          text: `${item.id !== undefined && item.id === ids[cursor] ? "> " : "  "}${item.text}`,
        }));
  const rowsOf = (item) => (item.wrap ? Math.max(1, Math.ceil(textWidth(item.text) / columns)) : 1);
  const sumRows = (list) => list.reduce((sum, item) => sum + rowsOf(item), 0);
  const room = rows - sumRows(header) - sumRows(footer);
  // The first offset from which the rest of the body fits.
  let last = items.length;
  while (last > 0 && sumRows(items.slice(last - 1)) <= room) last -= 1;
  let first = Math.min(Math.max(0, offset), last);
  if (ids.length > 0) {
    const at = body.findIndex((item) => item.id === ids[cursor]);
    // The last selectable item also brings the lines below it into view.
    const end = cursor === ids.length - 1 ? items.length - 1 : at;
    if (at < first) first = at;
    while (first < at && sumRows(items.slice(first, end + 1)) > room) first += 1;
  }
  const visible = [];
  let used = 0;
  for (const item of items.slice(first)) {
    used += rowsOf(item);
    if (visible.length > 0 && used > room) break;
    visible.push(item);
  }
  return {
    lines: [...header, ...visible, ...footer].map((item) =>
      item.wrap ? item.text : cut(item.text, columns),
    ),
    offset: first,
  };
}
