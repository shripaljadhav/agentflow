import type { PlanSpec, StorySpec } from "../plan/schema.js";

export const FOUNDATION_STORY_ID = "S0.1.1";

/**
 * A brand-new project has no code, so nothing can be proven until the app
 * exists. This puts one story first in the plan: a running, tested skeleton
 * with its dev and test commands recorded in agentflow.config.json, so the
 * proof runs and the gate work for every story after it. Every story that
 * didn't already depend on something now depends on it.
 */
export function addFoundationStory(plan: PlanSpec, productName: string, appUrl: string): PlanSpec {
  const ids = new Set(plan.epics.flatMap((e) => [e.id, ...e.features.flatMap((f) => [f.id, ...f.stories.map((s) => s.id)])]));
  if (ids.has("E0") || ids.has("F0.1") || ids.has(FOUNDATION_STORY_ID)) return plan;

  const story: StorySpec = {
    id: FOUNDATION_STORY_ID,
    title: "Project skeleton: the app runs, is tested, and is checked on every change",
    context:
      "First story of a new project: everything after it needs a running app to prove against. Use the stack in docs/architecture.md. Keep it minimal: no product features beyond the home page.",
    userStory: `As the team building ${productName}, I want a running, tested skeleton so every later story can be built and proven the same way.`,
    requirements: [
      `Set "devStackCommand" in agentflow.config.json to the one command that starts the app locally, and "appUrl" to where it answers (${appUrl} unless the stack needs otherwise).`,
      `Add a unit test setup with at least one passing test, and list its command in "checks" in agentflow.config.json (add type checking and linting there too if the stack has them).`,
      "Document how to run, test and build the app in the README.",
    ],
    acceptanceCriteria: [
      `Given a fresh clone with dependencies installed, when the devStackCommand from agentflow.config.json runs, then the app answers at its appUrl.`,
      `Given the app is running, when someone opens the home page, then they see the product name "${productName}".`,
      `Given the project, when every command in "checks" in agentflow.config.json runs, then each one passes.`,
    ],
  };
  const rest = plan.epics.map((e) => ({
    ...e,
    features: e.features.map((f) => ({
      ...f,
      stories: f.stories.map((s) => (s.dependsOn?.length ? s : { ...s, dependsOn: [FOUNDATION_STORY_ID] })),
    })),
  }));
  return {
    ...plan,
    epics: [
      { id: "E0", title: "Foundation", description: "What every other story builds on.", features: [{ id: "F0.1", title: "Project skeleton", stories: [story] }] },
      ...rest,
    ],
  };
}
