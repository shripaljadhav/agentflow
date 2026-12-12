import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { scaffoldProject, detectChecks } from "../src/init/scaffold.js";
import { loadConfig } from "../src/config.js";
import { tempDir } from "./helpers.js";

test("init writes the docs and a config with the chosen platforms", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const { created, skipped } = await scaffoldProject({
      projectName: "Walk Share", projectRoot: dir, tracker: "github",
      trackerConfig: { repo: "me/walk-share" }, platforms: ["web-desktop", "web-mobile"],
    });
    assert.equal(skipped.length, 0);
    const rel = created.map((f) => path.relative(dir, f));
    for (const f of ["AGENTS.md", "CONTEXT.md", "docs/product-brief.md", "docs/architecture.md", "docs/agents/proof.md", "agentflow.config.json"]) {
      assert.ok(rel.includes(f), `creates ${f}`);
    }
    const config = loadConfig(dir);
    assert.deepEqual(config.platforms, ["web-desktop", "web-mobile"]);
    assert.equal(config.evidenceDir, "docs/evidence");
    assert.doesNotMatch(readFileSync(path.join(dir, "AGENTS.md"), "utf-8"), /\{\{\w+\}\}/, "every placeholder filled");
  } finally {
    cleanup();
  }
});

test("init never touches files that already exist", async () => {
  const { dir, cleanup } = tempDir();
  try {
    writeFileSync(path.join(dir, "AGENTS.md"), "mine\n");
    const { skipped } = await scaffoldProject({ projectName: "p", projectRoot: dir, tracker: "github", trackerConfig: {} });
    assert.deepEqual(skipped.map((f) => path.basename(f)), ["AGENTS.md"]);
    assert.equal(readFileSync(path.join(dir, "AGENTS.md"), "utf-8"), "mine\n");
  } finally {
    cleanup();
  }
});

test("the brief and architecture templates keep the marker agentflow idea relies on", async () => {
  // writeIdeaOutputs only replaces a brief/architecture that still contains this
  // line; if a template edit drops it, `agentflow idea` would refuse to run on
  // every freshly initialised project.
  const { dir, cleanup } = tempDir();
  try {
    await scaffoldProject({ projectName: "p", projectRoot: dir, tracker: "github", trackerConfig: {} });
    for (const f of ["docs/product-brief.md", "docs/architecture.md"]) {
      assert.match(readFileSync(path.join(dir, f), "utf-8"), /Scaffolded empty by `agentflow init`/, f);
    }
  } finally {
    cleanup();
  }
});

test("a config with an unknown platform is rejected", () => {
  const { dir, cleanup } = tempDir();
  try {
    writeFileSync(path.join(dir, "agentflow.config.json"), JSON.stringify({ tracker: "github", trackerConfig: {}, platforms: ["ios"] }));
    assert.throws(() => loadConfig(dir), /unknown platform "ios"/);
  } finally {
    cleanup();
  }
});

test("init finds the checks a project already has, for the gate", async () => {
  const { dir, cleanup } = tempDir();
  try {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest run", lint: "eslint .", dev: "vite" } }));
    writeFileSync(path.join(dir, "pnpm-lock.yaml"), "");
    writeFileSync(path.join(dir, "go.mod"), "module x\n");
    assert.deepEqual(detectChecks(dir), [
      { name: "Lint", run: "pnpm lint" },
      { name: "Tests", run: "pnpm test" },
      { name: "Go tests", run: "go test ./..." },
    ]);
    await scaffoldProject({ projectName: "p", projectRoot: dir, tracker: "jira", trackerConfig: {}, withGateCi: true });
    assert.equal(loadConfig(dir).checks?.length, 3);
    const wf = readFileSync(path.join(dir, ".github/workflows/agentflow-gate.yml"), "utf-8");
    assert.match(wf, /agentflow gate --headless true/);
    assert.match(wf, /branches: \[main\]/);
  } finally {
    cleanup();
  }
});

test("init ignores npm's placeholder test script and writes no checks when there are none", async () => {
  const { dir, cleanup } = tempDir();
  try {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
    assert.deepEqual(detectChecks(dir), []);
    await scaffoldProject({ projectName: "p", projectRoot: dir, tracker: "github", trackerConfig: {} });
    assert.equal(loadConfig(dir).checks, undefined);
    assert.equal(existsSync(path.join(dir, ".github/workflows/agentflow-gate.yml")), false);
  } finally {
    cleanup();
  }
});

test("AGENTS.md tells every agent to run the gate and to show bugs failing first", async () => {
  const { dir, cleanup } = tempDir();
  try {
    await scaffoldProject({ projectName: "p", projectRoot: dir, tracker: "github", trackerConfig: {} });
    const agents = readFileSync(path.join(dir, "AGENTS.md"), "utf-8");
    assert.match(agents, /### 4\. Prove nothing else broke[\s\S]*agentflow gate/);
    assert.match(agents, /--before <failing-session-id> --session <passing-session-id>/);
  } finally {
    cleanup();
  }
});
