import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { assertNoDependencyCycles, generateFromIdea, normalize, toSlug } from "../src/idea/generate.js";
import { assertNothingToOverwrite, writeIdeaOutputs } from "../src/idea/write.js";
import { assertValidPlan } from "../src/plan/schema.js";
import { scaffoldProject } from "../src/init/scaffold.js";
import { mockAnthropic, tempDir } from "./helpers.js";

/** What Claude's structured output looks like: every field present, empty where unused. */
function rawOutput(overrides: { cyclic?: boolean } = {}) {
  const story = (id: string, title: string, dependsOn: string[] = [], platforms: string[] = []) => ({
    id, title, context: "", userStory: "", requirements: [], businessRules: [],
    acceptanceCriteria: ["Given a walker, when they act, then it works."],
    dependsOn, readyForAgent: true, platforms,
  });
  return {
    productName: "Walk Share",
    slug: "Walk Share!",
    productBrief: "## What is this?\n\nRoutes.",
    architecture: "## System shape\n\nWeb app.",
    adrs: [{ title: "Use Postgres", slug: "use postgres", markdown: "## Decision\n\nPostgres." }],
    assumptions: ["Web only."],
    openQuestions: ["Which map provider?"],
    platforms: ["web-desktop", "web-mobile", "web-mobile"],
    plan: {
      product: "",
      summary: "Walkers share routes.",
      epics: [{
        id: "E1", title: "Routes", description: "",
        features: [{
          id: "F1", title: "Record", description: "",
          stories: [
            story("S1", "Draw", overrides.cyclic ? ["S2"] : [], ["web-mobile", "web-mobile"]),
            story("S2", "Save", ["S1"]),
          ],
        }],
      }],
    },
  };
}

test("normalize cleans the model output into a hand-written-looking plan", () => {
  const r = normalize(rawOutput());
  assert.equal(r.slug, "walk-share");
  assert.equal(r.plan.product, "Walk Share", "falls back to productName");
  assert.deepEqual(r.platforms, ["web-desktop", "web-mobile"], "duplicates removed");
  assert.deepEqual(r.plan.platforms, r.platforms);
  assert.equal(r.adrs[0].slug, "use-postgres");
  const [s1, s2] = r.plan.epics[0].features[0].stories;
  assert.deepEqual(s1.platforms, ["web-mobile"]);
  assert.equal(s2.platforms, undefined, "empty platforms dropped");
  assert.equal(s1.context, undefined, "empty strings dropped");
  assert.equal(s1.requirements, undefined, "empty arrays dropped");
  assert.equal("description" in r.plan.epics[0], false);
});

test("normalize defaults to web-desktop when no platforms are given", () => {
  const raw = rawOutput();
  raw.platforms = [];
  assert.deepEqual(normalize(raw).platforms, ["web-desktop"]);
});

test("normalize rejects a plan with a dependency cycle", () => {
  assert.throws(() => normalize(rawOutput({ cyclic: true })), /Dependency cycle: S1 -> S2 -> S1|S2 -> S1 -> S2/);
});

test("cycle detection finds longer cycles and ignores feature/epic dependencies", () => {
  const p = assertValidPlan({
    product: "p",
    epics: [{ id: "E1", title: "e", features: [{ id: "F1", title: "f", stories: [
      { id: "A", title: "a", acceptanceCriteria: ["x"], dependsOn: ["C"] },
      { id: "B", title: "b", acceptanceCriteria: ["x"], dependsOn: ["A"] },
      { id: "C", title: "c", acceptanceCriteria: ["x"], dependsOn: ["B"] },
    ] }] }],
  });
  assert.throws(() => assertNoDependencyCycles(p), /Dependency cycle/);
  p.epics[0].features[0].stories[0].dependsOn = ["F1"];
  assert.doesNotThrow(() => assertNoDependencyCycles(p));
});

test("toSlug makes safe file names", () => {
  assert.equal(toSlug("Walk Share!"), "walk-share");
  assert.equal(toSlug("  ***  "), "product");
  assert.ok(toSlug("x".repeat(80)).length <= 50);
});

test("writeIdeaOutputs replaces init's empty templates and writes a seedable plan", async () => {
  const { dir, cleanup } = tempDir();
  try {
    await scaffoldProject({ projectName: "Walk Share", projectRoot: dir, tracker: "github", trackerConfig: {} });
    const result = normalize(rawOutput());
    const { planPath, written } = await writeIdeaOutputs(result, "an app for dog walkers", dir);

    assert.equal(path.relative(dir, planPath), "docs/plan/walk-share.yaml");
    assert.equal(written.length, 4);
    const brief = readFileSync(path.join(dir, "docs/product-brief.md"), "utf-8");
    assert.match(brief, /^# Walk Share — Product Brief/);
    assert.match(brief, /## Assumptions made\n\n- Web only\./);
    assert.match(brief, /## Open questions for a human\n\n- Which map provider\?/);
    assert.match(brief, /`web-desktop`, `web-mobile`/);
    assert.doesNotMatch(brief, /Scaffolded empty/);

    const arch = readFileSync(path.join(dir, "docs/architecture.md"), "utf-8");
    assert.match(arch, /- \[Use Postgres\]\(adr\/0001-use-postgres\.md\)/, "ADRs numbered after 0000-template");
    assert.ok(existsSync(path.join(dir, "docs/adr/0001-use-postgres.md")));

    const reloaded = assertValidPlan(yaml.load(readFileSync(planPath, "utf-8")));
    assert.deepEqual(reloaded, result.plan, "the YAML round-trips to the same plan");
  } finally {
    cleanup();
  }
});

test("writeIdeaOutputs never overwrites a hand-written brief or an existing plan without force", async () => {
  const { dir, cleanup } = tempDir();
  try {
    mkdirSync(path.join(dir, "docs"), { recursive: true });
    writeFileSync(path.join(dir, "docs/product-brief.md"), "# My own brief\n");
    assert.throws(() => assertNothingToOverwrite(dir), /docs\/product-brief\.md/);
    await assert.rejects(writeIdeaOutputs(normalize(rawOutput()), "idea", dir), /already exist/);
    assert.equal(readFileSync(path.join(dir, "docs/product-brief.md"), "utf-8"), "# My own brief\n", "untouched");

    await writeIdeaOutputs(normalize(rawOutput()), "idea", dir, { force: true });
    assert.throws(() => assertNothingToOverwrite(dir, "walk-share"), /docs\/plan\/walk-share\.yaml/);
  } finally {
    cleanup();
  }
});

test("a forced re-run replaces an ADR with the same slug instead of duplicating it", async () => {
  const { dir, cleanup } = tempDir();
  try {
    mkdirSync(path.join(dir, "docs/adr"), { recursive: true });
    writeFileSync(path.join(dir, "docs/adr/0003-existing-decision.md"), "# Existing\n");
    await writeIdeaOutputs(normalize(rawOutput()), "idea", dir, { force: true });
    await writeIdeaOutputs(normalize(rawOutput()), "idea", dir, { force: true });
    assert.deepEqual(readdirSync(path.join(dir, "docs/adr")).sort(), ["0003-existing-decision.md", "0004-use-postgres.md"]);
  } finally {
    cleanup();
  }
});

// --- generateFromIdea against a stand-in for the Anthropic API ---------------

const savedEnv = { ...process.env };
before(() => {
  process.env.ANTHROPIC_API_KEY = "test-key";
  delete process.env.ANTHROPIC_AUTH_TOKEN;
});
after(() => {
  process.env = savedEnv;
});

test("generateFromIdea sends one structured, streaming request with refusal fallbacks", async () => {
  const api = await mockAnthropic([{ text: JSON.stringify(rawOutput()) }]);
  process.env.ANTHROPIC_BASE_URL = api.url;
  try {
    const result = await generateFromIdea("an app for dog walkers", { projectContext: "--- package.json ---\n{}" });
    assert.equal(result.productName, "Walk Share");
    assert.equal(api.requests.length, 1);
    const req = api.requests[0];
    assert.equal(req.model, "claude-opus-5-5");
    assert.equal(req.stream, true);
    assert.equal(req.fallbacks, "default");
    assert.equal(req.output_config.effort, "high");
    assert.equal(req.output_config.format.type, "json_schema");
    assert.match(req.messages[0].content, /an app for dog walkers[\s\S]*package\.json/);
  } finally {
    await api.close();
  }
});

test("generateFromIdea sends a failing plan back to Claude and accepts the fix", async () => {
  const api = await mockAnthropic([{ text: JSON.stringify(rawOutput({ cyclic: true })) }, { text: JSON.stringify(rawOutput()) }]);
  process.env.ANTHROPIC_BASE_URL = api.url;
  const progress: string[] = [];
  try {
    const result = await generateFromIdea("idea", { onProgress: (m) => progress.push(m) });
    assert.equal(result.plan.epics.length, 1);
    assert.equal(api.requests.length, 2);
    assert.deepEqual(api.requests[1].messages.map((m: { role: string }) => m.role), ["user", "assistant", "user"]);
    assert.match(api.requests[1].messages[2].content, /Dependency cycle/);
    assert.match(progress[0], /failed validation/);
  } finally {
    await api.close();
  }
});

test("generateFromIdea gives up after three invalid plans", async () => {
  const api = await mockAnthropic([{ text: JSON.stringify(rawOutput({ cyclic: true })) }]);
  process.env.ANTHROPIC_BASE_URL = api.url;
  try {
    await assert.rejects(generateFromIdea("idea"), /still failed validation after 3 tries/);
    assert.equal(api.requests.length, 3);
  } finally {
    await api.close();
  }
});

test("generateFromIdea reports refusals and truncated output clearly", async () => {
  for (const [stopReason, message] of [["refusal", /declined to plan/], ["max_tokens", /too long/]] as const) {
    const api = await mockAnthropic([{ text: "{", stopReason }]);
    process.env.ANTHROPIC_BASE_URL = api.url;
    try {
      await assert.rejects(generateFromIdea("idea"), message);
    } finally {
      await api.close();
    }
  }
});

test("generateFromIdea explains an unreachable API", async () => {
  process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:1";
  await assert.rejects(generateFromIdea("idea"), /Couldn't reach the Anthropic API/);
});
