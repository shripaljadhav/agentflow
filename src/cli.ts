#!/usr/bin/env node
import { Command } from "commander";
import path from "node:path";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { scaffoldProject } from "./init/scaffold.js";
import { loadConfig, sessionsDir, type AgentFlowConfig } from "./config.js";
import { buildTracker } from "./trackers/registry.js";
import type { TrackerAdapter } from "./trackers/types.js";
import { assertValidSpec } from "./proof/schema.js";
import { runAcceptance, type SessionResult } from "./proof/runner.js";
import { verifySession } from "./proof/verify.js";
import { exportEvidence, exportEvidenceWithoutTrace, fileSizeMB } from "./proof/evidence.js";
import { assertValidPlan } from "./plan/schema.js";
import { seedPlan, describeSeedResult } from "./plan/seed.js";
import { planStatus, renderPlanStatus } from "./plan/status.js";
import { statePathFor } from "./plan/state.js";
import yaml from "js-yaml";

const program = new Command();
program.name("agentflow").description("Ticket-driven, evidence-gated AI agent development loop.");

/**
 * Builds the configured tracker adapter and checks it can actually be reached
 * (authenticated, right repo/project, etc.) before letting a command proceed.
 * Without this, an unauthenticated `gh`/`az`/missing API token surfaces as a
 * raw, unreadable Node stack trace from deep inside child_process — this turns
 * that into one clear line naming the problem and exits cleanly instead.
 */
async function requireTracker(config: AgentFlowConfig): Promise<TrackerAdapter> {
  const tracker = buildTracker(config);
  const access = await tracker.checkAccess();
  if (!access.ok) {
    console.error(`Cannot reach the "${config.tracker}" tracker: ${access.reason}`);
    process.exit(1);
  }
  return tracker;
}

// ---------------------------------------------------------------- init ----

program
  .command("init")
  .description("Scaffold AGENTS.md, CONTEXT.md, ADR folder, docs/agents/*, and agentflow.config.json")
  .requiredOption("--tracker <tracker>", "github | jira | linear | azure-devops")
  .option("--project-name <name>", "Project name used in generated docs", path.basename(process.cwd()))
  .option("--app-url <url>", "Base URL the running app will be reachable at")
  .option("--dev-stack-command <cmd>", "One command that boots the whole dev stack")
  .option("--tracker-config <json>", "Tracker-specific config as a JSON object string", "{}")
  .option("--with-auto-trigger", "Also scaffold a GitHub Actions workflow that auto-picks-up issues labeled ready-for-agent (GitHub tracker only)", false)
  .option("--base-branch <branch>", "Branch the auto-trigger workflow checks out and opens PRs against", "main")
  .action(async (opts) => {
    const trackerConfig = JSON.parse(opts.trackerConfig);
    const { created, skipped } = await scaffoldProject({
      projectName: opts.projectName,
      projectRoot: process.cwd(),
      tracker: opts.tracker,
      trackerConfig,
      appUrl: opts.appUrl,
      devStackCommand: opts.devStackCommand,
      withAutoTrigger: opts.withAutoTrigger,
      baseBranch: opts.baseBranch,
    });
    console.log(`Created ${created.length} file(s):`);
    for (const f of created) console.log(`  + ${path.relative(process.cwd(), f)}`);
    if (skipped.length) {
      console.log(`Left ${skipped.length} existing file(s) untouched:`);
      for (const f of skipped) console.log(`  = ${path.relative(process.cwd(), f)}`);
    }
    console.log(`\nNext: fill in trackerConfig in agentflow.config.json, then run "agentflow ticket list --label ready-for-agent".`);
  });

// -------------------------------------------------------------- ticket ----

const ticket = program.command("ticket").description("Work with tickets through the configured tracker adapter");

ticket
  .command("show <id>")
  .description("Fetch one ticket")
  .action(async (id) => {
    const tracker = await requireTracker(loadConfig());
    console.log(JSON.stringify(await tracker.getTicket(id), null, 2));
  });

ticket
  .command("list")
  .description("List tickets by canonical triage label")
  .requiredOption("--label <label>", "needs-triage | needs-info | ready-for-agent | ready-for-human | wontfix")
  .action(async (opts) => {
    const tracker = await requireTracker(loadConfig());
    const refs = await tracker.listByLabel(opts.label);
    for (const r of refs) console.log(`${r.id}\t${r.url ?? ""}`);
    if (refs.length === 0) console.log(`(no tickets tagged "${opts.label}")`);
  });

ticket
  .command("claim <id>")
  .description("Mark a ticket in progress (the session's first write, per the wayfinder claim pattern)")
  .action(async (id) => {
    const tracker = await requireTracker(loadConfig());
    await tracker.removeLabel(id, "ready-for-agent").catch(() => undefined);
    await tracker.markInProgress(id);
    console.log(`Claimed ${id}.`);
  });

ticket
  .command("comment <id> <body>")
  .description("Post a progress note, question, or gap/conflict flag")
  .action(async (id, body) => {
    const tracker = await requireTracker(loadConfig());
    await tracker.addComment(id, body);
    console.log(`Commented on ${id}.`);
  });

ticket
  .command("attach-evidence <id> <sessionId>")
  .description("Verify a proof session, bundle it, and attach it to the ticket with a verdict comment")
  .action(async (id, sessionId) => {
    const config = loadConfig();
    const tracker = await requireTracker(config);
    const sessionDir = path.join(sessionsDir(), sessionId);
    const session = JSON.parse(await readFile(path.join(sessionDir, "verdict.json"), "utf-8")) as SessionResult;

    const verdict = await verifySession(session);
    if (!verdict.verified) {
      console.error(`Refusing to attach: session ${sessionId} did not verify.\n - ${verdict.reasons.join("\n - ")}`);
      process.exitCode = 1;
      return;
    }

    const zipPath = path.join(sessionDir, "evidence.zip");
    await exportEvidence(session, zipPath);
    let finalZip = zipPath;
    if ((await fileSizeMB(zipPath)) > 55) {
      finalZip = path.join(sessionDir, "evidence-no-trace.zip");
      await exportEvidenceWithoutTrace(session, finalZip);
      console.log("Evidence bundle exceeded 55MB; repacked without trace.zip (video is the required artefact).");
    }

    const { url } = await tracker.attachFile(id, { filePath: finalZip, fileName: path.basename(finalZip) });
    const coversLine = session.covers.length ? session.covers.map((c) => `- ${c}`).join("\n") : "(not specified)";
    await tracker.addComment(
      id,
      [
        `**agentflow proof: ${session.passed ? "PASS" : "FAIL"}**`,
        `Session: \`${session.sessionId}\``,
        `Steps: ${session.steps.length}, all passed: ${session.passed}`,
        url ? `Evidence: ${url}` : `Evidence attached.`,
        ``,
        `Acceptance criteria covered:`,
        coversLine,
      ].join("\n"),
    );
    console.log(`Attached evidence for session ${sessionId} to ${id}.`);
  });

ticket
  .command("resolve <id>")
  .description("Mark a ticket done — only allowed with a verified passing proof already attached")
  .requiredOption("--session <sessionId>", "The verified, passing proof session to resolve against")
  .action(async (id, opts) => {
    const config = loadConfig();
    const tracker = await requireTracker(config);
    const sessionDir = path.join(sessionsDir(), opts.session);
    const session = JSON.parse(await readFile(path.join(sessionDir, "verdict.json"), "utf-8")) as SessionResult;
    const verdict = await verifySession(session);
    if (!session.passed || !verdict.verified) {
      console.error(
        `Refusing to resolve ${id}: session ${opts.session} is not a verified pass.\n` +
          (verdict.reasons.length ? ` - ${verdict.reasons.join("\n - ")}` : ""),
      );
      process.exitCode = 1;
      return;
    }
    await tracker.markResolved(id);
    console.log(`Resolved ${id} on the strength of verified session ${opts.session}.`);
  });

ticket
  .command("create")
  .description("Create a new ticket")
  .requiredOption("--title <title>")
  .option("--body <body>", "", "")
  .action(async (opts) => {
    console.error("ticket create is tracker-specific and not yet wired to a generic command — use your tracker's own create flow, or extend this command for your adapter.");
    process.exitCode = 1;
  });

// --------------------------------------------------------------- proof ----

const proof = program.command("proof").description("Run and verify browser-recorded proof sessions");

proof
  .command("run <specPath>")
  .description("Execute an acceptance.yaml against a running dev stack, recording video + trace")
  .option("--headless <bool>", "true|false", "true")
  .action(async (specPath, opts) => {
    const config = loadConfig();
    const raw = yaml.load(await readFile(specPath, "utf-8"));
    const spec = assertValidSpec(raw);
    const outDir = sessionsDir();
    await mkdir(outDir, { recursive: true });
    const session = await runAcceptance(spec, { outDir, headless: opts.headless !== "false" });
    console.log(JSON.stringify(session, null, 2));
    process.exitCode = session.passed ? 0 : 1;
  });

proof
  .command("verify <sessionId>")
  .description("Check a session's evidence bundle is complete and internally consistent")
  .action(async (sessionId) => {
    const config = loadConfig();
    const sessionDir = path.join(sessionsDir(), sessionId);
    const session = JSON.parse(await readFile(path.join(sessionDir, "verdict.json"), "utf-8")) as SessionResult;
    const result = await verifySession(session);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.verified ? 0 : 1;
  });

proof
  .command("export <sessionId>")
  .description("Bundle a session's video/trace/screenshots/verdict into one zip")
  .requiredOption("--out <path>")
  .action(async (sessionId, opts) => {
    const config = loadConfig();
    const sessionDir = path.join(sessionsDir(), sessionId);
    const session = JSON.parse(await readFile(path.join(sessionDir, "verdict.json"), "utf-8")) as SessionResult;
    await exportEvidence(session, opts.out);
    console.log(`Exported to ${opts.out}`);
  });

// ---------------------------------------------------------------- plan ----

const plan = program.command("plan").description("Turn a structured Epic/Feature/Story breakdown into real tickets, resumably");

plan
  .command("seed <planFile>")
  .description("Create every ticket in a plan file that doesn't already exist yet (safe to re-run after a crash or expired token)")
  .action(async (planFile) => {
    const config = loadConfig();
    const tracker = await requireTracker(config);
    const spec = assertValidPlan(yaml.load(await readFile(planFile, "utf-8")));
    const result = await seedPlan(spec, tracker, statePathFor(planFile));
    console.log(describeSeedResult(result));
  });

plan
  .command("status <planFile>")
  .description("Show exactly what's created, done, in flight, and still pending from a plan file")
  .action(async (planFile) => {
    const config = loadConfig();
    const tracker = await requireTracker(config);
    const spec = assertValidPlan(yaml.load(await readFile(planFile, "utf-8")));
    const report = await planStatus(spec, tracker, statePathFor(planFile));
    console.log(renderPlanStatus(report));
  });

program.parseAsync(process.argv).catch((err: Error) => {
  // Last-resort safety net: any error that isn't already handled with a clean
  // message (missing config, a failed tracker call, a bad spec file, etc.)
  // lands here instead of printing a raw Node stack trace.
  console.error(`agentflow: ${err.message ?? err}`);
  process.exitCode = 1;
});
