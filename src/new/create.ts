import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import yaml from "js-yaml";
import type { AgentPreset, AutopilotLevel } from "../config.js";
import { generateFromIdea, type IdeaResult } from "../idea/generate.js";
import { writeIdeaOutputs } from "../idea/write.js";
import { scaffoldProject, type AgentTool } from "../init/scaffold.js";
import type { Platform } from "../proof/platforms.js";
import { addFoundationStory } from "./foundation.js";

export interface NewProjectOptions {
  idea: string;
  dir: string;
  projectName?: string;
  tracker: string;
  trackerConfig: Record<string, string>;
  platforms?: Platform[];
  agents?: AgentTool[];
  level?: AutopilotLevel;
  agentPreset?: AgentPreset;
  appUrl?: string;
  baseBranch?: string;
  model?: string;
  onProgress?: (m: string) => void;
  /** For tests: skip the Claude call and use this result. */
  generated?: IdeaResult;
}

export interface NewProjectResult {
  root: string;
  result: IdeaResult;
  planPath: string;
  created: string[];
  notes: string[];
}

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/**
 * Idea to a ready-to-build project in one step: a git repository with
 * AgentFlow set up (rulebook, gate, autopilot), the brief, architecture,
 * ADRs and plan written from the idea, and a foundation story first so the
 * app exists before anything needs proving. Seeding tickets is left to the
 * caller, which asks first.
 */
export async function createProject(opts: NewProjectOptions): Promise<NewProjectResult> {
  const root = path.resolve(opts.dir);
  await mkdir(root, { recursive: true });
  const meaningful = existsSync(root) ? readdirSync(root).filter((f) => ![".git", ".DS_Store"].includes(f)) : [];
  if (meaningful.length) {
    throw new Error(`${root} isn't empty (${meaningful.slice(0, 4).join(", ")}${meaningful.length > 4 ? "…" : ""}). "agentflow new" starts a project from nothing; for an existing project use "agentflow init" and "agentflow idea".`);
  }

  const appUrl = opts.appUrl ?? "127.0.0.1:3000";
  opts.onProgress?.("Writing the brief, architecture and plan with Claude (a few minutes)…");
  const generated = opts.generated ?? (await generateFromIdea(opts.idea, { model: opts.model, onProgress: opts.onProgress }));
  const result: IdeaResult = {
    ...generated,
    plan: { ...addFoundationStory(generated.plan, generated.productName, `http://${appUrl.replace(/^https?:\/\//, "")}`), platforms: generated.plan.platforms },
  };
  const platforms = opts.platforms ?? result.platforms;

  if (!existsSync(path.join(root, ".git"))) git(root, ["init", "-q", "-b", opts.baseBranch ?? "main"]);
  writeFileSync(path.join(root, ".gitignore"), "node_modules/\n.agentflow-sessions/\n.env\n.env.*\n");

  const { created, notes } = await scaffoldProject({
    projectName: opts.projectName ?? result.productName,
    projectRoot: root,
    tracker: opts.tracker,
    trackerConfig: opts.trackerConfig,
    appUrl,
    baseBranch: opts.baseBranch ?? "main",
    platforms,
    agents: opts.agents,
    withAutopilot: true,
    autopilotLevel: opts.level ?? "assist",
    agentPreset: opts.agentPreset,
  });

  const { planPath } = await writeIdeaOutputs(result, opts.idea, root);
  // writeIdeaOutputs keeps the generated platforms; make sure the plan carries the ones in force.
  const plan = yaml.load(readFileSync(planPath, "utf-8")) as Record<string, unknown>;
  plan.platforms = platforms;
  writeFileSync(planPath, yaml.dump(plan, { lineWidth: 100, noRefs: true }));

  git(root, ["add", "-A"]);
  git(root, ["-c", "user.name=AgentFlow", "-c", "user.email=agentflow@localhost", "commit", "-q", "-m", `Start ${result.productName} with AgentFlow`]);
  return { root, result, planPath, created, notes };
}
