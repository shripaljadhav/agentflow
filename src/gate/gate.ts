import { spawn } from "node:child_process";
import { createWriteStream, existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentFlowConfig, ProjectCheck } from "../config.js";
import { sessionsDir } from "../config.js";
import { runAcceptance } from "../proof/runner.js";
import { verifySession } from "../proof/verify.js";
import { codeState, type CodeState } from "./git.js";
import { bootDevStack, isReachable, type RunningStack } from "./devstack.js";
import { loadSuite, type SuiteEntry } from "./regression.js";

export interface CheckResult {
  name: string;
  run: string;
  passed: boolean;
  exitCode: number | null;
  timedOut?: boolean;
  durationMs: number;
  logPath: string;
  /** Last lines of output, for a quick look without opening the log. */
  tail: string;
}

export interface RegressionResult {
  specPath: string;
  specHash: string;
  name: string;
  passed: boolean;
  /** The session of the final attempt. */
  sessionId: string;
  attempts: number;
  /** Failed at first and passed on a retry: passes the gate, but is reported. */
  flaky?: boolean;
  /** One line per failing target, from the final attempt. */
  failures: string[];
}

export interface GateResult extends CodeState {
  gateId: string;
  startedAt: string;
  finishedAt: string;
  passed: boolean;
  checks: CheckResult[];
  regression: RegressionResult[];
  retired: { specPath: string; reason: string }[];
  /** Problems that fail the gate without being a check or a spec, e.g. an unreadable spec file. */
  problems: string[];
  gateDir: string;
}

export interface GateOptions {
  root: string;
  config: AgentFlowConfig;
  headless?: boolean;
  /** Overrides every spec's baseUrl. Default: the config's appUrl, if set. */
  baseUrl?: string;
  /** Boot devStackCommand when the app isn't reachable. Default true. */
  boot?: boolean;
  skipChecks?: boolean;
  skipRegression?: boolean;
  log?: (line: string) => void;
}

export function gatesDir(root: string): string {
  return path.join(sessionsDir(root), "gates");
}

/**
 * The "did anything else break?" check. Runs the project's own checks (tests,
 * type checks, linters), then replays every acceptance spec in the regression
 * suite on every target. Passes only if all of it passes on the current code.
 * The result is recorded with a fingerprint of that code, so `ticket resolve`
 * can insist on a passing gate for exactly the code being shipped.
 */
export async function runGate(opts: GateOptions): Promise<GateResult> {
  const { root, config } = opts;
  const log = opts.log ?? (() => undefined);
  const state = codeState(root);
  const gateId = new Date().toISOString().replace(/[:.]/g, "-") + "-" + Math.random().toString(36).slice(2, 6);
  const gateDir = path.join(gatesDir(root), gateId);
  await mkdir(gateDir, { recursive: true });
  const startedAt = new Date().toISOString();
  const problems: string[] = [];
  const checks: CheckResult[] = [];
  const regression: RegressionResult[] = [];

  if (state.dirty) log("Note: there are uncommitted changes; the gate checks the code as it is on disk now.");

  // 1. The project's own checks.
  if (!opts.skipChecks) {
    if (!config.checks?.length) {
      log('No project checks configured. Add your test command to "checks" in agentflow.config.json, e.g. [{ "name": "Unit tests", "run": "npm test" }].');
    }
    for (const check of config.checks ?? []) {
      log(`▶ ${check.name}: ${check.run}`);
      const result = await runCheck(check, root, gateDir);
      checks.push(result);
      log(`${result.passed ? "PASS" : "FAIL"} ${check.name}` + (result.passed ? "" : result.timedOut ? " (timed out)" : ` (exit ${result.exitCode})`));
    }
  }

  // 2. Replay the regression suite.
  const suite = loadSuite(root, config.evidenceDir ?? "docs/evidence");
  for (const b of suite.broken) problems.push(`Can't read regression spec ${b.specPath}: ${b.error}`);
  if (!opts.skipRegression && suite.active.length) {
    const replay = await replaySuite(root, config, suite.active, {
      baseUrl: opts.baseUrl ?? (config.appUrl ? withScheme(config.appUrl) : undefined),
      boot: opts.boot !== false,
      headless: opts.headless,
      provenance: state,
      logDir: gateDir,
      log,
    });
    regression.push(...replay.regression);
    problems.push(...replay.problems);
  }

  if (!opts.skipChecks && !opts.skipRegression && !config.checks?.length && !suite.active.length) {
    problems.push(`Nothing to check: no "checks" in agentflow.config.json and no acceptance specs under ${config.evidenceDir ?? "docs/evidence"}.`);
  }

  const result: GateResult = {
    gateId,
    ...state,
    startedAt,
    finishedAt: new Date().toISOString(),
    passed: !problems.length && checks.every((c) => c.passed) && regression.every((r) => r.passed) && !opts.skipChecks && !opts.skipRegression,
    checks,
    regression,
    retired: suite.retired,
    problems,
    gateDir,
  };
  await writeFile(path.join(gateDir, "gate.json"), JSON.stringify(result, null, 2));
  return result;
}

export interface ReplayOptions {
  /** Where the app runs; overrides every spec's baseUrl. */
  baseUrl?: string;
  /** Start devStackCommand when the app isn't reachable. */
  boot?: boolean;
  headless?: boolean;
  provenance?: CodeState;
  /** Where to keep the dev stack's log. */
  logDir: string;
  log?: (line: string) => void;
}

/**
 * Replays acceptance specs against a running app (starting it first if asked
 * and possible), retrying a failure once and flagging a pass-on-retry as flaky.
 */
export async function replaySuite(
  root: string,
  config: AgentFlowConfig,
  specs: SuiteEntry[],
  opts: ReplayOptions,
): Promise<{ regression: RegressionResult[]; problems: string[] }> {
  const log = opts.log ?? (() => undefined);
  const regression: RegressionResult[] = [];
  const problems: string[] = [];
  if (!specs.length) return { regression, problems };
  const probe = opts.baseUrl ?? specs[0].spec.baseUrl;
  let stack: RunningStack | undefined;
  try {
    if (!(await isReachable(probe))) {
      if (opts.boot && config.devStackCommand) {
        log(`▶ Starting the app: ${config.devStackCommand} (waiting for ${probe})`);
        stack = await bootDevStack(config.devStackCommand, probe, root, path.join(opts.logDir, "dev-stack.log"), config.gate?.bootTimeoutSeconds ?? 120);
      } else {
        problems.push(
          opts.boot
            ? `The app isn't reachable at ${probe}. Start it (or set "devStackCommand" in agentflow.config.json so the gate can), then run the gate again.`
            : `Nothing is answering at ${probe}.`,
        );
        return { regression, problems };
      }
    }
    const retries = config.gate?.retries ?? 1;
    for (const entry of specs) {
      log(`▶ ${entry.specPath}`);
      let attempts = 0;
      let firstFailed = false;
      let session;
      let verdict;
      for (;;) {
        attempts++;
        session = await runAcceptance(entry.spec, {
          outDir: sessionsDir(root),
          headless: opts.headless ?? true,
          platforms: config.platforms,
          baseUrl: opts.baseUrl,
          provenance: { specPath: entry.specPath, ...opts.provenance },
        });
        verdict = await verifySession(session);
        if (session.passed && verdict.verified) break;
        if (attempts === 1) firstFailed = true;
        if (attempts > retries) break;
      }
      const passed = session.passed && verdict.verified;
      regression.push({
        specPath: entry.specPath,
        specHash: entry.specHash,
        name: entry.spec.name,
        passed,
        sessionId: session.sessionId,
        attempts,
        ...(passed && firstFailed ? { flaky: true } : {}),
        failures: passed ? [] : verdict.reasons,
      });
      log(`${passed ? (firstFailed ? "PASS (flaky: failed first, passed on retry)" : "PASS") : "FAIL"} ${entry.spec.name}` +
        (passed ? "" : `\n    ${verdict.reasons.slice(0, 3).join("\n    ")}`));
    }
  } catch (err) {
    problems.push((err as Error).message);
  } finally {
    await stack?.stop();
  }
  return { regression, problems };
}

export function withScheme(url: string): string {
  if (/^https?:\/\//.test(url)) return url;
  if (/^\d+$/.test(url)) return `http://127.0.0.1:${url}`;
  return `http://${url}`;
}

function runCheck(check: ProjectCheck, root: string, gateDir: string): Promise<CheckResult> {
  const logPath = path.join(gateDir, `check-${check.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "check"}.log`);
  const out = createWriteStream(logPath);
  const started = Date.now();
  let tail = "";
  return new Promise((resolve) => {
    const child = spawn(check.run, { cwd: root, shell: true, detached: true, env: { ...process.env, CI: process.env.CI ?? "true" } });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        /* gone */
      }
    }, (check.timeoutSeconds ?? 1200) * 1000);
    const onData = (d: Buffer) => {
      out.write(d);
      tail = (tail + d.toString()).slice(-4000);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("close", (code) => {
      clearTimeout(timer);
      out.end();
      resolve({
        name: check.name,
        run: check.run,
        passed: code === 0 && !timedOut,
        exitCode: code,
        ...(timedOut ? { timedOut } : {}),
        durationMs: Date.now() - started,
        logPath,
        tail: tail.split("\n").slice(-15).join("\n").trim(),
      });
    });
  });
}

/** Every recorded gate run, newest first. */
export function listGates(root: string): GateResult[] {
  const dir = gatesDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .reverse()
    .flatMap((id) => {
      try {
        return [JSON.parse(readFileSync(path.join(dir, id, "gate.json"), "utf-8")) as GateResult];
      } catch {
        return [];
      }
    });
}

export function renderGate(g: GateResult): string {
  const lines: string[] = [];
  lines.push(`${g.passed ? "GATE PASSED" : "GATE FAILED"}  (${g.gateId}${g.commit ? `, commit ${g.commit.slice(0, 8)}${g.dirty ? " + uncommitted changes" : ""}` : ""})`);
  if (g.checks.length) {
    lines.push(`Project checks: ${g.checks.filter((c) => c.passed).length}/${g.checks.length} passed`);
    for (const c of g.checks.filter((c) => !c.passed)) {
      lines.push(`  ✗ ${c.name} (${c.timedOut ? "timed out" : `exit ${c.exitCode}`}), log: ${c.logPath}`);
      if (c.tail) lines.push(c.tail.split("\n").map((l) => `      ${l}`).join("\n"));
    }
  }
  if (g.regression.length) {
    lines.push(`Regression suite: ${g.regression.filter((r) => r.passed).length}/${g.regression.length} specs passed`);
    for (const r of g.regression.filter((r) => !r.passed)) {
      lines.push(`  ✗ ${r.name} (${r.specPath}), session ${r.sessionId}`);
      for (const f of r.failures.slice(0, 4)) lines.push(`      ${f}`);
    }
    const flaky = g.regression.filter((r) => r.flaky);
    if (flaky.length) lines.push(`  ⚠ Flaky (failed, then passed on retry): ${flaky.map((r) => r.specPath).join(", ")}`);
  }
  if (g.retired.length) lines.push(`Retired specs not run: ${g.retired.length} (${g.retired.map((r) => r.specPath).join(", ")})`);
  for (const p of g.problems) lines.push(`  ✗ ${p}`);
  return lines.join("\n");
}
