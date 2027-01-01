import { expect, test, vi } from "vite-plus/test";
import { redactJsonReplacer, redactTokenUrls } from "../../src/lib/redact.mjs";
import {
  acceptanceFailure,
  copiedTaskReportRecordLabels,
  hasDuplicateJsonKeys,
  hasExactReportRecordAttempt,
  hasReportRecordAttempt,
  outsideReportRecordLabels,
  outsideReportRecordMatch,
  parseReportRecord,
  parseTaskReportRecord,
} from "../../src/lib/report-record.mjs";

const record = (value, tag = "agent-loop-report") =>
  `\`\`\`${tag}\n${JSON.stringify(value)}\n\`\`\``;

const WORKER_VALUE = {
  conclusion: "done",
  why: "tests pass",
  blockers: "none",
};

const WORKER = record(WORKER_VALUE);

const REVIEWER_VALUE = {
  ...WORKER_VALUE,
  checks: "node --test",
  verdict: "accept",
};

const REVIEWER = record(REVIEWER_VALUE);

// Usefulness: verifies a worker record under the closed schema yields the six report values, which
// the parent and the finish gates read.
test("a valid worker record parses to the report values", () => {
  const parsed = parseReportRecord(`Prose before.\n\n${WORKER}`);

  expect(parsed.report).toEqual({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
  expect(parsed.verdict).toBeNull();
  expect(parsed.missingLabels).toEqual([]);
  expect(parsed.unknownKeys).toEqual([]);
});

// Usefulness: verifies a reviewer record keeps its verdict beside the report, which the accept gate
// reads in a json run.
test("a valid reviewer record parses to the report and its verdict", () => {
  const parsed = parseReportRecord(REVIEWER, { reviewer: true });

  expect(parsed.report).toMatchObject({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: "node --test",
  });
  expect(parsed.verdict).toBe("accept");
});

// Usefulness: verifies a response with no tagged record fails closed instead of falling back to the
// Markdown parser.
test("a missing record yields a null report", () => {
  const parsed = parseReportRecord("Conclusion: done\nWhy: tests pass\nBlockers: none");

  expect(parsed.report).toBeNull();
  expect(parsed.missingLabels).toEqual([]);
});

// Usefulness: verifies a second unfenced tagged opening line is refused, because two candidate
// records could disagree.
test("two tagged opening lines yield a null report", () => {
  const parsed = parseReportRecord(
    `${WORKER}\n${record({ conclusion: "other", why: "other", blockers: "none" })}`,
  );

  expect(parsed.report).toBeNull();
});

// Usefulness: verifies only whitespace may follow the closing fence, so trailing prose cannot change
// what the parent reads.
test("text after the closing fence yields a null report", () => {
  expect(parseReportRecord(`${WORKER}\nlate prose\n`).report).toBeNull();
  expect(parseReportRecord(`${WORKER}\n\n\t \n`).report).not.toBeNull();
});

const withoutClosingFence = (text) => text.replace(/\n```$/, "");

// Usefulness: recovers a complete worker response that ends at its last brace, saving the parent
// another turn to ask for the same report (issue #2857).
test("a child can end its response at the report object", () => {
  const worker = record({ ...WORKER_VALUE, checks: "passed", notes: "ready", deferred: [] });
  const open = withoutClosingFence(worker);

  expect(parseReportRecord(open)).toEqual(parseReportRecord(worker));
  expect(parseReportRecord(`Prose before.\r\n${open}\r\n \t`).report).not.toBeNull();
  expect(parseReportRecord(`${open}\n\u00a0`)).toEqual(parseReportRecord(worker));
  expect(parseTaskReportRecord(open).report).toBeNull();
});

// Usefulness: keeps a truncated, ambiguous or invalid record out of the envelope even when the
// child omits its closing fence.
test("the entire text after the only opener must be one valid report", () => {
  const open = withoutClosingFence(WORKER);

  expect(parseReportRecord(open.slice(0, -1)).report).toBeNull();
  expect(parseReportRecord(`${open}\nlate prose`).report).toBeNull();
  expect(parseReportRecord(`${open}\n{}`).report).toBeNull();
  expect(parseReportRecord(`${WORKER}\n${open}`).report).toBeNull();
  const extra = record({ ...WORKER_VALUE, extra: 1 });
  expect(parseReportRecord(withoutClosingFence(extra)).report).toBeNull();
});

// Usefulness: a missing fence changes neither the reviewer's verdict nor the competing-verdict check.
test("a reviewer who stops at the object still needs one consistent verdict", () => {
  const open = withoutClosingFence(REVIEWER);
  const options = { reviewer: true };

  expect(parseReportRecord(open, options)).toEqual(parseReportRecord(REVIEWER, options));
  expect(parseReportRecord(`Verdict: reject\n${open}`, options).report).toBeNull();
});

// Usefulness: verifies invalid JSON in the tagged block fails closed, because no report can be read.
test("invalid JSON yields a null report", () => {
  const response = '```agent-loop-report\n{"conclusion":}\n```';

  expect(parseReportRecord(response).report).toBeNull();
});

// Usefulness: verifies a key outside the closed schema is refused, so a misspelled key never drops a
// finding silently.
test("an unknown key yields a null report", () => {
  const parsed = parseReportRecord(
    record({ conclusion: "done", why: "tests pass", blockers: "none", extra: "x" }),
  );

  expect(parsed.report).toBeNull();
});

// Usefulness: verifies a refused record names each unknown key, and a reviewer verdict is allowed,
// so the parent names the cause instead of guessing from raw.
test("an unknown key is named and a reviewer verdict is allowed", () => {
  const worker = parseReportRecord(
    record({ conclusion: "done", why: "tests pass", blockers: "none", verdict: "accept" }),
  );
  const reviewer = parseReportRecord(REVIEWER, { reviewer: true });

  expect(worker.report).toBeNull();
  expect(worker.unknownKeys).toEqual(["verdict"]);
  expect(reviewer.report).not.toBeNull();
  expect(reviewer.unknownKeys).toEqual([]);
});

// Usefulness: verifies unknown-key names appear beside missing labels when both refusals apply,
// because a missing label alone would name the wrong cause.
test("an unknown key beside a missing required key names both", () => {
  const parsed = parseReportRecord(record({ conclusion: "done", extra: "x" }));

  expect(parsed.report).toBeNull();
  expect(parsed.missingLabels).toEqual(["Why", "Blockers"]);
  expect(parsed.unknownKeys).toEqual(["extra"]);
});

// Usefulness: verifies every unknown key is named, because the parent asks for each unknown key
// to move under an allowed key.
test("two unknown keys are both named", () => {
  const parsed = parseReportRecord(
    record({
      conclusion: "done",
      why: "tests pass",
      blockers: "none",
      questions: ["what next"],
      extra: "x",
    }),
  );

  expect(parsed.report).toBeNull();
  expect(parsed.unknownKeys).toEqual(["questions", "extra"]);
});

// Usefulness: verifies a child-written unknown key is bounded to 64 code units with a visible cut
// mark and splits no surrogate pair, so it cannot fill the envelope or send an invalid string.
test("a long unknown key is bounded without splitting a surrogate pair", () => {
  const key = `${"a".repeat(58)}\u{1F600}${"b".repeat(20)}`;
  const parsed = parseReportRecord(
    record({ conclusion: "done", why: "tests pass", blockers: "none", [key]: "value" }),
  );

  expect(parsed.unknownKeys).toHaveLength(1);
  const [name] = parsed.unknownKeys;
  expect(name.length).toBeLessThanOrEqual(64);
  expect(name).not.toBe(key);
  expect(name.endsWith("[...]")).toBe(true);
  expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(name)).toBe(
    false,
  );
});

// Usefulness: verifies a token URL in a key is masked before every cut position, so no token
// fragment reaches the envelope and the later JSON replacer leaves the bounded name unchanged.
test("a token URL in an unknown key is masked before every cut position", () => {
  const token = "FAKETOKEN2428SECRET";
  const url = `https://raw.githubusercontent.com?token=${token}&ref=main`;
  const fragments = Array.from({ length: token.length - 3 }, (_, index) =>
    token.slice(index, index + 4),
  );
  for (let prefix = 0; prefix <= 60; prefix++) {
    const key = `${"a".repeat(prefix)}${url} ${"b".repeat(20)}`;
    const parsed = parseReportRecord(
      record({ conclusion: "done", why: "tests pass", blockers: "none", [key]: "x" }),
    );
    expect(parsed.unknownKeys, `prefix ${prefix}`).toHaveLength(1);
    const [name] = parsed.unknownKeys;
    expect(name.length, `prefix ${prefix}`).toBeLessThanOrEqual(64);
    for (const fragment of fragments) {
      expect(name, `prefix ${prefix} fragment ${fragment}`).not.toContain(fragment);
    }
    expect(redactTokenUrls(name), `prefix ${prefix}`).toBe(name);
    const jsonName = JSON.parse(JSON.stringify(name, redactJsonReplacer));
    expect(jsonName.length, `prefix ${prefix}`).toBeLessThanOrEqual(64);
    expect(jsonName, `prefix ${prefix}`).toBe(name);
  }
});

// Usefulness: verifies a secret-named environment value inside a long unknown key is redacted
// before the cut, so no part of the value reaches the envelope field.
test("a secret value across the key cut leaves no part in the name", () => {
  const value = "zzsecretvalue2428";
  vi.stubEnv("AGENT_UNKNOWN_KEY_TOKEN", value);
  try {
    const key = `${"a".repeat(52)}${value}${"b".repeat(30)}`;
    const parsed = parseReportRecord(
      record({ conclusion: "done", why: "tests pass", blockers: "none", [key]: "x" }),
    );

    expect(parsed.unknownKeys).toHaveLength(1);
    const [name] = parsed.unknownKeys;
    expect(name.length).toBeLessThanOrEqual(64);
    expect(name).not.toContain("zzsecret");
    expect(name).not.toContain("value2428");
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: verifies the unknown-key diagnostic holds key names only and no value text, because
// the field is a diagnostic rather than a second copy of the response.
test("an unknown key field holds no value text", () => {
  const marker = "UNKNOWN-KEY-VALUE-MARKER-2428";
  const parsed = parseReportRecord(
    record({ conclusion: "done", why: "tests pass", blockers: "none", questions: [marker] }),
  );

  expect(parsed.unknownKeys).toEqual(["questions"]);
  expect(JSON.stringify(parsed)).not.toContain(marker);
});

// Usefulness: verifies a duplicated key at the top level is refused from the raw text, because
// JSON.parse would keep only the last value.
test("a duplicated top-level key yields a null report", () => {
  const response =
    '```agent-loop-report\n{"conclusion":"done","conclusion":"other","why":"tests pass","blockers":"none"}\n```';

  expect(parseReportRecord(response).report).toBeNull();
});

// Usefulness: verifies duplicate detection reads nesting, which a plain JSON.parse check cannot see.
test("a duplicated nested key is detected from the raw text", () => {
  expect(hasDuplicateJsonKeys('{"a":{"b":1,"b":2}}')).toBe(true);
  expect(hasDuplicateJsonKeys('{"a":[{"b":1,"c":2}]}')).toBe(false);
  expect(hasDuplicateJsonKeys('{"a":"x\\"y","a":2}')).toBe(true);
});

// Usefulness: verifies a value that is neither a string nor an array of strings is refused, so the
// report keeps its string shape.
test("a value of another type yields a null report", () => {
  const parsed = parseReportRecord(
    record({ conclusion: "done", why: "tests pass", blockers: "none", checks: 5 }),
  );

  expect(parsed.report).toBeNull();
});

// Usefulness: verifies an empty or whitespace-only string is refused, because it supplies no result.
test("an empty string yields a null report", () => {
  expect(
    parseReportRecord(record({ conclusion: "done", why: "  ", blockers: "none" })).report,
  ).toBeNull();
  expect(
    parseReportRecord(record({ conclusion: "done", why: "ok", blockers: ["none", " "] })).report,
  ).toBeNull();
});

// Usefulness: verifies a worker record that carries a verdict is refused, so a worker cannot supply
// a reviewer gate input.
test("a worker record with verdict yields a null report", () => {
  const parsed = parseReportRecord(
    record({ conclusion: "done", why: "tests pass", blockers: "none", verdict: "accept" }),
  );

  expect(parsed.report).toBeNull();
});

// Usefulness: verifies a reviewer record without a verdict is refused, so the accept gate never reads
// an absent verdict as acceptance.
test("a reviewer record with no verdict yields a null report", () => {
  const parsed = parseReportRecord(
    record({ conclusion: "done", why: "tests pass", blockers: "none", checks: "node --test" }),
    { reviewer: true },
  );

  expect(parsed.report).toBeNull();
  expect(parsed.missingLabels).toContain("Verdict");
});

// Usefulness: verifies a competing verdict line outside the record fails closed when it disagrees,
// because two readers of one response must not disagree on the verdict.
test("a competing Verdict line that states another verdict yields a null report", () => {
  const parsed = parseReportRecord(`Verdict: reject\n${REVIEWER}`, { reviewer: true });

  expect(parsed.report).toBeNull();
  expect(parsed.verdict).toBeNull();
});

// Usefulness: verifies a competing verdict line that agrees with the record is allowed, so an
// ordinary restatement does not fail a valid review.
test("a competing Verdict line that states the same verdict is allowed", () => {
  const parsed = parseReportRecord(`Verdict: accept\n${REVIEWER}`, { reviewer: true });

  expect(parsed.report).not.toBeNull();
  expect(parsed.verdict).toBe("accept");
});

// Usefulness: verifies a Verdict line inside a fence is quoted text, so a fixture or diff cannot
// refuse a valid review.
test("a Verdict line inside a fence is ignored", () => {
  const quoted = "```text\nVerdict: reject\n```\n";
  const parsed = parseReportRecord(`${quoted}${REVIEWER}`, { reviewer: true });

  expect(parsed.report).not.toBeNull();
  expect(parsed.verdict).toBe("accept");
});

// Usefulness: verifies a tagged line inside another fence is quoted text, so a pasted example is no
// record.
test("a tagged opening line inside another fence is no record", () => {
  const response = `\`\`\`text\n${WORKER}\n\`\`\``;

  expect(hasReportRecordAttempt(response)).toBe(false);
  expect(parseReportRecord(response).report).toBeNull();
});

// Usefulness: verifies array values join with "; " into the string shape the parent reads.
test("array values join with a semicolon and a space", () => {
  const parsed = parseReportRecord(
    record({
      conclusion: "done",
      why: [" first ", "second"],
      blockers: "none",
      checks: ["node --test", "npm run lint"],
    }),
  );

  expect(parsed.report.why).toBe("first; second");
  expect(parsed.report.checks).toBe("node --test; npm run lint");
});

// Usefulness: verifies an empty blockers array reads as "none", which the report prompt tells the
// child to use.
test("an empty blockers array reads as none", () => {
  const parsed = parseReportRecord(record({ conclusion: "done", why: "tests pass", blockers: [] }));

  expect(parsed.report.blockers).toBe("none");
});

// Usefulness: verifies an absent, null, or empty optional value reads as null, so an omitted optional
// key never becomes an empty string.
test("an absent, null, or empty optional value reads as null", () => {
  const absent = parseReportRecord(WORKER);
  const nulled = parseReportRecord(
    record({ conclusion: "done", why: "tests pass", blockers: "none", checks: null }),
  );
  const empty = parseReportRecord(
    record({ conclusion: "done", why: "tests pass", blockers: "none", notes: [] }),
  );

  expect(absent.report.checks).toBeNull();
  expect(absent.report.notes).toBeNull();
  expect(absent.report.deferred).toBeNull();
  expect(nulled.report.checks).toBeNull();
  expect(empty.report.notes).toBeNull();
});

// Usefulness: verifies the missing-label diagnosis names each required label that a JSON object
// lacks, so the parent learns what to ask for without response text.
test("a valid object missing required labels names them", () => {
  const parsed = parseReportRecord(record({ conclusion: "done" }));

  expect(parsed.report).toBeNull();
  expect(parsed.missingLabels).toEqual(["Why", "Blockers"]);
});

// Usefulness: verifies a record value that points above the record is named, with the text before
// the tagged opening line as the outside text (ADR 0190, decision 9).
test("outsideReportRecordLabels names a record value that points above it", () => {
  const response = `Prose before the record.\n\n${record({
    conclusion: "done",
    why: "the failure described above.",
    blockers: "none",
  })}`;

  expect(outsideReportRecordLabels(response, parseReportRecord(response).report)).toEqual(["Why"]);
});

// Usefulness: verifies a record with no text before its opening line carries no outside label.
test("outsideReportRecordLabels reads no outside text before the record", () => {
  const response = record({
    conclusion: "done",
    why: "the failure described above.",
    blockers: "none",
  });

  expect(outsideReportRecordLabels(response, parseReportRecord(response).report)).toEqual([]);
});

// Usefulness: verifies the worker quoted-text exception and the reviewer refusal read the text
// before the record.
test("outsideReportRecordLabels keeps the worker exception and refuses it for a reviewer", () => {
  const before = "```text\nquoted evidence\n```";
  const response = `${before}\n${record({
    conclusion: "done",
    why: "the failure described above.",
    blockers: "none",
  })}`;
  const report = parseReportRecord(response).report;

  expect(outsideReportRecordLabels(response, report)).toEqual([]);
  expect(outsideReportRecordLabels(response, report, { exception: false })).toEqual(["Why"]);
});

// Usefulness: verifies a label that says its result is "quoted above", alone or before a coordinated predicate, is named outside the exception and kept inside it (#2432, #2453).
test("outsideReportRecordLabels names a label whose result is quoted above", () => {
  const value = "The final text of lines 10, 20 and 30 is quoted above.";
  const plain = `One plain paragraph.\n\n${record({
    conclusion: "done",
    why: value,
    blockers: "none",
  })}`;
  expect(outsideReportRecordLabels(plain, parseReportRecord(plain).report)).toEqual(["Why"]);

  for (const pointer of [
    "The error is **quoted above**.",
    "The error is quoted **above**.",
    "The error is quoted above (lines 10-20).",
    "The error is quoted above - 3 lines.",
    "The error is quoted above verbatim.",
    "The error is _quoted above_.",
    "The error is quoted _above_.",
    "A `run` error is quoted above.",
    'The "no such file" error is quoted above in full.',
    "A literal backtick (`` ` ``) breaks it. Parser output is quoted above. Reproduce with `vp test`.",
    "The result is quoted above and applies here.",
    "The error is quoted above and matches the log.",
    "The error is quoted above and matches the log from the target environment.",
    "These results are quoted above and match the log.",
    "The error is quoted above and fails on retry.",
    "Build output from staging is quoted above, and the fix follows.",
    "CI output is quoted above, so the cause is clear.",
    "The original stack trace from staging is quoted above, and a retry passed.",
  ]) {
    const response = `One plain paragraph.\n\n${record({
      conclusion: "done",
      why: pointer,
      blockers: "none",
    })}`;
    expect(
      outsideReportRecordLabels(response, parseReportRecord(response).report),
      pointer,
    ).toEqual(["Why"]);
  }

  const full = `One plain paragraph.\n\n${record({
    conclusion: "done",
    why: "The final text of lines 10, 20 and 30 is quoted above in full.",
    blockers: "none",
  })}`;
  expect(outsideReportRecordLabels(full, parseReportRecord(full).report)).toEqual(["Why"]);

  for (const exceptionValue of [value, "The result is quoted above and applies here."]) {
    const quoted = `> quoted evidence\n${record({
      conclusion: "done",
      why: exceptionValue,
      blockers: "none",
    })}`;
    const quotedReport = parseReportRecord(quoted).report;
    expect(outsideReportRecordLabels(quoted, quotedReport), exceptionValue).toEqual([]);
    expect(
      outsideReportRecordLabels(quoted, quotedReport, { exception: false }),
      exceptionValue,
    ).toEqual(["Why"]);
  }
});

// Usefulness: verifies a quoted-above comparison, a coordinated new subject, or a mention is no outside pointer and does not cancel the worker exception (#2432, #2453).
test("outsideReportRecordMatch keeps quoted-above comparisons and mentions out", () => {
  const runner = "The managed runner was quoted above our budget at $240 per month";
  const plain = `One plain paragraph.\n\n${record({
    conclusion: "done",
    why: runner,
    blockers: "none",
  })}`;
  expect(outsideReportRecordLabels(plain, parseReportRecord(plain).report)).toEqual([]);

  for (const comparison of [
    "Vendor A quoted above and Vendor B below our target price.",
    "The result is quoted above our budget.",
    "Bids were quoted above and below the threshold.",
    "Vendor A quoted above and others below our target.",
    "Prices quoted above and costs below the median.",
    "Hardware was quoted above and services below our budget.",
    "The renewal was quoted above but this year's pilot came in below the same budget.",
    "Vendor A quoted above and that supplier came in below our target.",
    "Vendor A quoted above and they came in below our target.",
    "Vendor A initially quoted above but they revised their quote to $12.50 per seat, under the $13 cap.",
    "Vendor A initially quoted above but they revised their quote to approx. $12 per seat, below our $13 cap.",
    "Our renewal was quoted above but has since been brought within budget.",
    "Paid seats have a $13 cap. Seats are quoted above but are within budget once the annual discount is applied.",
    "The cap is $13 per seat. Seats are quoted above and fail the budget check.",
    "The cap is $13 per seat. Seats are quoted above and fail procurement review.",
    "The cap is $13 per seat. The rate in the vendor's message is quoted above and fails the budget check at $15 per seat.",
    "The cap is $0.01 per text. SMS messages are quoted above and fail the budget check at $0.02 each.",
    "The unit test covers `quoted above and applies here`.",
    'The unit test covers "quoted above and applies here".',
    "The vendor quoted above in-house estimates.",
    "The vendor quoted above **our** budget.",
    "The regression test exercises `quoted above` in both roles.",
    'The regression test exercises "quoted above" in both roles.',
    "The unit test covers `quoted above in full`.",
    'The unit test covers "quoted above in full".',
    "The unit test covers “quoted above in full”.",
    "The unit test covers `` a `run` error is quoted above in full ``.",
  ]) {
    const response = `One plain paragraph.\n\n${record({
      conclusion: "done",
      why: comparison,
      blockers: "none",
    })}`;
    expect(
      outsideReportRecordLabels(response, parseReportRecord(response).report),
      comparison,
    ).toEqual([]);

    const excepted = `> quoted evidence\n${record({
      conclusion: "done",
      why: "The offer is shown above",
      blockers: "none",
      notes: comparison,
    })}`;
    expect(
      outsideReportRecordMatch(excepted, parseReportRecord(excepted).report),
      comparison,
    ).toEqual({ labels: [], exception: true });
  }

  const quoted = `> quoted evidence\n${record({
    conclusion: "done",
    why: "The offer is shown above",
    blockers: "none",
    notes: runner,
  })}`;
  const parsed = parseReportRecord(quoted).report;
  expect(outsideReportRecordMatch(quoted, parsed)).toEqual({ labels: [], exception: true });
});

// Usefulness: verifies a task tagged record supplies the comparison values, and a Markdown task
// stays the fallback until removal (ADR 0190, decision 9).
test("copiedTaskReportRecordLabels compares a task record and falls back to Markdown", () => {
  const task = record({
    conclusion: "the task conclusion",
    why: "the task why",
    blockers: "none",
  });
  const report = {
    conclusion: "the task conclusion",
    why: "a new reason",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  };

  expect(copiedTaskReportRecordLabels(report, task)).toEqual(["Conclusion"]);
  expect(
    copiedTaskReportRecordLabels(report, "Conclusion: the task conclusion\nWhy: x\nBlockers: none"),
  ).toEqual([]);
  expect(
    copiedTaskReportRecordLabels(report, record({ conclusion: "x", why: "y", blockers: "none" })),
  ).toEqual([]);
});

// Usefulness: verifies a json accept needs a non-empty checks value and a non-accept verdict fails
// the verdict check (ADR 0190, decision 2).
test("acceptanceFailure requires an accept with non-empty checks", () => {
  expect(acceptanceFailure({ checks: "  " }, "accept")).toBe("checks");
  expect(acceptanceFailure({ checks: null }, "accept")).toBe("checks");
  expect(acceptanceFailure({ checks: "t" }, "reject")).toBe("verdict");
  expect(acceptanceFailure({ checks: "t" }, "accept")).toBeNull();
});

// Usefulness: verifies the tagged opening line must sit at column 0, so leading indentation never
// becomes a record (ADR 0190, decision 1).
test("an indented tagged opening line yields no record", () => {
  const indented = `  ${record({ conclusion: "done", why: "ok", blockers: "none" })}`;

  expect(hasReportRecordAttempt(indented)).toBe(false);
  expect(parseReportRecord(indented).report).toBeNull();
});

const escaped = (text) => `\\${text}`;
const escapedMultiline = (value, tag = "agent-loop-report") => {
  const body = Object.entries(value)
    .map(([key, item]) => `  ${JSON.stringify(key)}: ${JSON.stringify(item)}`)
    .join(",\n");
  return escaped(`\`\`\`${tag}\n{\n${body}\n}\n\`\`\``);
};

// Usefulness: verifies one escaped opening line still yields a worker record, so a child that
// escapes the fence does not cost the parent another turn (issue #2476).
test("one escaped opening line parses when no exact tagged line stands", () => {
  const response = escaped(WORKER);

  expect(parseReportRecord(response).report).toMatchObject(WORKER_VALUE);
  expect(hasReportRecordAttempt(response)).toBe(true);
  expect(hasExactReportRecordAttempt(response)).toBe(false);
});

// Usefulness: verifies a multiline escaped reviewer record reads its verdict like the exact form,
// because the projected record is fenced again (issue #2476 review).
test("a multiline escaped reviewer record parses for accept and reject", () => {
  const accept = parseReportRecord(escapedMultiline(REVIEWER_VALUE), { reviewer: true });
  const reject = parseReportRecord(escapedMultiline({ ...REVIEWER_VALUE, verdict: "reject" }), {
    reviewer: true,
  });

  expect(accept.report).not.toBeNull();
  expect(accept.verdict).toBe("accept");
  expect(reject.report).not.toBeNull();
  expect(reject.verdict).toBe("reject");
});

// Usefulness: verifies a complete escaped record before a complete exact one reads the exact one,
// because the projection closes the escaped fence (issue #2476 review, checkbox 2).
test("a complete escaped record before a complete exact one reads the exact one", () => {
  const escapedWorker = escaped(
    record({ conclusion: "escaped", why: "escaped", blockers: "none" }),
  );
  const exactWorker = record({ conclusion: "exact", why: "exact", blockers: "none" });

  const parsed = parseReportRecord(`${escapedWorker}\n\n${exactWorker}`);

  expect(parsed.report).toMatchObject({ conclusion: "exact", why: "exact" });
});

// Usefulness: verifies the escaped record's verdict never replaces a later exact reviewer reject
// (issue #2476 review).
test("an escaped accept before an exact reject reads reject", () => {
  const escapedAccept = escaped(REVIEWER);
  const exactReject = record({ ...REVIEWER_VALUE, verdict: "reject" });

  const parsed = parseReportRecord(`${escapedAccept}\n\n${exactReject}`, { reviewer: true });

  expect(parsed.verdict).toBe("reject");
});

// Usefulness: verifies a lone escaped line in prose opens no fence, so a later exact record still
// parses (issue #2476 review).
test("an exact record after a lone escaped line still parses", () => {
  const response = `Prose before.\n\n${escaped("```agent-loop-report")}\n\n${WORKER}`;

  expect(parseReportRecord(response).report).toMatchObject(WORKER_VALUE);
});

// Usefulness: verifies two complete escaped records give no report, because two candidate records
// could disagree (issue #2476).
test("two complete escaped records yield a null report", () => {
  const second = record({ conclusion: "other", why: "other", blockers: "none" });

  expect(parseReportRecord(`${escaped(WORKER)}\n\n${escaped(second)}`).report).toBeNull();
});

// Usefulness: verifies a competing Verdict line outside an escaped reviewer record is refused as
// for the exact form (issue #2476 review).
test("a competing Verdict line outside an escaped reviewer record is refused", () => {
  const parsed = parseReportRecord(`Verdict: reject\n${escaped(REVIEWER)}`, { reviewer: true });

  expect(parsed.report).toBeNull();
  expect(parsed.verdict).toBeNull();
});

// Usefulness: verifies an exact tag quoted inside a longer fence gives no escaped report, because
// the projection turns the escaped line into a plain fence (issue #2476 review).
test("an exact tag quoted in a longer fence gives no escaped report", () => {
  const fencedExact = `\`\`\`text\n${WORKER}\n\`\`\`\n\n${escaped(WORKER)}`;

  expect(parseReportRecord(fencedExact).report).toBeNull();
});

// Usefulness: verifies an escaped line inside another fence is quoted text, so a pasted example is
// no record (issue #2476).
test("an escaped opening line inside another fence is no record", () => {
  const response = `\`\`\`text\n${escaped(WORKER)}\n\`\`\``;

  expect(hasReportRecordAttempt(response)).toBe(false);
  expect(parseReportRecord(response).report).toBeNull();
});

// Usefulness: verifies an init task record keeps the exact opening line only, so the escaped form
// stays with child records (issue #2476).
test("an init task record keeps the exact opening line only", () => {
  expect(parseTaskReportRecord(escaped(WORKER)).report).toBeNull();
  expect(parseTaskReportRecord(WORKER).report).not.toBeNull();
});

// Usefulness: verifies every listed readable form that agrees with an accept record is allowed
// (ADR 0190, decision 4).
test("the decision 4 reader allows matching accept forms", () => {
  const forms = [
    "Verdict: accept",
    "**Verdict:** accept",
    "**Verdict**: accept",
    "**Verdict: accept**",
    "Verdict: `accept`.",
    "Verdict: **accept** — all checks passed.",
  ];
  for (const form of forms) {
    const parsed = parseReportRecord(`${form}\n${REVIEWER}`, { reviewer: true });
    expect(parsed.report, form).not.toBeNull();
    expect(parsed.verdict, form).toBe("accept");
  }
});

// Usefulness: verifies a conflicting verdict and an unreadable verdict are refused before an accept
// record (ADR 0190, decision 4).
test("the decision 4 reader refuses conflicting and unreadable lines", () => {
  const forms = [
    "Verdict: reject",
    "**Verdict:** reject",
    "**Verdict**: reject",
    "**Verdict: reject**",
    "Verdict: `reject`.",
    "Verdict: **reject** — all checks passed.",
    "Verdict: accept?",
    "Verdict: accept or reject",
    "Verdict: pending",
  ];
  for (const form of forms) {
    expect(parseReportRecord(`${form}\n${REVIEWER}`, { reviewer: true }).report, form).toBeNull();
  }
});

// Usefulness: verifies a selected competing verdict line with no readable verdict refuses the
// record instead of being ignored (ADR 0190, decision 4).
test("an unreadable competing verdict line refuses the record", () => {
  const parsed = parseReportRecord(`**Verdict:**\n${REVIEWER}`, { reviewer: true });

  expect(parsed.report).toBeNull();
  expect(parsed.verdict).toBeNull();
});

// Usefulness: verifies an init task may hold instructions after its record, so its copied value is
// still found without the child-response last-text rule (ADR 0190, decision 9).
test("a task record with text after it supplies the copied values", () => {
  const task = `${record({ conclusion: "the task conclusion", why: "the task reason", blockers: "none" })}\nFollow the instructions above.`;
  const report = {
    conclusion: "the task conclusion",
    why: "a new reason",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  };

  expect(copiedTaskReportRecordLabels(report, task)).toEqual(["Conclusion"]);
});

// Usefulness: verifies a matching reject line is allowed before a reject record and a conflicting
// accept line is refused (ADR 0190, decision 4).
test("the decision 4 reader allows a matching reject line", () => {
  const reject = record({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: "node --test",
    verdict: "reject",
  });
  const matching = parseReportRecord(`Verdict: reject — see Blockers.\n${reject}`, {
    reviewer: true,
  });
  const conflicting = parseReportRecord(`Verdict: accept\n${reject}`, { reviewer: true });
  const unreadable = parseReportRecord(`Verdict: reject — not accept-ready\n${reject}`, {
    reviewer: true,
  });

  expect(matching.report).not.toBeNull();
  expect(matching.verdict).toBe("reject");
  expect(conflicting.report).toBeNull();
  expect(unreadable.report).toBeNull();
});

// Usefulness: verifies an init task record followed by an unreadable verdict instruction still
// supplies its copied values, while the same shape in a child response still fails (decision 9).
test("an init task record ignores a trailing unreadable verdict and a child response does not", () => {
  const task = `${record({ conclusion: "task", why: "reason", blockers: "none", verdict: "accept" })}\nVerdict: accept or reject`;
  const report = {
    conclusion: "task",
    why: "a new reason",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  };
  const child = `Verdict: accept or reject\n${record({ conclusion: "task", why: "reason", blockers: "none", verdict: "accept" })}`;

  expect(copiedTaskReportRecordLabels(report, task)).toEqual(["Conclusion"]);
  expect(parseReportRecord(child, { reviewer: true }).report).toBeNull();
});

// Usefulness: verifies the decision 4 reader counts every verdict word and reads only the first word
// after the label, so a later accept cannot change a reject line (ADR 0190, decision 4).
test("the decision 4 reader counts verdict words and reads the first word", () => {
  const conflicting = parseReportRecord(
    `Verdict — reject: accept only after CI passes.\n${REVIEWER}`,
    { reviewer: true },
  );
  const dashed = parseReportRecord(`Verdict — accept: all checks passed.\n${REVIEWER}`, {
    reviewer: true,
  });
  const hyphen = parseReportRecord(`Verdict - accept\n${REVIEWER}`, { reviewer: true });
  const twoWords = parseReportRecord(`Verdict: accept, not reject\n${REVIEWER}`, {
    reviewer: true,
  });

  expect(conflicting.report).toBeNull();
  expect(dashed.report).not.toBeNull();
  expect(dashed.verdict).toBe("accept");
  expect(hyphen.report).not.toBeNull();
  expect(twoWords.report).toBeNull();
});
