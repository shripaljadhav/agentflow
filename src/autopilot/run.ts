import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { AgentFlowConfig, AutopilotLevel } from "../config.js";
import { loadConfig, sessionsDir } from "../config.js";
import { renderDeploy, release, type DeployResult } from "../deploy/deploy.js";
import { renderGate, runGate, type GateResult } from "../gate/gate.js";
import { codeState, isAncestor } from "../gate/git.js";
import { assessResolve, checkFailsBefore, isBug, type ResolveDecision } from "../gate/resolve.js";
import type { SessionResult } from "../proof/runner.js";
import { attachEvidence } from "../tickets/attach.js";
import type { Ticket, TrackerAdapter } from "../trackers/types.js";
import { triageAll } from "../triage/triage.js";
import { buildPrompt, runAgent } from "./agent.js";
import { buildQueue } from "./queue.js";
import { matchesGlob, Repo } from "./repo.js";

export type TicketStatus = "released" | "merged" | "pr-opened" | "needs-human" | "deploy-failed";

export interface TicketRun {
  ticketId: string;
  status: TicketStatus;
  branch: string;
  attempts: number;
  prUrl?: string;
  problems: string[];
  deploys?: DeployResult[];
}

export interface RunTicketOptions {
  root: string;
  config: AgentFlowConfig;
  tracker: TrackerAdapter;
  /** Overrides autopilot.level from the config. */
  level?: AutopilotLevel;
  headless?: boolean;
  log?: (line: string) => void;
}

const NOTES_FILE = "AGENTFLOW_NOTES.md";

export function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function slug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40).replace(/-$/, "") || "ticket";
}

/** Proof sessions of one spec recorded since `since`, oldest first. */
function sessionsFor(root: string, specPath: string, since: number): SessionResult[] {
  const dir = sessionsDir(root);
  if (!existsSync(dir)) return [];
  const out: SessionResult[] = [];
  for (const id of readdirSync(dir)) {
    const file = path.join(dir, id, "verdict.json");
    if (!existsSync(file)) continue;
    try {
      const s = JSON.parse(readFileSync(file, "utf-8")) as SessionResult;
      if (s.specPath && path.normalize(s.specPath) === path.normalize(specPath) && Date.parse(s.startedAt) >= since) out.push(s);
    } catch {
      /* skip unreadable */
    }
  }
  return out.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}

/**
 * Takes one ready ticket all the way: branch, coding agent, independent
 * checks (its own proof replay and the full gate, never the agent's word),
 * retries with the failures as feedback, evidence on the ticket, then a pull
 * request, a merge, a release and closing the ticket, as far as the level
 * allows. Anything it can't finish goes to a person with the reasons.
 */
export async function runTicket(ticket: Ticket, opts: RunTicketOptions): Promise<TicketRun> {
  const { root, tracker } = opts;
  let config = opts.config;
  const log = opts.log ?? (() => undefined);
  const repo = new Repo(root);
  const base = config.autopilot?.baseBranch ?? repo.currentBranch();
  const evidenceDir = config.evidenceDir ?? "docs/evidence";
  const specPath = path.join(evidenceDir, `${safeId(ticket.id)}-${slug(ticket.title)}`, "acceptance.yaml");
  const branch = `agentflow/${safeId(ticket.id)}-${slug(ticket.title)}`;
  const bug = isBug(ticket, config);
  const workDir = path.join(sessionsDir(root), "autopilot", safeId(ticket.id));
  await mkdir(workDir, { recursive: true });
  const maxAttempts = config.autopilot?.maxAttempts ?? 2;
  const run: TicketRun = { ticketId: ticket.id, status: "needs-human", branch, attempts: 0, problems: [] };

  const pending = repo.pendingChanges();
  if (pending.length) {
    throw new Error(`The working tree has uncommitted changes (${pending.slice(0, 5).join(", ")}${pending.length > 5 ? "…" : ""}). Commit or stash them first: the autopilot never mixes your work into a ticket.`);
  }

  log(`━━ ${ticket.id}: ${ticket.title}${bug ? " (bug)" : ""}`);
  await tracker.markInProgress(ticket.id).catch(() => undefined);
  await tracker.addComment(ticket.id, `**AgentFlow autopilot** picked this up on branch \`${branch}\`.`).catch(() => undefined);
  repo.startBranch(branch, base);
  const startedAt = Date.now();

  let feedback: string | undefined;
  let gate: GateResult | undefined;
  let decision: ResolveDecision | undefined;
  let after: SessionResult | undefined;
  let before: SessionResult | undefined;
  let notes = "";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    run.attempts = attempt;
    log(`▶ Attempt ${attempt}/${maxAttempts}: running the coding agent`);
    const agent = await runAgent(config, buildPrompt({ ticket, isBug: bug, specPath, appUrl: config.appUrl, devStackCommand: config.devStackCommand, attempt, feedback }), {
      cwd: root,
      promptFile: path.join(workDir, `prompt-${attempt}.md`),
      logPath: path.join(workDir, `agent-${attempt}.log`),
      ticketId: ticket.id,
      specPath,
    });
    const problems: string[] = [];
    if (agent.timedOut) problems.push(`The coding agent ran past its time limit (${config.autopilot?.agent?.timeoutMinutes ?? 60} minutes).`);
    else if (agent.exitCode !== 0) problems.push(`The coding agent exited with code ${agent.exitCode}. Last output:\n${agent.tail}`);

    if (repo.currentBranch() !== branch) {
      problems.push(`The agent switched to branch "${repo.currentBranch()}"; work has to stay on ${branch}.`);
      repo.switchTo(branch);
    }
    const notesPath = path.join(root, NOTES_FILE);
    if (existsSync(notesPath)) {
      notes = readFileSync(notesPath, "utf-8").trim();
      rmSync(notesPath);
    }
    repo.commitAll(`${ticket.id}: ${ticket.title}${attempt > 1 ? ` (attempt ${attempt})` : ""}`);
    try {
      config = mergeAgentConfig(opts.config, loadConfig(root));
    } catch (err) {
      problems.push(`agentflow.config.json is no longer valid: ${(err as Error).message}`);
    }

    if (!repo.commitsAhead(base)) problems.push("No code was changed.");
    if (!existsSync(path.join(root, specPath))) problems.push(`There's no acceptance spec at ${specPath}.`);

    if (!problems.length) {
      log(`▶ Checking the work independently: agentflow gate`);
      gate = await runGate({ root, config, headless: opts.headless, log: (l) => log(`  ${l}`) });
      const own = gate.regression.find((r) => path.normalize(r.specPath) === path.normalize(specPath));
      after = own ? sessionsFor(root, specPath, startedAt).find((s) => s.sessionId === own.sessionId) : undefined;
      if (!after) problems.push(`The gate didn't run ${specPath}.`);
      if (bug && after) {
        const failing = sessionsFor(root, specPath, startedAt).filter((s) => !s.passed && Date.parse(s.startedAt) < Date.parse(after!.startedAt));
        before = failing.find((s) => !checkFailsBefore(s, [after!], (a, b) => isAncestor(root, a, b)).length) ?? failing.at(-1);
      }
      decision = await assessResolve({
        ticket,
        config,
        sessions: after ? [after] : [],
        before,
        gates: [gate],
        current: codeState(root),
        isAncestor: (a, b) => isAncestor(root, a, b),
      });
      problems.push(...decision.problems);
      if (!decision.ok) problems.push(renderGate(gate));
    }

    if (!problems.length) break;
    feedback = problems.map((p) => `- ${p}`).join("\n");
    log(`✗ Attempt ${attempt} didn't pass:\n${feedback}`);
    run.problems = problems;
    decision = undefined;
  }

  if (!decision?.ok || !after || !gate) {
    return handOff(run, `Tried ${run.attempts} time(s) and couldn't get it to pass every check.`, notes);
  }
  run.problems = [];

  // Evidence on the ticket: the passing proof, and for bugs the failing run from before the fix.
  await attachEvidence(tracker, config, ticket.id, after).catch((e) => log(`Note: couldn't attach evidence: ${(e as Error).message}`));
  if (bug && before) {
    await attachEvidence(tracker, config, ticket.id, before, { label: "before the fix", allowFailed: true }).catch(() => undefined);
  }

  let level = opts.level ?? config.autopilot?.level ?? "assist";
  const sensitive = repo.changedFiles(base).filter((f) => (config.autopilot?.humanReviewPaths ?? []).some((g) => matchesGlob(f, g)));
  if (sensitive.length && level !== "assist") {
    log(`Changes touch paths that need a person's review (${sensitive.join(", ")}): stopping at a pull request.`);
    level = "assist";
  }

  const github = repo.canUseGitHub();
  const prBody = [
    `Implements ${ticket.id}: ${ticket.title}`,
    ``,
    ...decision.summary.map((l) => `- ${l}`),
    ...(sensitive.length ? [``, `**Needs a person's review**: touches ${sensitive.join(", ")}.`] : []),
    ...(notes ? [``, `Notes from the agent:`, notes] : []),
    ``,
    github && /^\d+$/.test(ticket.id) ? `Closes #${ticket.id}` : `Ticket: ${ticket.url ?? ticket.id}`,
  ].join("\n");

  repo.push(branch);
  if (github) run.prUrl = repo.openPullRequest(branch, base, `${ticket.id}: ${ticket.title}`, prBody);

  if (level === "assist") {
    await tracker.addComment(ticket.id, `**AgentFlow autopilot**: implemented and proven, ready for review.\n\n${decision.summary.map((l) => `- ${l}`).join("\n")}\n\n${run.prUrl ? `Pull request: ${run.prUrl}` : `Branch: \`${branch}\``}${sensitive.length ? `\n\nStopped before merging: the change touches ${sensitive.join(", ")}, which a person must review.` : ""}`);
    repo.switchTo(base);
    run.status = "pr-opened";
    log(`✓ ${ticket.id}: ready for review${run.prUrl ? ` (${run.prUrl})` : ` on ${branch}`}`);
    return run;
  }

  // Merge: first make sure nothing landed on base meanwhile that changes the picture.
  const update = repo.updateFromBase(base);
  if (update === "conflict") {
    return handOff(run, `The branch conflicts with the latest ${base}, so it needs a person to merge.`, notes);
  }
  if (update === "merged") {
    log(`▶ ${base} moved on; re-running the gate on the combined code`);
    gate = await runGate({ root, config, headless: opts.headless, log: (l) => log(`  ${l}`) });
    const own = gate.regression.find((r) => path.normalize(r.specPath) === path.normalize(specPath));
    after = own ? sessionsFor(root, specPath, startedAt).find((s) => s.sessionId === own.sessionId) : after;
    decision = await assessResolve({ ticket, config, sessions: [after!], before, gates: [gate], current: codeState(root), isAncestor: (a, b) => isAncestor(root, a, b) });
    if (!decision.ok) {
      run.problems = decision.problems;
      repo.push(branch);
      return handOff(run, `After bringing in the latest ${base}, the checks no longer pass.`, notes);
    }
    repo.push(branch);
  }

  log(`▶ Merging into ${base}`);
  if (github && run.prUrl) repo.mergePullRequest(run.prUrl, base);
  else repo.mergeLocally(branch, base, `${ticket.id}: ${ticket.title}\n\n${decision.summary.join("\n")}`);
  run.status = "merged";

  if (level === "full") {
    run.deploys = await release(root, config, { headless: opts.headless, log: (l) => log(`  ${l}`) });
    const failed = run.deploys.find((d) => d.outcome !== "deployed");
    if (failed) {
      run.status = "deploy-failed";
      run.problems = failed.problems;
      await tracker.addComment(ticket.id, `**AgentFlow autopilot**: merged, but the release didn't go through.\n\n${run.deploys.map(renderDeploy).join("\n\n")}\n\nThe ticket stays open for a person.`);
      await tracker.addLabel(ticket.id, "ready-for-human").catch(() => undefined);
      return run;
    }
    run.status = "released";
  }

  await tracker.addComment(
    ticket.id,
    [
      `**AgentFlow: resolved with evidence**`,
      ``,
      ...decision.summary.map((l) => `- ${l}`),
      run.prUrl ? `- Merged: ${run.prUrl}` : `- Merged into \`${base}\``,
      ...(run.deploys ?? []).map((d) => `- Released to ${d.environment} (${d.url}) and checked there.`),
      ...decision.notes.map((n) => `- Note: ${n}`),
    ].join("\n"),
  );
  await tracker.removeLabel(ticket.id, "in-progress").catch(() => undefined);
  await tracker.markResolved(ticket.id).catch((e) => log(`Note: couldn't mark ${ticket.id} resolved: ${(e as Error).message}`));
  log(`✓ ${ticket.id}: ${run.status}`);
  return run;

  async function handOff(r: TicketRun, why: string, agentNotes: string): Promise<TicketRun> {
    r.status = "needs-human";
    try {
      repo.push(branch);
    } catch {
      /* local only */
    }
    await tracker.addComment(
      ticket.id,
      [
        `**AgentFlow autopilot: handing this to a person.** ${why}`,
        ``,
        ...r.problems.map((p) => `- ${p.split("\n")[0]}`),
        ...(agentNotes ? [``, `Notes from the agent:`, agentNotes] : []),
        ``,
        `The work so far is on branch \`${branch}\`.`,
      ].join("\n"),
    ).catch(() => undefined);
    await tracker.removeLabel(ticket.id, "ready-for-agent").catch(() => undefined);
    await tracker.removeLabel(ticket.id, "in-progress").catch(() => undefined);
    await tracker.addLabel(ticket.id, "ready-for-human").catch(() => undefined);
    try {
      repo.switchTo(base);
    } catch {
      /* leave as is */
    }
    log(`✗ ${ticket.id}: handed to a person. ${why}`);
    return r;
  }
}

export interface AutopilotOptions extends Omit<RunTicketOptions, "log"> {
  /** Stop after this many tickets. Default: until the queue is empty. */
  maxTickets?: number;
  iteration?: string;
  log?: (line: string) => void;
}

/** One cycle: triage what's new, then work the queue until it's empty (or the limit). */
export async function runAutopilot(opts: AutopilotOptions): Promise<TicketRun[]> {
  const log = opts.log ?? (() => undefined);
  const lock = path.join(sessionsDir(opts.root), "autopilot.lock");
  await mkdir(path.dirname(lock), { recursive: true });
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, "utf-8"));
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {
      /* stale */
    }
    if (alive && pid !== process.pid) throw new Error(`Another autopilot is already running (pid ${pid}). Only one works on a repository at a time.`);
  }
  writeFileSync(lock, String(process.pid));
  const runs: TicketRun[] = [];
  try {
    if (opts.config.autopilot?.triage !== false) {
      const triaged = await triageAll(opts.tracker, opts.config, { projectContext: readDocs(opts.root), log: (l) => log(`triage ${l}`) });
      if (triaged.length) log(`Triaged ${triaged.length} ticket(s).`);
    }
    const tried = new Set<string>();
    while (opts.maxTickets === undefined || runs.length < opts.maxTickets) {
      const queue = await buildQueue(opts.tracker, opts.root, { iteration: opts.iteration ?? opts.config.autopilot?.iteration });
      const next = queue.ready.find((e) => !tried.has(e.ticket.id));
      if (!next) {
        log(queue.waiting.length ? `Nothing ready to start. Waiting: ${queue.waiting.map((w) => `${w.ticket.id} (${w.reason})`).join(", ")}` : "The queue is empty.");
        break;
      }
      tried.add(next.ticket.id);
      runs.push(await runTicket(next.ticket, opts));
    }
  } finally {
    rmSync(lock, { force: true });
  }
  return runs;
}

function readDocs(root: string): string | undefined {
  const parts: string[] = [];
  for (const name of ["CONTEXT.md", "docs/product-brief.md", "docs/architecture.md"]) {
    const p = path.join(root, name);
    if (existsSync(p)) parts.push(`--- ${name} ---\n${readFileSync(p, "utf-8").slice(0, 6000)}`);
  }
  return parts.length ? parts.join("\n\n") : undefined;
}

/**
 * The agent may legitimately edit agentflow.config.json: the foundation story
 * asks it to record how the app starts and which checks to run. Take those
 * from disk, but never let the work being checked loosen its own checks:
 * checks can be added, not removed; platforms, the gate, the autopilot's
 * settings and the environments stay as they were when this run started.
 */
export function mergeAgentConfig(started: AgentFlowConfig, onDisk: AgentFlowConfig): AgentFlowConfig {
  const checks = [...(started.checks ?? [])];
  for (const c of onDisk.checks ?? []) if (!checks.some((x) => x.run === c.run)) checks.push(c);
  return {
    ...started,
    devStackCommand: onDisk.devStackCommand ?? started.devStackCommand,
    appUrl: onDisk.appUrl ?? started.appUrl,
    ...(checks.length ? { checks } : {}),
  };
}

