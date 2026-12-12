import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assessResolve, checkFailsBefore, isBug, type ResolveInput } from "../src/gate/resolve.js";
import type { GateResult } from "../src/gate/gate.js";
import type { SessionResult, StepResult } from "../src/proof/runner.js";
import type { AgentFlowConfig } from "../src/config.js";
import type { Ticket } from "../src/trackers/types.js";
import { tempDir } from "./helpers.js";

const goto: StepResult = { step: { action: "goto", path: "/" }, ok: true };
const click = (ok: boolean): StepResult => ({ step: { action: "click", locator: { text: "Save" } }, ok, ...(ok ? {} : { error: "Timeout" }) });

let n = 0;
/** A session on disk with real (non-empty) evidence files, so it verifies. */
function session(dir: string, opts: { passed?: boolean; steps?: StepResult[]; specHash?: string; fingerprint?: string; commit?: string; at?: string; targetError?: string } = {}): SessionResult {
  const id = `s${++n}`;
  const sdir = path.join(dir, id);
  mkdirSync(sdir, { recursive: true });
  writeFileSync(path.join(sdir, "video.webm"), "v");
  writeFileSync(path.join(sdir, "trace.zip"), "t");
  const passed = opts.passed ?? true;
  const s: SessionResult = {
    sessionId: id, name: "Save a route", covers: [],
    startedAt: opts.at ?? "2026-12-12T10:00:00.000Z", finishedAt: opts.at ?? "2026-12-12T10:00:00.000Z",
    passed,
    targets: [{
      name: "web-desktop", platform: "web-desktop", browser: "chromium", viewport: { width: 1440, height: 900 },
      passed, steps: opts.steps ?? [goto, click(passed)],
      videoPath: path.join(sdir, "video.webm"), tracePath: path.join(sdir, "trace.zip"),
      ...(opts.targetError ? { error: opts.targetError } : {}),
    }],
    sessionDir: sdir,
    specHash: opts.specHash ?? "spec-a",
    codeFingerprint: opts.fingerprint ?? "code-2",
    commit: opts.commit ?? "c2",
  };
  writeFileSync(path.join(sdir, "verdict.json"), JSON.stringify(s));
  return s;
}

function gate(opts: Partial<GateResult> & { specs?: string[] } = {}): GateResult {
  return {
    gateId: "g1", startedAt: "", finishedAt: "", passed: true, checks: [{ name: "Tests", run: "npm test", passed: true, exitCode: 0, durationMs: 1, logPath: "", tail: "" }],
    regression: (opts.specs ?? ["spec-a", "spec-old"]).map((h) => ({ specPath: `docs/evidence/${h}/acceptance.yaml`, specHash: h, name: h, passed: true, sessionId: "x", attempts: 1, failures: [] })),
    retired: [], problems: [], gateDir: "", codeFingerprint: "code-2", commit: "c2",
    ...opts,
  };
}

const ticket = (labels: string[] = [], type?: string): Ticket => ({ id: "42", title: "t", description: "", labels, state: "open", type });
const config: AgentFlowConfig = { tracker: "github", trackerConfig: {} };

function input(dir: string, over: Partial<ResolveInput> = {}): ResolveInput {
  return { ticket: ticket(), config, sessions: [session(dir)], gates: [gate()], current: { codeFingerprint: "code-2", commit: "c2" }, ...over };
}

test("a proven ticket with a passing gate on the current code resolves, with a summary for the ticket", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const d = await assessResolve(input(dir));
    assert.deepEqual(d.problems, []);
    assert.equal(d.ok, true);
    assert.match(d.summary.join("\n"), /Gate g1: 1 project check\(s\) and 2 regression spec\(s\) passed on commit c2/);
  } finally {
    cleanup();
  }
});

test("no gate run, or a gate on older code, blocks resolve", async () => {
  const { dir, cleanup } = tempDir();
  try {
    assert.match((await assessResolve(input(dir, { gates: [] }))).problems.join(), /No gate run yet/);
    const stale = await assessResolve(input(dir, { gates: [gate({ codeFingerprint: "code-1" })] }));
    assert.match(stale.problems.join(), /code has changed since the last gate run/);
  } finally {
    cleanup();
  }
});

test("a failing gate blocks resolve and names what broke", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const failed = gate({ passed: false, specs: [] });
    failed.regression = [{ specPath: "docs/evidence/7-login/acceptance.yaml", specHash: "h", name: "Login", passed: false, sessionId: "x", attempts: 2, failures: ["Timeout"] }];
    const d = await assessResolve(input(dir, { gates: [failed] }));
    assert.equal(d.ok, false);
    assert.match(d.problems.join(), /regression spec docs\/evidence\/7-login\/acceptance\.yaml/);
  } finally {
    cleanup();
  }
});

test("the ticket's own spec must be in the regression suite, so the feature stays protected", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const d = await assessResolve(input(dir, { gates: [gate({ specs: ["spec-old"] })] }));
    assert.match(d.problems.join(), /isn't in the regression suite/);
  } finally {
    cleanup();
  }
});

test("flaky specs are reported but don't block", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const g = gate();
    g.regression[1].flaky = true;
    const d = await assessResolve(input(dir, { gates: [g] }));
    assert.equal(d.ok, true);
    assert.match(d.notes.join(), /Flaky specs/);
  } finally {
    cleanup();
  }
});

test("a project can switch the gate off, and resolve says so", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const d = await assessResolve(input(dir, { gates: [], config: { ...config, gate: { required: false } } }));
    assert.equal(d.ok, true);
    assert.match(d.notes.join(), /switched off/);
  } finally {
    cleanup();
  }
});

test("bugs are recognised by label or tracker type", () => {
  assert.equal(isBug(ticket(["Bug"]), config), true);
  assert.equal(isBug(ticket([], "Bug"), config), true);
  assert.equal(isBug(ticket(["enhancement"]), config), false);
  assert.equal(isBug(ticket(["incident"]), { ...config, bugLabels: ["incident"] }), true);
});

test("a bug can't be resolved without a run that failed before the fix", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const d = await assessResolve(input(dir, { ticket: ticket(["bug"]) }));
    assert.match(d.problems.join(), /is a bug.*--before/s);
  } finally {
    cleanup();
  }
});

test("a bug resolves when the same spec failed on earlier code and passes now", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const before = session(dir, { passed: false, fingerprint: "code-1", commit: "c1", at: "2026-12-12T09:00:00.000Z" });
    const d = await assessResolve(input(dir, { ticket: ticket(["bug"]), before, isAncestor: () => true }));
    assert.deepEqual(d.problems, []);
    assert.match(d.summary.join(), /Bug reproduced first/);
  } finally {
    cleanup();
  }
});

test("the fails-before run is checked for every way it could prove nothing", () => {
  const { dir, cleanup } = tempDir();
  try {
    const after = [session(dir)];
    const early = "2026-12-12T09:00:00.000Z";
    const cases: [Parameters<typeof session>[1], RegExp][] = [
      [{ passed: true, at: early }, /passed, so it doesn't show the bug/],
      [{ passed: false, specHash: "spec-b", at: early, fingerprint: "code-1" }, /ran a different test/],
      [{ passed: false, at: early, fingerprint: "code-1", steps: [{ ...goto, ok: false, error: "net::ERR_CONNECTION_REFUSED" }] }, /very first step failed/],
      [{ passed: false, at: early, fingerprint: "code-1", targetError: "Couldn't start webkit" }, /browser didn't start/],
      [{ passed: false, at: "2026-12-12T11:00:00.000Z", fingerprint: "code-1" }, /recorded after the passing session/],
      [{ passed: false, at: early, fingerprint: "code-2" }, /exactly the same code/],
    ];
    for (const [opts, expected] of cases) {
      assert.match(checkFailsBefore(session(dir, opts), after).join("\n"), expected, JSON.stringify(opts));
    }
    const unrelated = session(dir, { passed: false, at: early, fingerprint: "code-1", commit: "other" });
    assert.match(checkFailsBefore(unrelated, after, () => false).join(), /isn't an earlier version/);
  } finally {
    cleanup();
  }
});
