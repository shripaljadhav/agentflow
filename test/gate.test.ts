import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { chromium } from "playwright";
import { codeState, isAncestor } from "../src/gate/git.js";
import { loadSuite } from "../src/gate/regression.js";
import { listGates, renderGate, runGate } from "../src/gate/gate.js";
import { specHash } from "../src/proof/runner.js";
import type { AgentFlowConfig } from "../src/config.js";
import { tempDir } from "./helpers.js";

const hasChromium = existsSync(chromium.executablePath());
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();

function gitRepo(dir: string) {
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n");
  writeFileSync(path.join(dir, "app.js"), "v1\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "one");
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

function writeSpec(root: string, rel: string, body: string) {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), body);
}

test("the code fingerprint changes with any code change, committed or not, but not with AgentFlow's own output", () => {
  const { dir, cleanup } = tempDir();
  try {
    gitRepo(dir);
    const a = codeState(dir);
    assert.equal(a.dirty, false);
    assert.match(a.commit!, /^[0-9a-f]{40}$/);
    assert.equal(codeState(dir).codeFingerprint, a.codeFingerprint, "stable");

    mkdirSync(path.join(dir, ".agentflow-sessions"));
    writeFileSync(path.join(dir, ".agentflow-sessions", "x.json"), "{}");
    mkdirSync(path.join(dir, "node_modules"));
    writeFileSync(path.join(dir, "node_modules", "dep.js"), "x");
    assert.equal(codeState(dir).codeFingerprint, a.codeFingerprint, "sessions and ignored files don't count");
    assert.equal(codeState(dir).dirty, false);

    writeFileSync(path.join(dir, "new.js"), "untracked\n");
    const b = codeState(dir);
    assert.notEqual(b.codeFingerprint, a.codeFingerprint, "an untracked file counts");
    assert.equal(b.dirty, true);

    git(dir, "add", ".");
    git(dir, "commit", "-qm", "two");
    const c = codeState(dir);
    assert.equal(c.codeFingerprint, b.codeFingerprint, "committing the same content keeps the fingerprint");
    assert.equal(isAncestor(dir, a.commit!, c.commit!), true);
    assert.equal(isAncestor(dir, c.commit!, a.commit!), false);
  } finally {
    cleanup();
  }
});

test("outside a git repository there is no code state", () => {
  const { dir, cleanup } = tempDir();
  try {
    assert.deepEqual(codeState(dir), {});
  } finally {
    cleanup();
  }
});

test("the suite finds every spec, sets aside retired ones, and reports unreadable ones", () => {
  const { dir, cleanup } = tempDir();
  try {
    const step = `steps:\n  - { action: goto, path: / }\n`;
    writeSpec(dir, "docs/evidence/1-a/acceptance.yaml", `name: A\nbaseUrl: http://x\n${step}`);
    writeSpec(dir, "docs/evidence/epic/2-b/checkout.acceptance.yml", `name: B\nbaseUrl: http://x\n${step}`);
    writeSpec(dir, "docs/evidence/3-c/acceptance.yaml", `name: C\nbaseUrl: http://x\nretired: "Replaced by 9-new"\n${step}`);
    writeSpec(dir, "docs/evidence/4-d/acceptance.yaml", `name: D\n`);
    writeSpec(dir, "docs/evidence/5-e/notes.yaml", `not: a spec\n`);
    const suite = loadSuite(dir, "docs/evidence");
    assert.deepEqual(suite.active.map((e) => e.specPath), ["docs/evidence/1-a/acceptance.yaml", "docs/evidence/epic/2-b/checkout.acceptance.yml"]);
    assert.deepEqual(suite.retired, [{ specPath: "docs/evidence/3-c/acceptance.yaml", reason: "Replaced by 9-new" }]);
    assert.equal(suite.broken.length, 1);
    assert.match(suite.broken[0].error, /baseUrl/);
  } finally {
    cleanup();
  }
});

test("a spec's hash ignores its title and address, but not its steps", () => {
  const base = { name: "A", baseUrl: "http://a", steps: [{ action: "goto" as const, path: "/" }] };
  assert.equal(specHash(base), specHash({ ...base, name: "B", baseUrl: "http://b:9" }));
  assert.notEqual(specHash(base), specHash({ ...base, steps: [{ action: "goto", path: "/x" }] }));
});

test("the gate runs the project's checks and fails on any that fail or hang", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const config: AgentFlowConfig = {
      tracker: "github", trackerConfig: {}, evidenceDir: "docs/evidence",
      checks: [
        { name: "Passes", run: "echo all good" },
        { name: "Fails", run: "echo boom >&2; exit 3" },
        { name: "Hangs", run: "sleep 30", timeoutSeconds: 1 },
      ],
    };
    const g = await runGate({ root: dir, config });
    assert.equal(g.passed, false);
    assert.deepEqual(g.checks.map((c) => [c.name, c.passed]), [["Passes", true], ["Fails", false], ["Hangs", false]]);
    assert.equal(g.checks[1].exitCode, 3);
    assert.match(g.checks[1].tail, /boom/);
    assert.equal(g.checks[2].timedOut, true);
    assert.match(readFileSync(g.checks[0].logPath, "utf-8"), /all good/);
    assert.match(renderGate(g), /GATE FAILED[\s\S]*Project checks: 1\/3 passed[\s\S]*Fails \(exit 3\)/);
    assert.equal(listGates(dir)[0].gateId, g.gateId, "recorded on disk");
  } finally {
    cleanup();
  }
});

test("a gate with nothing to check, or a partial run, never passes", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const config: AgentFlowConfig = { tracker: "github", trackerConfig: {}, evidenceDir: "docs/evidence" };
    const empty = await runGate({ root: dir, config });
    assert.equal(empty.passed, false);
    assert.match(empty.problems.join(), /Nothing to check/);
    const partial = await runGate({ root: dir, config: { ...config, checks: [{ name: "ok", run: "true" }] }, skipRegression: true });
    assert.equal(partial.checks[0].passed, true);
    assert.equal(partial.passed, false);
  } finally {
    cleanup();
  }
});

test("the gate reports an app that isn't running instead of failing every spec", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const port = await freePort();
    writeSpec(dir, "docs/evidence/1-a/acceptance.yaml", `name: A\nbaseUrl: http://127.0.0.1:${port}\nsteps:\n  - { action: goto, path: / }\n`);
    const g = await runGate({ root: dir, config: { tracker: "github", trackerConfig: {}, evidenceDir: "docs/evidence" } });
    assert.equal(g.passed, false);
    assert.equal(g.regression.length, 0);
    assert.match(g.problems.join(), /isn't reachable.*devStackCommand/);
  } finally {
    cleanup();
  }
});

test(
  "the gate boots the app, replays every spec, catches a broken old feature, and flags a flaky one",
  { skip: !hasChromium && "Chromium not installed" },
  async () => {
    const { dir, cleanup } = tempDir();
    try {
      const port = await freePort();
      // A tiny app: "/" says Hello; "/flaky" says Ready only from the second visit on.
      writeFileSync(
        path.join(dir, "server.cjs"),
        `let visits = 0;
require("http").createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  if (req.url === "/flaky") return res.end(++visits > 1 ? "<h1>Ready</h1>" : "<h1>Loading</h1>");
  res.end("<h1>Hello</h1><a href='/about'>About</a>");
}).listen(${port}, "127.0.0.1");`,
      );
      const spec = (name: string, steps: string) => `name: ${name}\nbaseUrl: http://127.0.0.1:1\nsteps:\n${steps}`;
      writeSpec(dir, "docs/evidence/1-home/acceptance.yaml", spec("Home says hello", `  - { action: goto, path: / }\n  - { action: assert_text, locator: { tag: h1 }, text: Hello }\n`));
      writeSpec(dir, "docs/evidence/2-about/acceptance.yaml", spec("About page has a heading", `  - { action: goto, path: / }\n  - { action: click, timeoutMs: 1500, locator: { role: link, name: About } }\n  - { action: assert_text, timeoutMs: 1500, locator: { tag: h2 }, text: About us }\n`));
      writeSpec(dir, "docs/evidence/3-flaky/acceptance.yaml", spec("Eventually ready", `  - { action: goto, path: /flaky }\n  - { action: assert_text, locator: { tag: h1 }, text: Ready }\n`));
      writeSpec(dir, "docs/evidence/4-old/acceptance.yaml", spec("Old checkout", `  - { action: goto, path: /checkout }\n`).replace("steps:", 'retired: "Removed on purpose in #9"\nsteps:'));

      const log: string[] = [];
      const g = await runGate({
        root: dir,
        config: {
          tracker: "github", trackerConfig: {}, evidenceDir: "docs/evidence",
          appUrl: `127.0.0.1:${port}`, devStackCommand: "node server.cjs",
          checks: [{ name: "Unit tests", run: "true" }],
        },
        log: (l) => log.push(l),
      });

      const byName = Object.fromEntries(g.regression.map((r) => [r.name, r]));
      assert.equal(byName["Home says hello"].passed, true);
      assert.equal(byName["About page has a heading"].passed, false, "the broken About page is caught");
      assert.equal(byName["About page has a heading"].attempts, 2, "retried once before failing");
      assert.equal(byName["Eventually ready"].passed, true);
      assert.equal(byName["Eventually ready"].flaky, true);
      assert.deepEqual(g.retired, [{ specPath: "docs/evidence/4-old/acceptance.yaml", reason: "Removed on purpose in #9" }]);
      assert.equal(g.passed, false);
      assert.match(log.join("\n"), /Starting the app: node server\.cjs/);
      assert.match(renderGate(g), /Regression suite: 2\/3 specs passed[\s\S]*About page has a heading[\s\S]*Flaky.*3-flaky/);
      // The gate stopped the app it started.
      await new Promise((r) => setTimeout(r, 300));
      await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
    } finally {
      cleanup();
    }
  },
);
