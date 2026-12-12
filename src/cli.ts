#!/usr/bin/env node
import { Command } from "commander";
import path from "node:path";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { scaffoldProject, detectChecks, parseAgentTools, AGENT_TOOLS } from "./init/scaffold.js";
import { loadConfig, sessionsDir, configPath, type AgentFlowConfig } from "./config.js";
import { buildTracker } from "./trackers/registry.js";
import type { TrackerAdapter } from "./trackers/types.js";
import { assertValidSpec } from "./proof/schema.js";
import { runAcceptance, sessionTargets, type SessionResult } from "./proof/runner.js";
import { WEB_PLATFORMS, assertPlatforms, requiredPlatforms, type Platform } from "./proof/platforms.js";
import { verifySession } from "./proof/verify.js";
import { exportEvidence, exportEvidenceWithoutTrace, fileSizeMB } from "./proof/evidence.js";
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { assertValidPlan, type PlanSpec } from "./plan/schema.js";
import { generateFromIdea, toSlug, DEFAULT_IDEA_MODEL, type IdeaResult } from "./idea/generate.js";
import { writeIdeaOutputs, assertNothingToOverwrite } from "./idea/write.js";
import { seedPlan, describeSeedResult } from "./plan/seed.js";
import { planStatus, renderPlanStatus } from "./plan/status.js";
import { statePathFor } from "./plan/state.js";
import yaml from "js-yaml";
import { codeState, isAncestor } from "./gate/git.js";
import { runGate, listGates, renderGate } from "./gate/gate.js";
import { loadSuite } from "./gate/regression.js";
import { assessResolve, isBug } from "./gate/resolve.js";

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

async function readSession(sessionId: string): Promise<SessionResult> {
  const file = path.join(sessionsDir(), sessionId, "verdict.json");
  if (!existsSync(file)) throw new Error(`No proof session "${sessionId}" (looked for ${path.relative(process.cwd(), file)}).`);
  return JSON.parse(await readFile(file, "utf-8")) as SessionResult;
}

function splitList(s: string): string[] {
  return s.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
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
  .option("--with-gate-ci", "Also scaffold a GitHub Actions workflow that runs `agentflow gate` on every pull request", false)
  .option("--base-branch <branch>", "Branch the auto-trigger workflow checks out and opens PRs against", "main")
  .option("--platforms <list>", `Comma-separated platforms the product supports: ${WEB_PLATFORMS.join(", ")}`)
  .option("--agents <list>", `AI tools to write an instructions file for, so each loads AGENTS.md: ${Object.keys(AGENT_TOOLS).join(", ")}, or all`)
  .action(async (opts) => {
    const trackerConfig = JSON.parse(opts.trackerConfig);
    const platforms = opts.platforms ? assertPlatforms(splitList(opts.platforms), "--platforms") : undefined;
    const agents = opts.agents ? parseAgentTools(opts.agents) : undefined;
    const { created, skipped, notes } = await scaffoldProject({
      projectName: opts.projectName,
      projectRoot: process.cwd(),
      tracker: opts.tracker,
      trackerConfig,
      appUrl: opts.appUrl,
      devStackCommand: opts.devStackCommand,
      withAutoTrigger: opts.withAutoTrigger,
      withGateCi: opts.withGateCi,
      baseBranch: opts.baseBranch,
      platforms,
      agents,
    });
    console.log(`Created ${created.length} file(s):`);
    for (const f of created) console.log(`  + ${path.relative(process.cwd(), f)}`);
    if (skipped.length) {
      console.log(`Left ${skipped.length} existing file(s) untouched:`);
      for (const f of skipped) console.log(`  = ${path.relative(process.cwd(), f)}`);
    }
    for (const n of notes) console.log(`\nNote: ${n}`);
    const checks = detectChecks(process.cwd());
    console.log(
      checks.length
        ? `\nThe gate will run these existing checks: ${checks.map((c) => c.run).join(", ")} (edit "checks" in agentflow.config.json).`
        : `\nNo test commands found. Add yours to "checks" in agentflow.config.json so "agentflow gate" runs them.`,
    );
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
    const session = await readSession(sessionId);

    const verdict = await verifySession(session);
    if (!verdict.verified) {
      console.error(`Refusing to attach: session ${sessionId} did not verify.\n - ${verdict.reasons.join("\n - ")}`);
      process.exitCode = 1;
      return;
    }

    const required = requiredPlatforms((await tracker.getTicket(id)).description ?? "", config.platforms);
    const notCovered = required.platforms.filter((p) => !verdict.provenPlatforms.includes(p));
    if (notCovered.length) {
      console.warn(
        `Note: this session doesn't prove ${notCovered.join(", ")}, which ${id} needs (${required.source}). ` +
          `Attaching it anyway; "ticket resolve" will need another session covering those.`,
      );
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
    const targetLines = sessionTargets(session).map(
      (t) => `- ${t.passed ? "PASS" : "FAIL"} ${t.platform}: ${t.name} (${t.viewport.width}x${t.viewport.height}, ${t.browser}), ${t.steps.filter((x) => !x.skipped).length} steps`,
    );
    await tracker.addComment(
      id,
      [
        `**agentflow proof: ${session.passed ? "PASS" : "FAIL"}**`,
        `Session: \`${session.sessionId}\``,
        `Platforms proven: ${verdict.provenPlatforms.join(", ") || "none"}`,
        ...(notCovered.length ? [`Platforms still needing proof: ${notCovered.join(", ")}`] : []),
        ``,
        ...targetLines,
        ``,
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
  .description("Mark a ticket done: only with verified proof on every platform, a passing gate, and for bugs, a failing run from before the fix")
  .requiredOption("--session <sessionIds...>", "Verified, passing proof session(s) to resolve against; give several if each platform was proven in its own run")
  .option("--before <sessionId>", "For bugs: the session recorded before the fix, running the same spec, which failed")
  .action(async (id, opts) => {
    const config = loadConfig();
    const tracker = await requireTracker(config);
    const root = process.cwd();
    const ticket = await tracker.getTicket(id);

    const decision = await assessResolve({
      ticket,
      config,
      sessions: await Promise.all((opts.session as string[]).map(readSession)),
      before: opts.before ? await readSession(opts.before) : undefined,
      gates: listGates(root),
      current: codeState(root),
      isAncestor: (a, b) => isAncestor(root, a, b),
    });
    for (const n of decision.notes) console.error(`Note: ${n}`);
    if (!decision.ok) {
      console.error(`Refusing to resolve ${id}${isBug(ticket, config) ? " (bug)" : ""}:\n - ${decision.problems.join("\n - ")}`);
      process.exitCode = 1;
      return;
    }

    await tracker.addComment(id, ["**AgentFlow: resolved with evidence**", "", ...decision.summary.map((l) => `- ${l}`), ...decision.notes.map((n) => `- Note: ${n}`)].join("\n"));
    await tracker.markResolved(id);
    console.log(`Resolved ${id}.\n - ${decision.summary.join("\n - ")}`);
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
    const session = await runAcceptance(spec, {
      outDir,
      headless: opts.headless !== "false",
      platforms: config.platforms,
      provenance: { specPath: path.relative(process.cwd(), path.resolve(specPath)), ...codeState(process.cwd()) },
      onTarget: (t) => console.error(`${t.passed ? "PASS" : "FAIL"} ${t.name}${t.passed ? "" : `: ${t.error ?? t.steps.find((x) => !x.ok)?.error ?? "failed"}`}`),
    });
    console.log(JSON.stringify(session, null, 2));
    process.exitCode = session.passed ? 0 : 1;
  });

proof
  .command("verify <sessionId>")
  .description("Check a session's evidence bundle is complete and internally consistent")
  .action(async (sessionId) => {
    const config = loadConfig();
    const sessionDir = path.join(sessionsDir(), sessionId);
    const session = await readSession(sessionId);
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
    const session = await readSession(sessionId);
    await exportEvidence(session, opts.out);
    console.log(`Exported to ${opts.out}`);
  });

// ---------------------------------------------------------------- plan ----

// ---------------------------------------------------------------- gate ----

program
  .command("gate")
  .description("Check nothing else broke: run the project's checks and replay every earlier proof on every platform")
  .option("--headless <bool>", "true|false", "true")
  .option("--base-url <url>", "Where the app runs, overriding each spec's baseUrl (default: appUrl in agentflow.config.json)")
  .option("--no-boot", "Don't start devStackCommand when the app isn't reachable")
  .option("--checks-only", "Only run the project checks (a partial run never counts as a pass)")
  .option("--regression-only", "Only replay the regression suite (a partial run never counts as a pass)")
  .option("--list", "List the regression suite without running anything")
  .action(async (opts) => {
    const config = loadConfig();
    const root = process.cwd();
    if (opts.list) {
      const suite = loadSuite(root, config.evidenceDir ?? "docs/evidence");
      console.log(`Project checks (${config.checks?.length ?? 0}):`);
      for (const c of config.checks ?? []) console.log(`  ${c.name}: ${c.run}`);
      console.log(`Regression specs (${suite.active.length}):`);
      for (const e of suite.active) console.log(`  ${e.specPath}  ${e.spec.name}`);
      if (suite.retired.length) console.log(`Retired (${suite.retired.length}):`);
      for (const r of suite.retired) console.log(`  ${r.specPath}: ${r.reason}`);
      for (const b of suite.broken) console.log(`Unreadable: ${b.specPath}: ${b.error}`);
      return;
    }
    const result = await runGate({
      root,
      config,
      headless: opts.headless !== "false",
      baseUrl: opts.baseUrl,
      boot: opts.boot,
      skipChecks: opts.regressionOnly,
      skipRegression: opts.checksOnly,
      log: (l) => console.error(l),
    });
    console.log("\n" + renderGate(result));
    if (opts.checksOnly || opts.regressionOnly) console.log("(Partial run: it never counts as a passing gate for resolve.)");
    console.log(`\nFull result: ${path.relative(root, path.join(result.gateDir, "gate.json"))}`);
    process.exitCode = result.passed ? 0 : 1;
  });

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

// ---------------------------------------------------------------- idea ----

program
  .command("idea [text...]")
  .description("Turn a plain-language product idea into a brief, architecture, ADRs, a plan, and (after you confirm) real tickets")
  .option("--file <path>", "Read the idea from a file instead of the command line")
  .option("--name <slug>", "File name for the plan (docs/plan/<slug>.yaml); defaults to one Claude picks")
  .option("--model <id>", "Claude model to plan with", DEFAULT_IDEA_MODEL)
  .option("-y, --yes", "Create the tickets without asking first", false)
  .option("--no-seed", "Only write the docs and plan; don't create tickets")
  .option("--force", "Replace an existing brief, architecture, or plan file", false)
  .action(async (textParts: string[], opts) => {
    const idea = opts.file ? await readFile(opts.file, "utf-8") : textParts.join(" ");
    if (!idea.trim()) {
      console.error('Describe the idea, e.g. agentflow idea "an app where dog walkers share their routes", or pass --file idea.md.');
      process.exit(1);
    }
    const root = process.cwd();

    // Fail before spending an API call on anything we already know will block.
    if (!opts.force) assertNothingToOverwrite(root, opts.name ? toSlug(opts.name) : undefined);
    let config: AgentFlowConfig | undefined;
    try {
      config = loadConfig(root);
    } catch {
      config = undefined; // fine: we can still write the docs and plan, just not seed them
    }

    console.log(`Planning with ${opts.model}. This usually takes a few minutes…`);
    const started = Date.now();
    const ticker = setInterval(() => console.log(`  still planning (${Math.round((Date.now() - started) / 1000)}s)…`), 30_000);
    let result;
    try {
      result = await generateFromIdea(idea, {
        model: opts.model,
        projectContext: [
          readProjectContext(root),
          config?.platforms?.length ? `Platforms this project already supports (use exactly these): ${config.platforms.join(", ")}` : "",
        ].filter(Boolean).join("\n\n") || undefined,
        onProgress: (m) => console.log(`  ${m}`),
      });
    } finally {
      clearInterval(ticker);
    }
    if (opts.name) result.slug = toSlug(opts.name);
    if (config?.platforms?.length) result.platforms = result.plan.platforms = config.platforms;

    const { planPath, written } = await writeIdeaOutputs(result, idea, root, { force: opts.force });
    if (config && !config.platforms?.length) {
      // Record which platforms tickets must be proven on, so `ticket resolve` enforces them.
      const raw = JSON.parse(readFileSync(configPath(root), "utf-8"));
      raw.platforms = result.platforms;
      await writeFile(configPath(root), JSON.stringify(raw, null, 2) + "\n");
      config.platforms = result.platforms;
      written.push(configPath(root));
    }
    const relPlan = path.relative(root, planPath);
    console.log(`\nWrote ${written.length} file(s):`);
    for (const f of written) console.log(`  + ${path.relative(root, f)}`);
    console.log("\n" + summarizeIdea(result));

    const seedCmd = `agentflow plan seed ${relPlan}`;
    if (!opts.seed) {
      console.log(`\nNot creating tickets (--no-seed). When you're ready: ${seedCmd}`);
      return;
    }
    if (!config) {
      console.log(`\nNo agentflow.config.json here, so no tracker to create tickets on yet.`);
      console.log(`Run "agentflow init --tracker <tracker> ..." and then: ${seedCmd}`);
      return;
    }
    const count = countNodes(result.plan);
    if (!opts.yes) {
      if (!process.stdin.isTTY) {
        console.log(`\nNot creating tickets without confirmation (no terminal to ask in). Re-run with --yes, or run: ${seedCmd}`);
        return;
      }
      const ok = await confirm(`\nCreate these ${count} tickets on ${config.tracker}? [y/N] `);
      if (!ok) {
        console.log(`No tickets created. Edit ${relPlan} if you like, then run: ${seedCmd}`);
        return;
      }
    }
    const tracker = await requireTracker(config);
    const seeded = await seedPlan(result.plan, tracker, statePathFor(planPath));
    console.log(describeSeedResult(seeded));
    console.log(`\nIf that was interrupted, re-run "${seedCmd}": tickets already created are skipped.`);
  });

function readProjectContext(root: string): string | undefined {
  const parts: string[] = [];
  for (const name of ["package.json", "README.md"]) {
    const p = path.join(root, name);
    if (existsSync(p)) parts.push(`--- ${name} ---\n${readFileSync(p, "utf-8").slice(0, 4000)}`);
  }
  return parts.length ? parts.join("\n\n") : undefined;
}

function countNodes(spec: PlanSpec): number {
  return spec.epics.reduce((n, e) => n + 1 + e.features.reduce((m, f) => m + 1 + f.stories.length, 0), 0);
}

function summarizeIdea(r: IdeaResult): string {
  const lines = [`${r.productName}: ${r.plan.summary ?? ""}`.trim(), ""];
  let stories = 0;
  let needsHuman = 0;
  for (const e of r.plan.epics) {
    lines.push(`[epic] ${e.id} ${e.title}`);
    for (const f of e.features) {
      lines.push(`  [feature] ${f.id} ${f.title}`);
      for (const s of f.stories) {
        stories++;
        if (s.readyForAgent === false) needsHuman++;
        const tags = [s.readyForAgent === false ? "needs a human decision" : "", s.platforms?.length ? `only ${s.platforms.join(", ")}` : "", s.dependsOn?.length ? `after ${s.dependsOn.join(", ")}` : ""].filter(Boolean);
        lines.push(`    [story] ${s.id} ${s.title}${tags.length ? `  (${tags.join("; ")})` : ""}`);
      }
    }
  }
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  lines.push("", `Platforms every ticket must be proven on: ${r.platforms.join(", ")}`);
  lines.push("", `${plural(r.plan.epics.length, "epic")}, ${plural(stories, "story").replace(/storys$/, "stories")} (${stories - needsHuman} ready-for-agent, ${needsHuman} need a human decision first).`);
  if (r.assumptions.length) {
    lines.push("", "Assumptions Claude made (review these):", ...r.assumptions.map((a) => `  - ${a}`));
  }
  if (r.openQuestions.length) {
    lines.push("", "Open questions for you:", ...r.openQuestions.map((q) => `  - ${q}`));
  }
  return lines.join("\n");
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } catch {
    return false; // Ctrl+D / Ctrl+C at the prompt means "no"
  } finally {
    rl.close();
  }
}

program.parseAsync(process.argv).catch((err: Error) => {
  // Last-resort safety net: any error that isn't already handled with a clean
  // message (missing config, a failed tracker call, a bad spec file, etc.)
  // lands here instead of printing a raw Node stack trace.
  console.error(`agentflow: ${err.message ?? err}`);
  process.exitCode = 1;
});
