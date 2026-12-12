import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { assertPlatforms, type Platform } from "./proof/platforms.js";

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
  /**
   * Platforms the product supports, e.g. ["web-desktop", "web-mobile"]. A ticket
   * can only be resolved with a verified proof on each one it affects. Leave out
   * to keep the old behaviour: one desktop proof is enough.
   */
  platforms?: Platform[];
  /**
   * The project's own checks, run by `agentflow gate` before anything can be
   * resolved: unit tests, type checks, linters. Each must exit 0.
   * e.g. [{ "name": "Unit tests", "run": "npm test" }]
   */
  checks?: ProjectCheck[];
  /** Labels (or tracker item types) that mark a ticket as a bug. Default: bug, defect. */
  bugLabels?: string[];
  gate?: {
    /** Require a passing `agentflow gate` on the current code to resolve a ticket. Default true. */
    required?: boolean;
    /** Times to re-run a failed regression spec before calling it a failure. Default 1. */
    retries?: number;
    /** Seconds to wait for the dev stack to come up when the gate boots it. Default 120. */
    bootTimeoutSeconds?: number;
  };
}

export interface ProjectCheck {
  name: string;
  /** Shell command, run from the project root. */
  run: string;
  /** Default 1200 (20 minutes). */
  timeoutSeconds?: number;
}

export const DEFAULT_BUG_LABELS = ["bug", "defect"];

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
  if (parsed.platforms !== undefined) assertPlatforms(parsed.platforms, `${DEFAULT_CONFIG_FILENAME} "platforms"`);
  if (parsed.checks !== undefined) {
    if (!Array.isArray(parsed.checks)) throw new Error(`${DEFAULT_CONFIG_FILENAME} "checks" must be a list of { "name", "run" }.`);
    for (const [i, c] of parsed.checks.entries()) {
      if (!c || typeof c.name !== "string" || typeof c.run !== "string" || !c.run.trim()) {
        throw new Error(`${DEFAULT_CONFIG_FILENAME} "checks[${i}]" needs a "name" and a "run" command.`);
      }
    }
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
