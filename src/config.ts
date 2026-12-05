import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

/**
 * Per-project configuration, read from `agentflow.config.json` at the target
 * project's root. AgentFlow itself ships with no tracker/project baked in —
 * every target repo gets its own config file (written by `agentflow init`).
 */
export interface AgentFlowConfig {
  /** Which tracker adapter to use: "github" | "jira" | "linear" | "azure-devops". */
  tracker: string;
  /** Tracker-specific connection details (repo slug, project key, org URL, etc.). */
  trackerConfig: Record<string, string>;
  /** Command that boots the whole dev stack for one-command local runs (Tier 2). */
  devStackCommand?: string;
  /** Host:port (or just port) the booted app's UI will be reachable on. */
  appUrl?: string;
  /** Where proof acceptance YAML specs live, relative to the project root. */
  evidenceDir?: string;
}

const DEFAULT_CONFIG_FILENAME = "agentflow.config.json";

export function loadConfig(projectRoot = process.cwd()): AgentFlowConfig {
  const configPath = path.join(projectRoot, DEFAULT_CONFIG_FILENAME);
  if (!existsSync(configPath)) {
    throw new Error(
      `No ${DEFAULT_CONFIG_FILENAME} found in ${projectRoot}. Run "agentflow init" first.`,
    );
  }
  const raw = readFileSync(configPath, "utf-8");
  const parsed = JSON.parse(raw) as AgentFlowConfig;
  if (!parsed.tracker) {
    throw new Error(`${DEFAULT_CONFIG_FILENAME} is missing the required "tracker" field.`);
  }
  return {
    evidenceDir: "docs/evidence",
    ...parsed,
  };
}

export function configPath(projectRoot = process.cwd()): string {
  return path.join(projectRoot, DEFAULT_CONFIG_FILENAME);
}

/** Where proof session directories (video/trace/screenshots/verdict.json) live, always at the project root regardless of evidenceDir. */
export function sessionsDir(projectRoot = process.cwd()): string {
  return path.join(projectRoot, ".agentflow-sessions");
}
