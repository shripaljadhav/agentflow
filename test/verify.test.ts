import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { verifySession } from "../src/proof/verify.js";
import type { SessionResult, TargetResult } from "../src/proof/runner.js";
import { tempDir } from "./helpers.js";

/** Writes a session (with real non-empty video/trace files) to disk and returns it. */
function writeSession(dir: string, targets: Partial<TargetResult>[], extra: Partial<SessionResult> = {}): SessionResult {
  const full: TargetResult[] = targets.map((t, i) => {
    const tdir = path.join(dir, `t${i}`);
    mkdirSync(tdir, { recursive: true });
    writeFileSync(path.join(tdir, "video.webm"), "video");
    writeFileSync(path.join(tdir, "trace.zip"), "trace");
    return {
      name: `target ${i}`,
      platform: "web-desktop",
      browser: "chromium",
      viewport: { width: 1280, height: 720 },
      passed: true,
      steps: [{ step: { action: "goto", path: "/" }, ok: true }],
      videoPath: path.join(tdir, "video.webm"),
      tracePath: path.join(tdir, "trace.zip"),
      ...t,
    };
  });
  const session: SessionResult = {
    sessionId: "s1", name: "n", covers: [], startedAt: "", finishedAt: "",
    passed: full.every((t) => t.passed), targets: full, sessionDir: dir, ...extra,
  };
  writeFileSync(path.join(dir, "verdict.json"), JSON.stringify(session));
  return session;
}

test("a session that passed on every target verifies and lists its platforms", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = writeSession(dir, [{ platform: "web-desktop" }, { platform: "web-mobile", name: "phone" }]);
    const v = await verifySession(s);
    assert.deepEqual(v.reasons, []);
    assert.equal(v.verified, true);
    assert.deepEqual(v.provenPlatforms.sort(), ["web-desktop", "web-mobile"]);
  } finally {
    cleanup();
  }
});

test("one failing target fails the whole session and proves nothing", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = writeSession(dir, [
      { platform: "web-desktop" },
      { platform: "web-mobile", name: "phone", passed: false, steps: [{ step: { action: "click", locator: {} }, ok: false, error: "Timeout" }] },
    ]);
    const v = await verifySession(s);
    assert.equal(v.verified, false);
    assert.deepEqual(v.provenPlatforms, []);
    assert.ok(v.reasons.some((r) => r.startsWith("[phone] Failed at \"click\": Timeout")));
  } finally {
    cleanup();
  }
});

test("missing or empty evidence files are caught", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = writeSession(dir, [{}]);
    writeFileSync(s.targets![0].videoPath!, "");
    s.targets![0].tracePath = path.join(dir, "nope.zip");
    writeFileSync(path.join(dir, "verdict.json"), JSON.stringify(s));
    const v = await verifySession(s);
    assert.equal(v.verified, false);
    assert.ok(v.reasons.some((r) => r.includes("Video file is empty")));
    assert.ok(v.reasons.some((r) => r.includes("Trace file missing")));
  } finally {
    cleanup();
  }
});

test("a session whose claims don't match the verdict on disk is caught", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = writeSession(dir, [{}]);
    const lying = { ...s, sessionId: "someone-else" };
    assert.match((await verifySession(lying)).reasons.join(), /does not match/);

    const s2 = writeSession(dir, [{ passed: false, steps: [{ step: { action: "goto", path: "/" }, ok: false, error: "x" }] }], { passed: true });
    assert.match((await verifySession(s2)).reasons.join(), /not every target did/);
  } finally {
    cleanup();
  }
});

test("a target where every step was skipped doesn't count", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = writeSession(dir, [{ passed: false, steps: [{ step: { action: "goto", path: "/" }, ok: true, skipped: true }], error: "Every step is limited to other platforms" }]);
    const v = await verifySession(s);
    assert.equal(v.verified, false);
    assert.match(v.reasons.join(), /Every step is limited/);
  } finally {
    cleanup();
  }
});

test("a session recorded before multi-target runs still verifies, as web-desktop", async () => {
  const { dir, cleanup } = tempDir();
  try {
    writeFileSync(path.join(dir, "v.webm"), "x");
    writeFileSync(path.join(dir, "trace.zip"), "x");
    const legacy: SessionResult = {
      sessionId: "old", name: "n", covers: [], startedAt: "", finishedAt: "", passed: true,
      steps: [{ step: { action: "goto", path: "/" }, ok: true }],
      videoPath: path.join(dir, "v.webm"), tracePath: path.join(dir, "trace.zip"), sessionDir: dir,
    };
    writeFileSync(path.join(dir, "verdict.json"), JSON.stringify(legacy));
    const v = await verifySession(legacy);
    assert.equal(v.verified, true, v.reasons.join());
    assert.deepEqual(v.provenPlatforms, ["web-desktop"]);
  } finally {
    cleanup();
  }
});
