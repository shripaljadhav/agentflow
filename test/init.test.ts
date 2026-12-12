import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { scaffoldProject, parseAgentTools } from "../src/init/scaffold.js";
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

test("--agents writes one pointer file per tool, each leading to AGENTS.md", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const { created, notes } = await scaffoldProject({
      projectName: "Walk Share", projectRoot: dir, tracker: "github", trackerConfig: {}, agents: parseAgentTools("all"),
    });
    const rel = created.map((f) => path.relative(dir, f));
    for (const f of [".cursor/rules/agentflow.mdc", "CLAUDE.md", ".github/copilot-instructions.md", "GEMINI.md"]) {
      assert.ok(rel.includes(f), `creates ${f}`);
      const text = readFileSync(path.join(dir, f), "utf-8");
      assert.match(text, /AGENTS\.md/, `${f} points at AGENTS.md`);
      assert.doesNotMatch(text, /\{\{\w+\}\}/, `${f} has every placeholder filled`);
    }
    assert.deepEqual(notes, []);

    const cursor = readFileSync(path.join(dir, ".cursor/rules/agentflow.mdc"), "utf-8");
    assert.match(cursor, /^---\n[\s\S]*alwaysApply: true[\s\S]*\n---\n/, "Cursor rule is always applied");
    assert.match(readFileSync(path.join(dir, "CLAUDE.md"), "utf-8"), /^@AGENTS\.md$/m, "Claude Code imports it");
    assert.match(readFileSync(path.join(dir, "GEMINI.md"), "utf-8"), /^@AGENTS\.md$/m, "Gemini CLI imports it");
  } finally {
    cleanup();
  }
});

test("without --agents no tool-specific files are written", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const { created } = await scaffoldProject({ projectName: "p", projectRoot: dir, tracker: "github", trackerConfig: {} });
    const rel = created.map((f) => path.relative(dir, f));
    assert.ok(!rel.some((f) => f === "CLAUDE.md" || f === "GEMINI.md" || f.startsWith(".cursor") || f.startsWith(".github")));
  } finally {
    cleanup();
  }
});

test("an existing CLAUDE.md is left alone, with a note when it doesn't mention AGENTS.md", async () => {
  const { dir, cleanup } = tempDir();
  try {
    writeFileSync(path.join(dir, "CLAUDE.md"), "# My notes\n");
    writeFileSync(path.join(dir, "GEMINI.md"), "See AGENTS.md\n");
    const { notes } = await scaffoldProject({
      projectName: "p", projectRoot: dir, tracker: "github", trackerConfig: {}, agents: ["claude", "gemini"],
    });
    assert.equal(readFileSync(path.join(dir, "CLAUDE.md"), "utf-8"), "# My notes\n");
    assert.equal(notes.length, 1, "GEMINI.md already points at AGENTS.md, so only CLAUDE.md gets a note");
    assert.match(notes[0], /CLAUDE\.md already exists.*`@AGENTS\.md`/);
  } finally {
    cleanup();
  }
});

test("--agents rejects unknown tools and removes duplicates", () => {
  assert.deepEqual(parseAgentTools("cursor, Cursor,claude"), ["cursor", "claude"]);
  assert.throws(() => parseAgentTools("cursor,vim"), /unknown tool "vim"/);
});

test("AGENTS.md carries the idea-to-plan workflow, so every tool gets it", async () => {
  const { dir, cleanup } = tempDir();
  try {
    await scaffoldProject({ projectName: "p", projectRoot: dir, tracker: "github", trackerConfig: {} });
    const agents = readFileSync(path.join(dir, "AGENTS.md"), "utf-8");
    assert.match(agents, /## Starting from a plain-language idea/);
    assert.match(agents, /agentflow idea "<the idea, in their words>" --no-seed/);
    assert.match(agents, /agentflow plan seed docs\/plan\/<name>\.yaml/);
  } finally {
    cleanup();
  }
});
