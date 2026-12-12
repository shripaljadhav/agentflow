import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { applyTriage, decideTriage, normalizeDecision, triageAll, TRIAGED_MARKER, type TriageDecision } from "../src/triage/triage.js";
import { buildQueue, priorityOf } from "../src/autopilot/queue.js";
import type { AgentFlowConfig } from "../src/config.js";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FakeTracker, mockAnthropic, tempDir } from "./helpers.js";

const config: AgentFlowConfig = { tracker: "fake", trackerConfig: {} };

function decision(over: Partial<TriageDecision>): TriageDecision {
  return {
    kind: "feature", summary: "s", outcome: "ready", reason: "Clear and small.", questions: [],
    acceptanceCriteria: ["Given a walker, when they save a route, then it appears in their list."],
    reproSteps: [], platforms: [], assumptions: ["Routes are private by default."], stories: [], ...over,
  };
}

async function newTicket(tracker: FakeTracker, title = "Save routes", body = "Walkers want to save routes.", labels = ["needs-triage"]) {
  const ref = await tracker.createTicket({ kind: "story", title, body, labels });
  return tracker.getTicket(ref.id);
}

test("a clear ticket gets acceptance criteria in its description and goes to the agent", async () => {
  const tracker = new FakeTracker();
  const t = await newTicket(tracker);
  await applyTriage(tracker, t, decision({ platforms: ["web-mobile"] }), config);
  const after = tracker.tickets.get(t.id)!;
  assert.match(after.description, /^Walkers want to save routes\.\n\n## Acceptance criteria\n\n- Given a walker/);
  assert.match(after.description, /Prove on: web-mobile/);
  assert.ok(after.description.includes(TRIAGED_MARKER));
  assert.deepEqual(after.labels, ["ready-for-agent"]);
  assert.match(after.comments[0], /ready to build[\s\S]*Assumptions made[\s\S]*private by default/);

  // Re-triaging never appends the criteria twice.
  await applyTriage(tracker, after, decision({}), config);
  assert.equal(tracker.tickets.get(t.id)!.description.match(/## Acceptance criteria/g)!.length, 1);
});

test("a bug is labelled as a bug, with reproduction steps, so resolve will demand a failing run first", async () => {
  const tracker = new FakeTracker();
  const t = await newTicket(tracker, "Total wrong", "The total is wrong.");
  await applyTriage(tracker, t, decision({ kind: "bug", reproSteps: ["Add two items", "Open the cart"] }), config);
  const after = tracker.tickets.get(t.id)!;
  assert.deepEqual(after.labels.sort(), ["bug", "ready-for-agent"]);
  assert.match(after.description, /## Steps to reproduce\n\n1\. Add two items\n2\. Open the cart/);
});

test("an unclear ticket gets specific questions and needs-info, not a guess", async () => {
  const tracker = new FakeTracker();
  const t = await newTicket(tracker);
  await applyTriage(tracker, t, decision({ outcome: "needs-info", questions: ["Should routes be public?", "How many can a free user save?"] }), config);
  const after = tracker.tickets.get(t.id)!;
  assert.deepEqual(after.labels, ["needs-info"]);
  assert.match(after.comments[0], /1\. Should routes be public\?\n2\. How many/);
  assert.equal(after.description, "Walkers want to save routes.", "description untouched");
});

test("sensitive work goes to a person", async () => {
  const tracker = new FakeTracker();
  const t = await newTicket(tracker, "Add card payments");
  await applyTriage(tracker, t, decision({ outcome: "needs-human", reason: "Moves money." }), config);
  const after = tracker.tickets.get(t.id)!;
  assert.deepEqual(after.labels, ["ready-for-human"]);
  assert.match(after.comments[0], /needs a person[\s\S]*Moves money[\s\S]*Suggested acceptance criteria/);
});

test("a big ticket is split into ready stories, and a crash mid-split resumes without duplicates", async () => {
  const tracker = new FakeTracker();
  const t = await newTicket(tracker, "Route sharing", "Everything about sharing routes.");
  const stories = ["Share a link", "See shared routes", "Unshare"].map((title) => ({ title, userStory: "", acceptanceCriteria: ["Given..., then..."], platforms: [] as never[] }));
  const d = decision({ outcome: "split", kind: "epic", stories });

  tracker.failOnCreate = 4; // parent was #1; children are #2, #3, then the 3rd child fails
  await assert.rejects(applyTriage(tracker, t, d, config), /simulated crash/);
  tracker.failOnCreate = undefined;
  await applyTriage(tracker, tracker.tickets.get(t.id)!, d, config);

  const children = [...tracker.tickets.values()].filter((x) => x.parentId === t.id);
  assert.deepEqual(children.map((c) => c.title), ["Share a link", "See shared routes", "Unshare"]);
  assert.ok(children.every((c) => c.labels.includes("ready-for-agent")));
  assert.match(children[0].description, /Split from 1 \(Route sharing\)/);
  assert.match(tracker.tickets.get(t.id)!.description, /- Share a link \(→ 2\)\n- See shared routes \(→ 3\)\n- Unshare \(→ \d\)/);
});

test("decisions that can't be acted on are rejected, so Claude is asked to fix them", () => {
  assert.throws(() => normalizeDecision(decision({ acceptanceCriteria: [] })), /at least one acceptance criterion/);
  assert.throws(() => normalizeDecision(decision({ outcome: "needs-info", questions: [] })), /at least one question/);
  assert.throws(() => normalizeDecision(decision({ outcome: "split", stories: [] })), /at least two stories/);
  assert.throws(() => normalizeDecision({ ...decision({}), platforms: ["ios"] }), /unknown platform/);
});

test("triageAll works every needs-triage ticket and keeps going after a failure", async () => {
  const tracker = new FakeTracker();
  await newTicket(tracker, "A");
  await newTicket(tracker, "B");
  await newTicket(tracker, "Not new", "x", ["ready-for-agent"]);
  const results = await triageAll(tracker, config, {
    decide: async (t) => {
      if (t.title === "A") throw new Error("API down");
      return decision({});
    },
  });
  assert.deepEqual(results.map((r) => [r.id, r.error ?? r.outcome!.outcome]), [["1", "API down"], ["2", "ready"]]);
});

const savedEnv = { ...process.env };
before(() => {
  process.env.ANTHROPIC_API_KEY = "test-key";
});
after(() => {
  process.env = savedEnv;
});

test("decideTriage asks Claude with the ticket, the project docs, and a strict schema", async () => {
  const api = await mockAnthropic([{ text: JSON.stringify(decision({})) }]);
  process.env.ANTHROPIC_BASE_URL = api.url;
  try {
    const tracker = new FakeTracker();
    const t = await newTicket(tracker, "Save routes", "Walkers want to save routes.", ["needs-triage", "P1"]);
    const d = await decideTriage(t, { projectContext: "--- CONTEXT.md ---\nA route is a walk." });
    assert.equal(d.outcome, "ready");
    const req = api.requests[0];
    assert.equal(req.output_config.format.type, "json_schema");
    assert.deepEqual(req.output_config.format.schema.properties.outcome.enum, ["ready", "needs-info", "split", "needs-human"]);
    assert.match(req.messages[0].content, /Ticket 1: Save routes[\s\S]*Labels: needs-triage, P1[\s\S]*A route is a walk/);
  } finally {
    await api.close();
  }
});

// --- queue -------------------------------------------------------------------

test("the queue: most urgent first, then plan order; blocked, wrong-sprint and human tickets wait", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const tracker = new FakeTracker();
    const mk = async (title: string, labels: string[], over: Record<string, unknown> = {}) => {
      const ref = await tracker.createTicket({ kind: "story", title, body: (over.body as string) ?? "", labels });
      Object.assign(tracker.tickets.get(ref.id)!, over);
      return ref.id;
    };
    const a = await mk("Plan story A", ["ready-for-agent"], { iteration: "Sprint 1" });
    const b = await mk("Plan story B (needs A)", ["ready-for-agent"], { iteration: "Sprint 1" });
    const urgent = await mk("Urgent bug", ["ready-for-agent", "P0"], { iteration: "Sprint 1" });
    await mk("Next sprint", ["ready-for-agent"], { iteration: "Sprint 2" });
    await mk("Human", ["ready-for-agent", "ready-for-human"], { iteration: "Sprint 1" });
    await mk("Body dependency", ["ready-for-agent"], { iteration: "Sprint 1", body: `Depends on: #${b}` });

    // A seeded plan where B depends on A.
    mkdirSync(path.join(dir, "docs/plan"), { recursive: true });
    writeFileSync(path.join(dir, "docs/plan/p.yaml"), `product: P
epics:
  - id: E1
    title: E
    features:
      - id: F1
        title: F
        stories:
          - { id: S1, title: A, acceptanceCriteria: [x] }
          - { id: S2, title: B, acceptanceCriteria: [x], dependsOn: [S1] }
`);
    writeFileSync(path.join(dir, "docs/plan/p.yaml.state.json"), JSON.stringify({ nodes: { S1: { trackerId: a }, S2: { trackerId: b } }, linkedDeps: {} }));

    const q = await buildQueue(tracker, dir, { iteration: "Sprint 1" });
    assert.deepEqual(q.ready.map((e) => e.ticket.title), ["Urgent bug", "Plan story A"]);
    const waiting = Object.fromEntries(q.waiting.map((w) => [w.ticket.title, w.reason]));
    assert.match(waiting["Plan story B (needs A)"], new RegExp(`waiting on ${a}`));
    assert.match(waiting["Body dependency"], new RegExp(`waiting on ${b}`));
    assert.match(waiting["Next sprint"], /not in Sprint 1 \(it's in Sprint 2\)/);
    assert.match(waiting["Human"], /ready-for-human/);

    tracker.tickets.get(a)!.state = "closed";
    const q2 = await buildQueue(tracker, dir, { iteration: "Sprint 1" });
    assert.ok(q2.ready.some((e) => e.ticket.title === "Plan story B (needs A)"), "unblocked once A is done");
  } finally {
    cleanup();
  }
});

test("priority comes from the tracker's field, else from labels", () => {
  const t = (labels: string[], priority?: number) => ({ id: "1", title: "", description: "", labels, state: "open", priority });
  assert.equal(priorityOf(t([], 2)), 2);
  assert.equal(priorityOf(t(["priority: high"])), 2);
  assert.equal(priorityOf(t(["P0"])), 1);
  assert.equal(priorityOf(t(["priority:low"])), 4);
  assert.equal(priorityOf(t([])), 3.5);
});
