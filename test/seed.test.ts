import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { assertValidPlan } from "../src/plan/schema.js";
import { seedPlan } from "../src/plan/seed.js";
import { planStatus, renderPlanStatus } from "../src/plan/status.js";
import { FakeTracker, tempDir } from "./helpers.js";

const ac = ["Given a, when b, then c."];
const plan = assertValidPlan({
  product: "Walk Share",
  epics: [{
    id: "E1", title: "Routes",
    features: [{
      id: "F1", title: "Record",
      stories: [
        { id: "S1", title: "Draw", acceptanceCriteria: ac },
        { id: "S2", title: "Save", acceptanceCriteria: ac, dependsOn: ["S1"] },
        { id: "S3", title: "Share", acceptanceCriteria: ac, dependsOn: ["S1", "S2"], platforms: ["web-mobile"] },
      ],
    }],
  }],
});

test("seed creates every ticket with its hierarchy, labels and dependencies", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const tracker = new FakeTracker();
    const result = await seedPlan(plan, tracker, path.join(dir, "plan.yaml.state.json"));
    assert.equal(result.created.length, 5);
    assert.equal(result.linked.length, 3);

    const byTitle = Object.fromEntries([...tracker.tickets.values()].map((t) => [t.title, t]));
    const epic = byTitle["Walk Share — Routes"];
    const feature = byTitle["Walk Share — Record"];
    const s1 = byTitle["Walk Share — Draw"];
    const s3 = byTitle["Walk Share — Share"];
    assert.equal(feature.parentId, epic.id);
    assert.equal(s1.parentId, feature.id);
    assert.ok(s1.labels.includes("ready-for-agent"));
    assert.equal(s3.dependsOn.length, 2);
    assert.match(s3.description, /Prove on: web-mobile/);
  } finally {
    cleanup();
  }
});

test("a seed that crashes partway resumes without creating anything twice", async () => {
  const { dir, cleanup } = tempDir();
  const statePath = path.join(dir, "plan.yaml.state.json");
  try {
    const tracker = new FakeTracker();
    tracker.failOnCreate = 4; // dies creating the 4th ticket
    await assert.rejects(seedPlan(plan, tracker, statePath), /simulated crash/);
    assert.equal(tracker.tickets.size, 3);
    assert.equal(Object.keys(JSON.parse(readFileSync(statePath, "utf-8")).nodes).length, 3, "checkpointed as it went");

    tracker.failOnCreate = undefined;
    const second = await seedPlan(plan, tracker, statePath);
    assert.equal(second.skipped.length, 3);
    assert.equal(second.created.length, 2);
    assert.equal(tracker.tickets.size, 5, "no duplicates");

    const third = await seedPlan(plan, tracker, statePath);
    assert.equal(third.created.length, 0);
    assert.equal(third.linked.length, 0, "a story with two dependencies isn't re-linked");
    assert.equal(tracker.tickets.size, 5);
    assert.equal(tracker.linkCalls, 3, "every dependency linked exactly once across all runs");
  } finally {
    cleanup();
  }
});

test("a seed that crashes while linking resumes without double-linking", async () => {
  const { dir, cleanup } = tempDir();
  const statePath = path.join(dir, "plan.yaml.state.json");
  try {
    const tracker = new FakeTracker();
    tracker.failOnLink = 2;
    await assert.rejects(seedPlan(plan, tracker, statePath), /simulated crash/);
    tracker.failOnLink = undefined;
    const second = await seedPlan(plan, tracker, statePath);
    assert.equal(second.linked.length, 2, "only the links not yet made");
    const totalLinks = [...tracker.tickets.values()].reduce((n, t) => n + t.dependsOn.length, 0);
    assert.equal(totalLinks, 3);
  } finally {
    cleanup();
  }
});

test("plan status reports what's created, done and blocked", async () => {
  const { dir, cleanup } = tempDir();
  const statePath = path.join(dir, "plan.yaml.state.json");
  try {
    const tracker = new FakeTracker();
    tracker.failOnCreate = 5; // S3 never gets created
    await assert.rejects(seedPlan(plan, tracker, statePath), /simulated crash/);
    const report = await planStatus(plan, tracker, statePath);
    const text = renderPlanStatus(report);
    assert.match(text, /S2 .*\[blocked by: S1\]/);
    assert.match(text, /1 not yet created/);
  } finally {
    cleanup();
  }
});
