import type { AgentFlowConfig } from "../config.js";
import type { TrackerAdapter } from "./types.js";
import { GitHubAdapter } from "./github.js";
import { AzureDevOpsAdapter } from "./azure-devops.js";
import { JiraAdapter } from "./jira.js";
import { LinearAdapter } from "./linear.js";

/**
 * The only place that knows every tracker AgentFlow ships with. Adding a new one
 * (e.g. Trello, GitLab Issues, a homegrown tracker) means writing one file that
 * implements TrackerAdapter (see src/trackers/types.ts) and adding one case here —
 * nothing in the CLI, the proof runner, or the SKILL.md needs to change.
 */
export function buildTracker(config: AgentFlowConfig): TrackerAdapter {
  switch (config.tracker) {
    case "github":
      return new GitHubAdapter(requireField(config, "repo"));
    case "azure-devops":
      return new AzureDevOpsAdapter({
        organization: requireField(config, "organization"),
        project: requireField(config, "project"),
        resourceId: config.trackerConfig.resourceId,
      });
    case "jira":
      return new JiraAdapter({
        baseUrl: requireField(config, "baseUrl"),
        projectKey: requireField(config, "projectKey"),
        inProgressTransition: config.trackerConfig.inProgressTransition,
        doneTransition: config.trackerConfig.doneTransition,
      });
    case "linear":
      return new LinearAdapter({ teamId: requireField(config, "teamId") });
    default:
      throw new Error(
        `Unknown tracker "${config.tracker}". Built-in options: github, jira, linear, azure-devops. ` +
          `To add another, implement TrackerAdapter in src/trackers/<name>.ts and register it in ` +
          `src/trackers/registry.ts — see docs/tracker-adapters.md.`,
      );
  }
}

function requireField(config: AgentFlowConfig, key: string): string {
  const value = config.trackerConfig[key];
  if (!value) {
    throw new Error(`trackerConfig.${key} is required in agentflow.config.json for tracker "${config.tracker}".`);
  }
  return value;
}
