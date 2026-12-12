import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { scaffoldProject } from "../src/init/scaffold.js";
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
