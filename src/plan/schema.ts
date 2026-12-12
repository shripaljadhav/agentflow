import { assertPlatforms, type Platform } from "../proof/platforms.js";

/**
 * The structured breakdown a natural-language product idea turns into before
 * any real tickets get created. Three fixed levels — Epic → Feature → Story —
 * mirroring the hierarchy convention AgentFlow was originally modeled on
 * (and a shape every one of the four built-in trackers can represent, even
 * where it isn't a perfect native fit — see docs/idea-to-production.md).
 *
 * This file is the schema only. Nothing here talks to a tracker or writes to
 * disk — see src/plan/state.ts (checkpointing) and src/plan/seed.ts (the
 * engine that actually creates tickets from a validated PlanSpec).
 */

export interface StorySpec {
  /** Unique within the whole plan, e.g. "S1.1.1". Stable — never renumber once seeded. */
  id: string;
  title: string;
  /** Context, constraints, who's involved — prose, becomes most of the ticket body. */
  context?: string;
  /** "As a … I want … so that …" */
  userStory?: string;
  requirements?: string[];
  businessRules?: string[];
  /** Given/when/then lines. Required — an unspecified story can't be ready-for-agent. */
  acceptanceCriteria: string[];
  /** Other story/feature/epic ids elsewhere in this plan that must exist first. */
  dependsOn?: string[];
  /** Defaults to true. Set false for a story that still needs human triage before an agent touches it. */
  readyForAgent?: boolean;
  /**
   * Platforms this story must be proven on before its ticket can be resolved,
   * e.g. ["web-mobile"]. Leave out for every platform in agentflow.config.json.
   */
  platforms?: Platform[];
}

export interface FeatureSpec {
  id: string;
  title: string;
  description?: string;
  stories: StorySpec[];
}

export interface EpicSpec {
  id: string;
  title: string;
  description?: string;
  features: FeatureSpec[];
}

export interface PlanSpec {
  /** Platforms the product supports. `agentflow idea` copies these into agentflow.config.json. */
  platforms?: Platform[];
  /** Product name, used in generated ticket titles/bodies. */
  product: string;
  /** One-paragraph summary of what's being built and for whom. */
  summary?: string;
  epics: EpicSpec[];
}

/** Flattened view of every node in a plan, in creation order (epics, then their features, then their stories). */
export interface PlanNode {
  id: string;
  kind: "epic" | "feature" | "story";
  title: string;
  body: string;
  labels: string[];
  parentId?: string; // local id of the containing feature/epic, if any
  dependsOn: string[]; // local ids
}

export function assertValidPlan(raw: unknown): PlanSpec {
  const plan = raw as Partial<PlanSpec>;
  if (!plan || typeof plan !== "object") throw new Error("Plan must be a YAML object.");
  if (!plan.product) throw new Error('Plan is missing "product".');
  if (!Array.isArray(plan.epics) || plan.epics.length === 0) {
    throw new Error('Plan must have a non-empty "epics" array.');
  }

  const seen = new Set<string>();
  for (const epic of plan.epics) {
    checkId(epic.id, seen, "epic");
    if (!Array.isArray(epic.features) || epic.features.length === 0) {
      throw new Error(`Epic "${epic.id}" must have a non-empty "features" array.`);
    }
    for (const feature of epic.features) {
      checkId(feature.id, seen, "feature");
      if (!Array.isArray(feature.stories) || feature.stories.length === 0) {
        throw new Error(`Feature "${feature.id}" must have a non-empty "stories" array.`);
      }
      for (const story of feature.stories) {
        checkId(story.id, seen, "story");
        if (story.platforms !== undefined) assertPlatforms(story.platforms, `Story "${story.id}" platforms`);
        if (!Array.isArray(story.acceptanceCriteria) || story.acceptanceCriteria.length === 0) {
          throw new Error(`Story "${story.id}" must have non-empty "acceptanceCriteria".`);
        }
      }
    }
  }

  // Second pass: every dependsOn must reference a real id in this same plan.
  for (const epic of plan.epics) {
    for (const feature of epic.features) {
      for (const story of feature.stories) {
        for (const dep of story.dependsOn ?? []) {
          if (!seen.has(dep)) {
            throw new Error(`Story "${story.id}" depends on "${dep}", which isn't defined anywhere in this plan.`);
          }
        }
      }
    }
  }

  if (plan.platforms !== undefined) assertPlatforms(plan.platforms, 'Plan "platforms"');
  return plan as PlanSpec;
}

function checkId(id: string | undefined, seen: Set<string>, kind: string): void {
  if (!id) throw new Error(`Every ${kind} needs an "id".`);
  if (seen.has(id)) throw new Error(`Duplicate id "${id}" — ids must be unique across the whole plan.`);
  seen.add(id);
}

/** Walks a validated plan top-down into a flat, ordered list of creation-ready nodes. */
export function flattenPlan(plan: PlanSpec): PlanNode[] {
  const nodes: PlanNode[] = [];
  for (const epic of plan.epics) {
    nodes.push({
      id: epic.id,
      kind: "epic",
      title: epic.title,
      body: epic.description ?? "",
      labels: ["type:epic"],
      dependsOn: [],
    });
    for (const feature of epic.features) {
      nodes.push({
        id: feature.id,
        kind: "feature",
        title: feature.title,
        body: feature.description ?? "",
        labels: ["type:feature"],
        parentId: epic.id,
        dependsOn: [],
      });
      for (const story of feature.stories) {
        nodes.push({
          id: story.id,
          kind: "story",
          title: story.title,
          body: renderStoryBody(story),
          labels: ["type:story", ...(story.readyForAgent === false ? [] : ["ready-for-agent"])],
          parentId: feature.id,
          dependsOn: story.dependsOn ?? [],
        });
      }
    }
  }
  return nodes;
}

export function renderStoryBody(story: StorySpec): string {
  const sections: string[] = [];
  if (story.context) sections.push(`## Context\n\n${story.context}`);
  if (story.userStory) sections.push(`## User story\n\n${story.userStory}`);
  if (story.requirements?.length) {
    sections.push(`## Requirements\n\n${story.requirements.map((r, i) => `${i + 1}. ${r}`).join("\n")}`);
  }
  if (story.businessRules?.length) {
    sections.push(`## Business rules and validation\n\n${story.businessRules.map((r) => `- ${r}`).join("\n")}`);
  }
  sections.push(`## Acceptance criteria\n\n${story.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`);
  if (story.platforms?.length) {
    // `agentflow ticket resolve` reads this exact line to know which platforms need proof.
    sections.push(`## Platforms\n\nProve on: ${story.platforms.join(", ")}`);
  }
  if (story.dependsOn?.length) {
    sections.push(`## Dependencies\n\nDepends on: ${story.dependsOn.join(", ")}`);
  }
  return sections.join("\n\n");
}
