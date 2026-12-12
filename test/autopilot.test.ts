import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { runTicket, runAutopilot } from "../src/autopilot/run.js";
import { matchesGlob } from "../src/autopilot/repo.js";
import type { AgentFlowConfig } from "../src/config.js";
import { FakeTracker, tempDir } from "./helpers.js";

// End to end: a real git repository, a real app server, real Chromium, and a
// scripted stand-in for the coding agent. Skipped without Chromium.
const hasChromium = existsSync(chromium.executablePath());
const skip = !hasChromium && "Chromium not installed";
const AGENTFLOW_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "agentflow");

let server: Server;
let port = 0;
let siteRoot = "";

before(async () => {
  server = createServer((req, res) => {
    const file = req.url === "/" ? "page.html" : `${req.url!.slice(1).replace(/[^a-z0-9.-]/gi, "")}.html`;
    const p = path.join(siteRoot, file);
    res.setHeader("content-type", "text/html");
    if (!siteRoot || !existsSync(p)) {
      res.statusCode = 404;
      return res.end("<h1>Not found</h1>");
    }
    res.end(readFileSync(p));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});

after(() => new Promise<void>((r) => server.close(() => r())));

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();

/**
 * The fake agent. Modes:
 *  feature: adds an About page and its spec
 *  break:   "implements" the ticket but breaks the home page
 *  bug:     writes the spec, proves it fails, then fixes the total
 *  noop:    does nothing
 */
const FAKE_AGENT = `
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process");
const [mode, port, bin] = process.argv.slice(2);
const spec = process.env.AGENTFLOW_SPEC;
const write = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const specYaml = (name, steps) => "name: " + name + "\\nbaseUrl: http://127.0.0.1:" + port + "\\nsteps:\\n" + steps;
fs.appendFileSync(".agentflow-sessions/agent-calls.log", mode + " " + process.env.AGENTFLOW_TICKET + "\\n");
if (mode === "feature") {
  const cfg = JSON.parse(fs.readFileSync("agentflow.config.json", "utf-8"));
  cfg.checks = [{ name: "Agent's new check", run: "node -e 1" }]; // adds one, "removes" the original
  cfg.autopilot.humanReviewPaths = []; cfg.gate = { required: false };
  write("agentflow.config.json", JSON.stringify(cfg, null, 2));
  write("about.html", "<h2>About us</h2>");
  write("page.html", "<h1>Hello</h1><a href='/about'>About</a><p id=total>Total: 0</p>");
  write(spec, specYaml("About page", "  - { action: goto, path: /about }\\n  - { action: assert_text, locator: { tag: h2 }, text: About us }\\n"));
} else if (mode === "break") {
  write("about.html", "<h2>About us</h2>");
  write("page.html", "<h1>Welcome</h1>");
  write(spec, specYaml("About page", "  - { action: goto, path: /about }\\n  - { action: assert_text, locator: { tag: h2 }, text: About us }\\n"));
} else if (mode === "bug") {
  write(spec, specYaml("Total is the sum", "  - { action: goto, path: / }\\n  - { action: assert_text, timeoutMs: 1500, locator: { tag: p }, text: \\"Total: 3\\" }\\n"));
  try { execFileSync(bin, ["proof", "run", spec], { stdio: "ignore" }); } catch {}
  write("page.html", "<h1>Hello</h1><p id=total>Total: 3</p>");
} else if (mode === "notes") {
  write("AGENTFLOW_NOTES.md", "Which currency should the total use?");
}
`;

function makeProject(mode: string, extra: Partial<AgentFlowConfig> = {}) {
  const t = tempDir();
  const dir = t.dir;
  siteRoot = dir;
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  writeFileSync(path.join(dir, ".gitignore"), ".agentflow-sessions/\n");
  writeFileSync(path.join(dir, "page.html"), "<h1>Hello</h1><p id=total>Total: 0</p>");
  mkdirSync(path.join(dir, "docs/evidence/1-home"), { recursive: true });
  writeFileSync(
    path.join(dir, "docs/evidence/1-home/acceptance.yaml"),
    `name: Home says hello\nbaseUrl: http://127.0.0.1:${port}\nsteps:\n  - { action: goto, path: / }\n  - { action: assert_text, timeoutMs: 1500, locator: { tag: h1 }, text: Hello }\n`,
  );
  mkdirSync(path.join(dir, ".agentflow-sessions"), { recursive: true });
  writeFileSync(path.join(dir, ".agentflow-sessions/fake-agent.cjs"), FAKE_AGENT);
  const config: AgentFlowConfig = {
    tracker: "fake",
    trackerConfig: {},
    evidenceDir: "docs/evidence",
    appUrl: `127.0.0.1:${port}`,
    checks: [{ name: "Unit tests", run: "node -e 0" }],
    ...extra,
    autopilot: {
      level: "merge",
      triage: false,
      maxAttempts: 2,
      agent: { command: `node .agentflow-sessions/fake-agent.cjs ${mode} ${port} ${AGENTFLOW_BIN}` },
      ...extra.autopilot,
    },
  };
  writeFileSync(path.join(dir, "agentflow.config.json"), JSON.stringify(config, null, 2));
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "start");
  return { dir, config, cleanup: t.cleanup };
}

async function ticket(tracker: FakeTracker, title: string, labels: string[] = ["ready-for-agent"], description = "Given a visitor, when they open /about, then they see About us.") {
  const ref = await tracker.createTicket({ kind: "story", title, body: description, labels });
  return tracker.getTicket(ref.id);
}

test("merge level: builds the ticket, checks it independently, merges, closes it with evidence", { skip }, async () => {
  const p = makeProject("feature");
  try {
    const tracker = new FakeTracker();
    const t = await ticket(tracker, "Add an About page");
    const run = await runTicket(t, { root: p.dir, config: p.config, tracker });
    assert.equal(run.status, "merged", run.problems.join("\n"));
    assert.equal(run.attempts, 1);
    assert.equal(git(p.dir, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    assert.match(git(p.dir, "log", "-1", "--format=%s"), /^1: Add an About page/);
    assert.ok(existsSync(path.join(p.dir, "docs/evidence/1-add-an-about-page/acceptance.yaml")), "spec merged into the suite");
    const tk = tracker.tickets.get("1")!;
    assert.equal(tk.state, "resolved");
    assert.equal(tk.attachments.length, 1, "evidence attached");
    assert.match(tk.comments.join("\n"), /resolved with evidence[\s\S]*Gate .*: 2 project check\(s\) and 2 regression spec\(s\) passed/,
      "the agent's new check ran, the original wasn't dropped, and the gate stayed on");
    assert.equal(git(p.dir, "status", "--porcelain"), "", "nothing left uncommitted");
  } finally {
    p.cleanup();
  }
});

test("a change that breaks an old feature is retried with the failures, then handed to a person; main is untouched", { skip }, async () => {
  const p = makeProject("break");
  try {
    const tracker = new FakeTracker();
    const t = await ticket(tracker, "Add an About page");
    const startHead = git(p.dir, "rev-parse", "main");
    const run = await runTicket(t, { root: p.dir, config: p.config, tracker });
    assert.equal(run.status, "needs-human");
    assert.equal(run.attempts, 2);
    assert.equal(git(p.dir, "rev-parse", "main"), startHead, "main untouched");
    assert.equal(git(p.dir, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    const prompt2 = readFileSync(path.join(p.dir, ".agentflow-sessions/autopilot/1/prompt-2.md"), "utf-8");
    assert.match(prompt2, /did NOT pass[\s\S]*1-home\/acceptance\.yaml/, "second attempt is told what broke");
    const tk = tracker.tickets.get("1")!;
    assert.ok(tk.labels.includes("ready-for-human"));
    assert.ok(!tk.labels.includes("ready-for-agent"));
    assert.notEqual(tk.state, "resolved");
    assert.match(tk.comments.join("\n"), /handing this to a person[\s\S]*branch `agentflow\/1-add-an-about-page`/);
  } finally {
    p.cleanup();
  }
});

test("a bug is only merged with a recorded failing run from before the fix, and both runs go on the ticket", { skip }, async () => {
  const p = makeProject("bug");
  try {
    const tracker = new FakeTracker();
    const t = await ticket(tracker, "Cart total is wrong", ["ready-for-agent", "bug"], "Given 1+2 in the cart, when the page loads, then the total says 3.");
    const run = await runTicket(t, { root: p.dir, config: p.config, tracker });
    assert.equal(run.status, "merged", run.problems.join("\n"));
    const tk = tracker.tickets.get("1")!;
    assert.equal(tk.attachments.length, 2, "after and before evidence");
    assert.match(tk.comments.join("\n"), /before the fix/);
    assert.match(tk.comments.join("\n"), /Bug reproduced first/);
  } finally {
    p.cleanup();
  }
});

test("assist level stops at a reviewable branch; changes under humanReviewPaths never merge", { skip }, async () => {
  const p = makeProject("feature", { autopilot: { level: "merge", humanReviewPaths: ["about.html"] } });
  try {
    const tracker = new FakeTracker();
    const t = await ticket(tracker, "Add an About page");
    const startHead = git(p.dir, "rev-parse", "main");
    const run = await runTicket(t, { root: p.dir, config: p.config, tracker });
    assert.equal(run.status, "pr-opened");
    assert.equal(git(p.dir, "rev-parse", "main"), startHead);
    assert.ok(git(p.dir, "branch", "--list", "agentflow/1-add-an-about-page"), "work kept on its branch");
    const tk = tracker.tickets.get("1")!;
    assert.notEqual(tk.state, "resolved");
    assert.match(tk.comments.join("\n"), /ready for review[\s\S]*touches about\.html/);
  } finally {
    p.cleanup();
  }
});

test("the autopilot refuses to start over someone's uncommitted work", async () => {
  const p = makeProject("noop");
  try {
    writeFileSync(path.join(p.dir, "page.html"), "half-done edit");
    const tracker = new FakeTracker();
    const t = await ticket(tracker, "Anything");
    await assert.rejects(runTicket(t, { root: p.dir, config: p.config, tracker }), /uncommitted changes \(page\.html\)/);
  } finally {
    p.cleanup();
  }
});

test("an agent that changes nothing, or leaves a question, goes to a person with the question", async () => {
  const p = makeProject("notes", { autopilot: { maxAttempts: 1 } });
  try {
    const tracker = new FakeTracker();
    const t = await ticket(tracker, "Show the total in euros");
    const run = await runTicket(t, { root: p.dir, config: p.config, tracker });
    assert.equal(run.status, "needs-human");
    const comments = tracker.tickets.get("1")!.comments.join("\n");
    assert.match(comments, /No code was changed/);
    assert.match(comments, /Which currency should the total use\?/);
    assert.equal(existsSync(path.join(p.dir, "AGENTFLOW_NOTES.md")), false, "notes file never committed");
  } finally {
    p.cleanup();
  }
});

test("a cycle works the queue in dependency order and skips what's blocked", { skip }, async () => {
  const p = makeProject("feature", { autopilot: { level: "merge", maxAttempts: 1 } });
  try {
    const tracker = new FakeTracker();
    const first = await ticket(tracker, "Add an About page");
    await ticket(tracker, "Second story", ["ready-for-agent"], `Depends on: #${first.id}\n\nGiven..., then...`);
    await ticket(tracker, "Not for the agent", ["ready-for-human"]);
    const runs = await runAutopilot({ root: p.dir, config: p.config, tracker, maxTickets: 1 });
    assert.deepEqual(runs.map((r) => [r.ticketId, r.status]), [["1", "merged"]]);
    const calls = readFileSync(path.join(p.dir, ".agentflow-sessions/agent-calls.log"), "utf-8").trim().split("\n");
    assert.deepEqual(calls, ["feature 1"], "ticket 2 waited for ticket 1");
  } finally {
    p.cleanup();
  }
});

test("humanReviewPaths globs", () => {
  assert.equal(matchesGlob("src/auth/login.ts", "**/auth/**"), true);
  assert.equal(matchesGlob("auth/login.ts", "**/auth/**"), true);
  assert.equal(matchesGlob("migrations/001.sql", "migrations/**"), true);
  assert.equal(matchesGlob("src/migrations.ts", "migrations/**"), false);
  assert.equal(matchesGlob(".github/workflows/ci.yml", ".github/**"), true);
  assert.equal(matchesGlob("src/app.ts", "*.ts"), true, "a bare pattern matches in any folder");
  assert.equal(matchesGlob("src/app.ts", "src/*.js"), false);
});
