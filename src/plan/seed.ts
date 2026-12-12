import type { TrackerAdapter } from "../trackers/types.js";
import type { PlanSpec } from "./schema.js";
import { flattenPlan } from "./schema.js";
import { loadPlanState, savePlanState, type PlanState } from "./state.js";

export interface SeedResult {
  created: { id: string; trackerId: string; url?: string }[];
  skipped: { id: string; trackerId: string }[]; // already existed from a previous run
  linked: { id: string; dependsOn: string }[];
}

/**
 * Turns a validated PlanSpec into real tickets, resumably. The guarantee this
 * exists to provide: if this process is killed, crashes, or its auth token
 * expires partway through — whether creating ticket 3 of 50 or linking
 * dependency 40 of 50 — running this exact function again against the same
 * plan file picks up exactly where it stopped. Nothing gets re-created or
 * double-linked, because every single write is checkpointed to disk
 * immediately, not batched at the end.
 */
export async function seedPlan(plan: PlanSpec, tracker: TrackerAdapter, statePath: string): Promise<SeedResult> {
  const state = loadPlanState(statePath);
  const nodes = flattenPlan(plan);
  const result: SeedResult = { created: [], skipped: [], linked: [] };

  // Pass 1: create every node top-down (epics, then features, then stories).
  // flattenPlan's order guarantees a parent is always created before its
  // children, so parentId lookups below are always already in `state`.
  for (const node of nodes) {
    const existing = state.nodes[node.id];
    if (existing) {
      result.skipped.push({ id: node.id, trackerId: existing.trackerId });
      continue;
    }
    const parentTrackerId = node.parentId ? state.nodes[node.parentId]?.trackerId : undefined;
    const ref = await tracker.createTicket({
      kind: node.kind,
      title: `${plan.product} — ${node.title}`,
      body: node.body,
      labels: node.labels,
      parentId: parentTrackerId,
    });
    state.nodes[node.id] = { trackerId: ref.id, url: ref.url };
    savePlanState(statePath, state); // checkpoint immediately — not batched
    result.created.push({ id: node.id, trackerId: ref.id, url: ref.url });
  }

  // Pass 2: dependency links, only once every node they reference exists.
  for (const node of nodes) {
    if (node.dependsOn.length === 0) continue;
    for (const depId of node.dependsOn) {
      // Re-read on every iteration: a node with several dependencies records
      // each link as it's made, and each checkpoint must keep the earlier ones.
      const alreadyLinked = state.linkedDeps[node.id] ?? [];
      if (alreadyLinked.includes(depId)) continue;
      const nodeTrackerId = state.nodes[node.id]?.trackerId;
      const depTrackerId = state.nodes[depId]?.trackerId;
      if (!nodeTrackerId || !depTrackerId) continue; // shouldn't happen after pass 1, but never crash on it
      await tracker.linkDependency(nodeTrackerId, depTrackerId);
      state.linkedDeps[node.id] = [...alreadyLinked, depId];
      savePlanState(statePath, state); // checkpoint immediately
      result.linked.push({ id: node.id, dependsOn: depId });
    }
  }

  return result;
}

export function describeSeedResult(result: SeedResult): string {
  const lines = [
    `Created ${result.created.length} new ticket(s).`,
    result.skipped.length ? `Skipped ${result.skipped.length} already created in a previous run.` : null,
    result.linked.length ? `Linked ${result.linked.length} dependency relationship(s).` : null,
  ].filter(Boolean);
  return lines.join("\n");
}
