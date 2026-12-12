import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { chromium } from "playwright";
import { deployTo, lastDeployed, release } from "../src/deploy/deploy.js";
import { addFoundationStory, FOUNDATION_STORY_ID } from "../src/new/foundation.js";
import { createProject } from "../src/new/create.js";
import { normalize } from "../src/idea/generate.js";
import { assertValidPlan } from "../src/plan/schema.js";
import { loadConfig, type AgentFlowConfig } from "../src/config.js";
import yaml from "js-yaml";
import { tempDir } from "./helpers.js";

const hasChromium = existsSync(chromium.executablePath());
const skip = !hasChromium && "Chromium not installed";
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();

// "Production": serves whatever release/live.html holds. Deploying copies page.html there.
let server: Server;
let url = "";
let live = "";
before(async () => {
  server = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(live && existsSync(live) ? readFileSync(live) : "<h1>Nothing deployed</h1>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

function project(page: string) {
  const t = tempDir();
  const dir = t.dir;
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  mkdirSync(path.join(dir, "release"));
  live = path.join(dir, "release", "live.html");
  writeFileSync(path.join(dir, "page.html"), page);
  writeFileSync(path.join(dir, ".gitignore"), ".agentflow-sessions/\nrelease/\n");
  const spec = (name: string, text: string, smoke: boolean) =>
    `name: ${name}\nbaseUrl: http://127.0.0.1:1\n${smoke ? "smoke: true\n" : ""}steps:\n  - { action: goto, path: / }\n  - { action: assert_text, timeoutMs: 1500, locator: { tag: h1 }, text: ${text} }\n`;
  mkdirSync(path.join(dir, "docs/evidence/1-home"), { recursive: true });
  mkdirSync(path.join(dir, "docs/evidence/2-writes"), { recursive: true });
  writeFileSync(path.join(dir, "docs/evidence/1-home/acceptance.yaml"), spec("Home says hello", "Hello", true));
  writeFileSync(path.join(dir, "docs/evidence/2-writes/acceptance.yaml"), spec("Creates test data", "Hello", false));
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "v1");
  const config: AgentFlowConfig = {
    tracker: "fake", trackerConfig: {}, evidenceDir: "docs/evidence",
    environments: {
      staging: { deploy: "cp page.html release/live.html", url, readyTimeoutSeconds: 5 },
      production: { deploy: "cp page.html release/live.html", url, readyTimeoutSeconds: 5, rollback: "echo '<h1>Hello</h1>' > release/live.html" },
    },
  };
  return { dir, config, cleanup: t.cleanup };
}

test("a release goes to staging with every spec, then production with only smoke specs, and is recorded", { skip }, async () => {
  const p = project("<h1>Hello</h1>");
  try {
    const results = await release(p.dir, p.config);
    assert.deepEqual(results.map((r) => [r.environment, r.outcome]), [["staging", "deployed"], ["production", "deployed"]]);
    assert.equal(results[0].checks.length, 2, "staging replays every spec");
    assert.deepEqual(results[1].checks.map((c) => c.name), ["Home says hello"], "production only replays smoke specs");
    assert.equal(lastDeployed(p.dir, "production"), git(p.dir, "rev-parse", "HEAD"));
  } finally {
    p.cleanup();
  }
});

test("a release that fails on production is rolled back, and the old release is checked again", { skip }, async () => {
  const p = project("<h1>Hello</h1>");
  try {
    await deployTo(p.dir, p.config, "production");
    writeFileSync(path.join(p.dir, "page.html"), "<h1>Broken</h1>");
    git(p.dir, "commit", "-qam", "v2");
    const r = await deployTo(p.dir, p.config, "production");
    assert.equal(r.outcome, "rolled-back");
    assert.equal(r.afterRollback?.every((c) => c.passed), true);
    assert.match(r.problems.join(), /1-home\/acceptance\.yaml failed on production/);
    assert.equal(r.previousCommit, git(p.dir, "rev-parse", "HEAD~1"));
    assert.equal(lastDeployed(p.dir, "production"), git(p.dir, "rev-parse", "HEAD~1"), "the failed release isn't recorded as live");
  } finally {
    p.cleanup();
  }
});

test("without a rollback command a failed release is reported as still live", { skip }, async () => {
  const p = project("<h1>Broken</h1>");
  try {
    const r = await deployTo(p.dir, p.config, "staging");
    assert.equal(r.outcome, "failed");
    assert.match(r.notes.join(), /No "rollback" command is set for staging/);
    const results = await release(p.dir, p.config);
    assert.deepEqual(results.map((x) => x.environment), ["staging"], "stops before production");
  } finally {
    p.cleanup();
  }
});

test("a deploy command that fails changes nothing and isn't rolled back", async () => {
  const p = project("<h1>Hello</h1>");
  try {
    p.config.environments!.production.deploy = "echo cannot reach host >&2; exit 4";
    const r = await deployTo(p.dir, p.config, "production");
    assert.equal(r.outcome, "failed");
    assert.match(r.problems[0], /failed \(exit 4\)[\s\S]*cannot reach host/);
    assert.equal(r.afterRollback, undefined);
    await assert.rejects(deployTo(p.dir, p.config, "qa"), /No environment "qa".*staging, production/);
  } finally {
    p.cleanup();
  }
});

// --- agentflow new -------------------------------------------------------------

function generated() {
  const story = (id: string, title: string, dependsOn: string[] = []) => ({
    id, title, context: "", userStory: "", requirements: [], businessRules: [], acceptanceCriteria: ["Given..., then..."], dependsOn, readyForAgent: true, platforms: [],
  });
  return normalize({
    productName: "Walk Share", slug: "walk-share", productBrief: "## What is this?\n\nRoutes.", architecture: "## System shape\n\nWeb.",
    adrs: [{ title: "Use Postgres", slug: "use-postgres", markdown: "## Decision\n\nPostgres." }],
    assumptions: ["Web only."], openQuestions: [], platforms: ["web-desktop", "web-mobile"],
    plan: { product: "Walk Share", summary: "", epics: [{ id: "E1", title: "Routes", description: "", features: [{ id: "F1", title: "Record", description: "", stories: [story("S1", "Draw"), story("S2", "Save", ["S1"])] }] }] },
  });
}

test("the foundation story comes first, and everything without a dependency waits for it", () => {
  const plan = assertValidPlan(addFoundationStory(generated().plan, "Walk Share", "http://127.0.0.1:3000"));
  assert.equal(plan.epics[0].id, "E0");
  const stories = plan.epics.flatMap((e) => e.features.flatMap((f) => f.stories));
  assert.equal(stories[0].id, FOUNDATION_STORY_ID);
  assert.match(stories[0].acceptanceCriteria.join(), /devStackCommand[\s\S]*Walk Share[\s\S]*checks/);
  assert.deepEqual(stories.find((s) => s.id === "S1")!.dependsOn, [FOUNDATION_STORY_ID]);
  assert.deepEqual(stories.find((s) => s.id === "S2")!.dependsOn, ["S1"], "existing dependencies kept");
});

test("agentflow new: an empty folder becomes a committed, ready-to-seed project with the autopilot set up", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const root = path.join(dir, "walk-share");
    const made = await createProject({
      idea: "an app for dog walkers", dir: root, tracker: "github", trackerConfig: { repo: "me/walk-share" },
      agents: ["cursor"], level: "merge", generated: generated(),
    });
    for (const f of ["AGENTS.md", ".cursor/rules/agentflow.mdc", ".github/workflows/agentflow-autopilot.yml", ".github/workflows/agentflow-gate.yml",
      ".github/ISSUE_TEMPLATE/bug.yml", "docs/runbooks/autopilot.md", "docs/plan/walk-share.yaml", "docs/adr/0001-use-postgres.md", ".gitignore"]) {
      assert.ok(existsSync(path.join(root, f)), f);
    }
    const config = loadConfig(root);
    assert.equal(config.autopilot?.level, "merge");
    assert.deepEqual(config.platforms, ["web-desktop", "web-mobile"]);
    const plan = assertValidPlan(yaml.load(readFileSync(made.planPath, "utf-8")));
    assert.equal(plan.epics[0].features[0].stories[0].id, FOUNDATION_STORY_ID);
    assert.equal(git(root, "status", "--porcelain"), "", "everything committed");
    assert.match(git(root, "log", "--format=%s"), /^Start Walk Share with AgentFlow$/);
    assert.match(readFileSync(path.join(root, "docs/product-brief.md"), "utf-8"), /Walk Share — Product Brief/);

    await assert.rejects(createProject({ idea: "x", dir: root, tracker: "github", trackerConfig: {}, generated: generated() }), /isn't empty/);
  } finally {
    cleanup();
  }
});

test("config rejects an autopilot it can't run", () => {
  const { dir, cleanup } = tempDir();
  try {
    const write = (c: object) => writeFileSync(path.join(dir, "agentflow.config.json"), JSON.stringify({ tracker: "github", trackerConfig: {}, ...c }));
    write({ autopilot: { level: "yolo" } });
    assert.throws(() => loadConfig(dir), /must be assist, merge or full/);
    write({ autopilot: { level: "full" } });
    assert.throws(() => loadConfig(dir), /"full" deploys, so it needs "environments"/);
    write({ environments: { prod: { url: "x" } } });
    assert.throws(() => loadConfig(dir), /environments\.prod" needs "deploy"/);
    assert.ok(readdirSync(dir).length);
  } finally {
    cleanup();
  }
});
