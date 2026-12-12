import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentFlowConfig, Environment } from "../config.js";
import { sessionsDir } from "../config.js";
import { codeState } from "../gate/git.js";
import { replaySuite, type RegressionResult } from "../gate/gate.js";
import { isReachable } from "../gate/devstack.js";
import { loadSuite } from "../gate/regression.js";
import { runShell } from "../util/shell.js";

export type DeployOutcome = "deployed" | "failed" | "rolled-back" | "rollback-failed";

export interface DeployResult {
  environment: string;
  url: string;
  commit?: string;
  previousCommit?: string;
  outcome: DeployOutcome;
  startedAt: string;
  finishedAt: string;
  /** Specs replayed against the deployed app. */
  checks: RegressionResult[];
  /** Specs replayed after a rollback, to confirm the old release is healthy again. */
  afterRollback?: RegressionResult[];
  problems: string[];
  notes: string[];
  logDir: string;
}

const TAG_PREFIX = "agentflow-deployed-";

function git(root: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

/** The commit last deployed to an environment successfully, from a git tag that follows each release. */
export function lastDeployed(root: string, env: string): string | undefined {
  return git(root, ["rev-parse", "-q", "--verify", `refs/tags/${TAG_PREFIX}${env}^{commit}`]);
}

function recordDeployed(root: string, env: string, commit: string): void {
  git(root, ["tag", "-f", `${TAG_PREFIX}${env}`, commit]);
  if (git(root, ["remote"])?.split("\n").includes("origin")) git(root, ["push", "-f", "origin", `refs/tags/${TAG_PREFIX}${env}`]);
}

/**
 * Deploys the current commit to one environment and proves it there:
 * waits for the url, then replays the regression suite against it (on
 * production, only specs marked `smoke: true`, which are safe on real data).
 * If that fails and a rollback command is set, rolls back and checks the old
 * release is healthy again.
 */
export async function deployTo(
  root: string,
  config: AgentFlowConfig,
  name: string,
  opts: { headless?: boolean; log?: (l: string) => void } = {},
): Promise<DeployResult> {
  const log = opts.log ?? (() => undefined);
  const env: Environment | undefined = config.environments?.[name];
  if (!env) throw new Error(`No environment "${name}" in agentflow.config.json "environments" (have: ${Object.keys(config.environments ?? {}).join(", ") || "none"}).`);

  const { commit } = codeState(root);
  const previousCommit = lastDeployed(root, name);
  const startedAt = new Date().toISOString();
  const logDir = path.join(sessionsDir(root), "deploys", `${startedAt.replace(/[:.]/g, "-")}-${name}`);
  await mkdir(logDir, { recursive: true });
  const result: DeployResult = { environment: name, url: env.url, commit, previousCommit, outcome: "failed", startedAt, finishedAt: "", checks: [], problems: [], notes: [], logDir };
  const vars = { AGENTFLOW_ENVIRONMENT: name, AGENTFLOW_COMMIT: commit ?? "", AGENTFLOW_PREVIOUS_COMMIT: previousCommit ?? "" };

  const finish = async () => {
    result.finishedAt = new Date().toISOString();
    await writeFile(path.join(logDir, "deploy.json"), JSON.stringify(result, null, 2));
    return result;
  };

  // 1. Deploy.
  log(`▶ Deploying ${commit?.slice(0, 8) ?? "the current code"} to ${name}: ${env.deploy}`);
  const run = await runShell(env.deploy, { cwd: root, logPath: path.join(logDir, "deploy.log"), timeoutSeconds: 1800, env: vars });
  if (run.exitCode !== 0 || run.timedOut) {
    result.problems.push(`The deploy command ${run.timedOut ? "timed out" : `failed (exit ${run.exitCode})`}. Log: ${path.join(logDir, "deploy.log")}\n${run.tail}`);
    return finish(); // nothing changed hands, so nothing to roll back
  }

  // 2. Prove it there.
  const verify = async (label: string): Promise<{ ok: boolean; checks: RegressionResult[]; problems: string[] }> => {
    if (!(await waitFor(env.url, env.readyTimeoutSeconds ?? 300))) {
      return { ok: false, checks: [], problems: [`${env.url} didn't answer within ${env.readyTimeoutSeconds ?? 300}s ${label}.`] };
    }
    const mode = env.specs ?? (/^prod/i.test(name) ? "smoke" : "all");
    const suite = loadSuite(root, config.evidenceDir ?? "docs/evidence");
    const specs = mode === "smoke" ? suite.active.filter((e) => e.spec.smoke) : suite.active;
    if (!specs.length) {
      result.notes.push(mode === "smoke"
        ? `No specs are marked "smoke: true", so ${name} was only checked for answering at ${env.url}. Mark read-only specs as smoke to check more.`
        : `There are no specs in the regression suite, so ${name} was only checked for answering at ${env.url}.`);
      return { ok: true, checks: [], problems: [] };
    }
    log(`▶ Replaying ${specs.length} ${mode === "smoke" ? "smoke " : ""}spec(s) against ${env.url} ${label}`);
    const replay = await replaySuite(root, config, specs, { baseUrl: env.url, boot: false, headless: opts.headless, provenance: { commit }, logDir, log });
    return { ok: !replay.problems.length && replay.regression.every((r) => r.passed), checks: replay.regression, problems: replay.problems };
  };

  const after = await verify("after deploying");
  result.checks = after.checks;
  result.problems.push(...after.problems, ...after.checks.filter((c) => !c.passed).map((c) => `${c.specPath} failed on ${name}: ${c.failures[0] ?? ""}`));
  if (after.ok) {
    result.outcome = "deployed";
    if (commit) recordDeployed(root, name, commit);
    log(`DEPLOYED to ${name}`);
    return finish();
  }

  // 3. Roll back.
  if (!env.rollback) {
    result.notes.push(`No "rollback" command is set for ${name}, so the failing release is still live.`);
    return finish();
  }
  log(`▶ ${name} failed its checks; rolling back: ${env.rollback}`);
  const rb = await runShell(env.rollback, { cwd: root, logPath: path.join(logDir, "rollback.log"), timeoutSeconds: 1800, env: vars });
  if (rb.exitCode !== 0 || rb.timedOut) {
    result.outcome = "rollback-failed";
    result.problems.push(`The rollback command failed (exit ${rb.exitCode}). Log: ${path.join(logDir, "rollback.log")}`);
    return finish();
  }
  const again = await verify("after rolling back");
  result.afterRollback = again.checks;
  result.outcome = again.ok ? "rolled-back" : "rollback-failed";
  if (!again.ok) result.problems.push(`After rolling back, ${name} still fails its checks.`, ...again.problems);
  log(result.outcome === "rolled-back" ? `ROLLED BACK ${name} to the previous release` : `ROLLBACK FAILED on ${name}`);
  return finish();
}

/** Deploys to every environment in order (e.g. staging, then production), stopping at the first that fails. */
export async function release(root: string, config: AgentFlowConfig, opts: { headless?: boolean; log?: (l: string) => void } = {}): Promise<DeployResult[]> {
  const results: DeployResult[] = [];
  for (const name of Object.keys(config.environments ?? {})) {
    const r = await deployTo(root, config, name, opts);
    results.push(r);
    if (r.outcome !== "deployed") break;
  }
  return results;
}

export function renderDeploy(r: DeployResult): string {
  const lines = [`${r.outcome.toUpperCase()}: ${r.environment} (${r.url})${r.commit ? `, commit ${r.commit.slice(0, 8)}` : ""}`];
  if (r.checks.length) lines.push(`  Checks there: ${r.checks.filter((c) => c.passed).length}/${r.checks.length} specs passed`);
  if (r.afterRollback) lines.push(`  After rollback: ${r.afterRollback.filter((c) => c.passed).length}/${r.afterRollback.length} specs passed`);
  for (const p of r.problems) lines.push(`  ✗ ${p}`);
  for (const n of r.notes) lines.push(`  Note: ${n}`);
  return lines.join("\n");
}

async function waitFor(url: string, seconds: number): Promise<boolean> {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await isReachable(url, 3000)) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}
