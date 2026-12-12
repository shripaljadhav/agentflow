import { existsSync, readFileSync } from "node:fs";
import type { Platform } from "../proof/platforms.js";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentFlowConfig, AgentPreset, AutopilotLevel, ProjectCheck } from "../config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATES_ROOT = path.resolve(__dirname, "..", "..", "templates");

const TRACKER_LABELS: Record<string, string> = {
  github: "GitHub Issues",
  jira: "Jira",
  linear: "Linear",
  "azure-devops": "Azure DevOps Boards",
};

export interface InitOptions {
  projectName: string;
  projectRoot: string;
  tracker: string;
  trackerConfig: Record<string, string>;
  appUrl?: string;
  devStackCommand?: string;
  withAutoTrigger?: boolean;
  baseBranch?: string;
  /** Platforms the product supports, e.g. ["web-desktop", "web-mobile"]. */
  platforms?: Platform[];
  /** Also write a GitHub Actions workflow that runs `agentflow gate` on every pull request. */
  withGateCi?: boolean;
  /** Set up the autopilot: its config, runbook, and (GitHub) workflow and issue forms. */
  withAutopilot?: boolean;
  autopilotLevel?: AutopilotLevel;
  agentPreset?: AgentPreset;
  /** AI coding tools to write a pointer file for, so each one loads AGENTS.md. */
  agents?: AgentTool[];
}

/**
 * AGENTS.md is the one rulebook. Tools that don't read it on their own get a
 * small file in the place they do look, pointing at (or importing) it.
 */
export const AGENT_TOOLS = {
  cursor: { file: ".cursor/rules/agentflow.mdc", template: "cursor.mdc.tmpl", label: "Cursor" },
  claude: { file: "CLAUDE.md", template: "CLAUDE.md.tmpl", label: "Claude Code" },
  copilot: { file: ".github/copilot-instructions.md", template: "copilot-instructions.md.tmpl", label: "GitHub Copilot" },
  gemini: { file: "GEMINI.md", template: "GEMINI.md.tmpl", label: "Gemini CLI" },
} as const;
export type AgentTool = keyof typeof AGENT_TOOLS;

export function parseAgentTools(list: string): AgentTool[] {
  const names = list.split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (names.includes("all")) return Object.keys(AGENT_TOOLS) as AgentTool[];
  for (const n of names) {
    if (!(n in AGENT_TOOLS)) {
      throw new Error(`--agents: unknown tool "${n}". Supported: ${Object.keys(AGENT_TOOLS).join(", ")}, or all.`);
    }
  }
  return [...new Set(names)] as AgentTool[];
}

/**
 * Finds the checks an existing project already has (tests, type checks,
 * linters), so `agentflow gate` runs them from day one. Only commands that are
 * clearly defined in the project are picked up; nothing is guessed.
 */
export function detectChecks(root: string): ProjectCheck[] {
  const checks: ProjectCheck[] = [];
  const pkgPath = path.join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const scripts: Record<string, string> = JSON.parse(readFileSync(pkgPath, "utf-8")).scripts ?? {};
      const pm = existsSync(path.join(root, "pnpm-lock.yaml")) ? "pnpm" : existsSync(path.join(root, "yarn.lock")) ? "yarn" : "npm";
      const run = (s: string) => (pm === "npm" ? (s === "test" ? "npm test" : `npm run ${s}`) : `${pm} ${s}`);
      for (const [script, name] of [["typecheck", "Type check"], ["lint", "Lint"], ["test", "Tests"]] as const) {
        const cmd = scripts[script];
        if (cmd && !/no test specified/.test(cmd)) checks.push({ name, run: run(script) });
      }
    } catch {
      /* unreadable package.json: detect nothing */
    }
  }
  if (existsSync(path.join(root, "go.mod"))) checks.push({ name: "Go tests", run: "go test ./..." });
  if (existsSync(path.join(root, "Cargo.toml"))) checks.push({ name: "Rust tests", run: "cargo test" });
  if (["pytest.ini", "conftest.py", "tox.ini"].some((f) => existsSync(path.join(root, f))) ||
      (existsSync(path.join(root, "pyproject.toml")) && /pytest/.test(readFileSync(path.join(root, "pyproject.toml"), "utf-8")))) {
    checks.push({ name: "Python tests", run: "pytest" });
  }
  return checks;
}

function render(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => vars[key] ?? `{{${key}}}`);
}

async function writeIfAbsent(filePath: string, content: string, created: string[], skipped: string[]) {
  if (existsSync(filePath)) {
    skipped.push(filePath);
    return;
  }
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
  created.push(filePath);
}

export async function scaffoldProject(
  opts: InitOptions,
): Promise<{ created: string[]; skipped: string[]; notes: string[] }> {
  const created: string[] = [];
  const skipped: string[] = [];
  const notes: string[] = [];
  const evidenceDir = "docs/evidence";
  const trackerLabel = TRACKER_LABELS[opts.tracker] ?? opts.tracker;

  const vars: Record<string, string> = {
    PROJECT_NAME: opts.projectName,
    TRACKER_NAME: opts.tracker,
    TRACKER_LABEL: trackerLabel,
    EVIDENCE_DIR: evidenceDir,
    APP_URL: opts.appUrl ?? "http://127.0.0.1:3000",
    DEV_STACK_HINT: opts.devStackCommand
      ? `Boot it with: \`${opts.devStackCommand}\``
      : "Boot your dev stack however this project normally does, then note that command in docs/agents/proof.md for the next person.",
    DEV_STACK_COMMAND: opts.devStackCommand ?? "npm run dev",
    BASE_BRANCH: opts.baseBranch ?? "main",
  };

  const agentsMd = render(readFileSync(path.join(TEMPLATES_ROOT, "AGENTS.md.tmpl"), "utf-8"), vars);
  await writeIfAbsent(path.join(opts.projectRoot, "AGENTS.md"), agentsMd, created, skipped);

  for (const tool of opts.agents ?? []) {
    const { file, template, label } = AGENT_TOOLS[tool];
    const target = path.join(opts.projectRoot, file);
    const before = skipped.length;
    const rendered = render(readFileSync(path.join(TEMPLATES_ROOT, "agents", template), "utf-8"), vars);
    await writeIfAbsent(target, rendered, created, skipped);
    if (skipped.length > before && !readFileSync(target, "utf-8").includes("AGENTS.md")) {
      notes.push(`${file} already exists, so ${label} won't see AgentFlow's rules yet. Add a line pointing it at AGENTS.md` +
        (tool === "claude" || tool === "gemini" ? ` (the line \`@AGENTS.md\` imports it).` : "."));
    }
  }

  const contextMd = render(readFileSync(path.join(TEMPLATES_ROOT, "CONTEXT.md.tmpl"), "utf-8"), vars);
  await writeIfAbsent(path.join(opts.projectRoot, "CONTEXT.md"), contextMd, created, skipped);

  const adrTemplate = render(
    readFileSync(path.join(TEMPLATES_ROOT, "ADR-template.md"), "utf-8"),
    { NUMBER: "0000", TITLE: "Template — copy this file to write a new ADR" },
  );
  await writeIfAbsent(path.join(opts.projectRoot, "docs", "adr", "0000-template.md"), adrTemplate, created, skipped);

  for (const name of ["issue-tracker.md", "triage-labels.md", "domain.md", "proof.md"]) {
    const rendered = render(readFileSync(path.join(TEMPLATES_ROOT, "docs", "agents", `${name}.tmpl`), "utf-8"), vars);
    await writeIfAbsent(path.join(opts.projectRoot, "docs", "agents", name), rendered, created, skipped);
  }

  for (const name of ["product-brief.md", "architecture.md", "idea-to-production.md"]) {
    const rendered = render(readFileSync(path.join(TEMPLATES_ROOT, "docs", `${name}.tmpl`), "utf-8"), vars);
    await writeIfAbsent(path.join(opts.projectRoot, "docs", name), rendered, created, skipped);
  }

  const config: AgentFlowConfig = {
    tracker: opts.tracker,
    trackerConfig: opts.trackerConfig,
    devStackCommand: opts.devStackCommand,
    appUrl: opts.appUrl,
    evidenceDir,
    ...(opts.platforms?.length ? { platforms: opts.platforms } : {}),
  };
  const checks = detectChecks(opts.projectRoot);
  if (checks.length) config.checks = checks;
  if (opts.withAutopilot) {
    config.autopilot = {
      level: opts.autopilotLevel ?? "assist",
      agent: { preset: opts.agentPreset ?? "claude", timeoutMinutes: 60 },
      maxAttempts: 2,
      humanReviewPaths: ["**/auth/**", "**/payments/**", "**/migrations/**", ".github/**"],
    };
  }
  await writeIfAbsent(
    path.join(opts.projectRoot, "agentflow.config.json"),
    JSON.stringify(config, null, 2) + "\n",
    created,
    skipped,
  );

  await mkdir(path.join(opts.projectRoot, evidenceDir), { recursive: true });

  if (opts.withAutopilot) {
    const runbook = render(readFileSync(path.join(TEMPLATES_ROOT, "docs", "runbooks", "autopilot.md.tmpl"), "utf-8"), vars);
    await writeIfAbsent(path.join(opts.projectRoot, "docs", "runbooks", "autopilot.md"), runbook, created, skipped);
    if (opts.tracker === "github") {
      const wf = render(readFileSync(path.join(TEMPLATES_ROOT, "github", "agentflow-autopilot.yml.tmpl"), "utf-8"), vars);
      await writeIfAbsent(path.join(opts.projectRoot, ".github", "workflows", "agentflow-autopilot.yml"), wf, created, skipped);
      for (const form of ["bug.yml", "feature.yml"]) {
        const body = readFileSync(path.join(TEMPLATES_ROOT, "github", "ISSUE_TEMPLATE", `${form}.tmpl`), "utf-8");
        await writeIfAbsent(path.join(opts.projectRoot, ".github", "ISSUE_TEMPLATE", form), body, created, skipped);
      }
    } else {
      notes.push(`The autopilot's ready-made workflow is for GitHub Actions. With ${opts.tracker}, run "agentflow autopilot --watch" on a server or on a schedule in your CI (see docs/runbooks/autopilot.md), and have new tickets labelled needs-triage.`);
    }
  }

  if (opts.withGateCi || opts.withAutoTrigger || (opts.withAutopilot && opts.tracker === "github")) {
    const gateWorkflow = render(readFileSync(path.join(TEMPLATES_ROOT, "github", "agentflow-gate.yml.tmpl"), "utf-8"), vars);
    await writeIfAbsent(path.join(opts.projectRoot, ".github", "workflows", "agentflow-gate.yml"), gateWorkflow, created, skipped);
  }

  if (opts.withAutoTrigger) {
    if (opts.tracker !== "github") {
      throw new Error(
        `--with-auto-trigger only has a GitHub Actions implementation right now (tracker is "${opts.tracker}"). ` +
          `Scaffold without it, or add a workflow for your CI system by hand.`,
      );
    }
    const workflow = render(readFileSync(path.join(TEMPLATES_ROOT, "github", "agentflow-auto.yml.tmpl"), "utf-8"), vars);
    await writeIfAbsent(path.join(opts.projectRoot, ".github", "workflows", "agentflow-auto.yml"), workflow, created, skipped);

    const runbook = render(readFileSync(path.join(TEMPLATES_ROOT, "docs", "runbooks", "auto-trigger.md.tmpl"), "utf-8"), vars);
    await writeIfAbsent(path.join(opts.projectRoot, "docs", "runbooks", "auto-trigger.md"), runbook, created, skipped);
  }

  return { created, skipped, notes };
}
