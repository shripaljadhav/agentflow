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
  autopilot?: AutopilotConfig;
  /** Where releases go, in order: usually { "staging": ..., "production": ... }. */
  environments?: Record<string, Environment>;
  gate?: {
    /** Require a passing `agentflow gate` on the current code to resolve a ticket. Default true. */
    required?: boolean;
    /** Times to re-run a failed regression spec before calling it a failure. Default 1. */
    retries?: number;
    /** Seconds to wait for the dev stack to come up when the gate boots it. Default 120. */
    bootTimeoutSeconds?: number;
  };
}

export type AutopilotLevel = "assist" | "merge" | "full";

export interface AutopilotConfig {
  /**
   * How far it goes without a person:
   *  - assist: implements, proves and opens a pull request; a person merges (default)
   *  - merge:  also merges once every check passes, then closes the ticket
   *  - full:   also deploys (staging, then production) and closes the ticket only once it's live
   */
  level?: AutopilotLevel;
  /** The coding agent: a preset (claude, codex, cursor, gemini) or a full command. */
  agent?: { preset?: AgentPreset; command?: string; timeoutMinutes?: number };
  /** Tries per ticket before handing it to a person. Default 2. */
  maxAttempts?: number;
  /** Branch work starts from and merges into. Default: the repository's current branch. */
  baseBranch?: string;
  /** Only work on tickets planned in this sprint / cycle / iteration / milestone. */
  iteration?: string;
  /** Triage needs-triage tickets at the start of each cycle. Default true. */
  triage?: boolean;
  /**
   * Paths a person must review: a change touching any of them stops at a pull
   * request, whatever the level. Globs: "*" within a folder, "**" across folders.
   */
  humanReviewPaths?: string[];
}

export type AgentPreset = "claude" | "codex" | "cursor" | "gemini";

export interface Environment {
  /** Shell command that deploys the current commit (AGENTFLOW_COMMIT is set). */
  deploy: string;
  /** Where it's served once deployed. */
  url: string;
  /** Command that puts the previous release back (AGENTFLOW_PREVIOUS_COMMIT is set). */
  rollback?: string;
  /**
   * Which regression specs to replay there: "all" (default for staging) or
   * "smoke" (default for production: only specs with `smoke: true`, which must
   * be safe to run against real data).
   */
  specs?: "all" | "smoke";
  /** Seconds to wait for the url to answer after deploying. Default 300. */
  readyTimeoutSeconds?: number;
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
  const level = parsed.autopilot?.level;
  if (level !== undefined && !["assist", "merge", "full"].includes(level)) {
    throw new Error(`${DEFAULT_CONFIG_FILENAME} "autopilot.level" must be assist, merge or full (got "${level}").`);
  }
  const preset = parsed.autopilot?.agent?.preset;
  if (preset !== undefined && !["claude", "codex", "cursor", "gemini"].includes(preset)) {
    throw new Error(`${DEFAULT_CONFIG_FILENAME} "autopilot.agent.preset" must be claude, codex, cursor or gemini (got "${preset}").`);
  }
  for (const [name, env] of Object.entries(parsed.environments ?? {})) {
    if (!env || typeof env.deploy !== "string" || typeof env.url !== "string") {
      throw new Error(`${DEFAULT_CONFIG_FILENAME} "environments.${name}" needs "deploy" (a command) and "url".`);
    }
  }
  if (level === "full" && !Object.keys(parsed.environments ?? {}).length) {
    throw new Error(`${DEFAULT_CONFIG_FILENAME}: autopilot level "full" deploys, so it needs "environments" (e.g. staging and production).`);
  }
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
