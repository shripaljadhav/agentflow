import type { TrackerAdapter } from "../trackers/types.js";
import type { PlanSpec } from "./schema.js";
import { flattenPlan } from "./schema.js";
import { loadPlanState } from "./state.js";

export interface NodeStatus {
  id: string;
  kind: "epic" | "feature" | "story";
  title: string;
  depth: number;
  /** undefined means this node hasn't been created on the tracker yet. */
  trackerId?: string;
  url?: string;
  liveState?: string; // whatever the tracker reports (OPEN/CLOSED, New/Active/Resolved, etc.)
  done: boolean;
  blockedBy: string[]; // local ids of dependencies that aren't done yet
}

export interface PlanStatusReport {
  nodes: NodeStatus[];
  totals: { stories: number; created: number; done: number; pendingCreation: number };
}

const DEPTH: Record<"epic" | "feature" | "story", number> = { epic: 0, feature: 1, story: 2 };
const DONE_PATTERN = /closed|resolved|done/i;

/**
 * The actual "resume" tool: run this in a brand-new session — after a crash,
 * an expired token, or just the next morning — and see exactly what's been
 * created, what's done, what's in flight, and what's still blocked, without
 * having to reconstruct any of that from memory or from scrolling a tracker.
 */
export async function planStatus(plan: PlanSpec, tracker: TrackerAdapter, statePath: string): Promise<PlanStatusReport> {
  const state = loadPlanState(statePath);
  const nodes = flattenPlan(plan);

  // Pass 1: look up every created node's live state on the real tracker.
  const liveStateById = new Map<string, string | undefined>();
  for (const node of nodes) {
    const created = state.nodes[node.id];
    if (!created) continue;
    try {
      liveStateById.set(node.id, (await tracker.getTicket(created.trackerId)).state);
    } catch {
      liveStateById.set(node.id, "unknown (tracker lookup failed)");
    }
  }

  // Pass 2: now that every live state is known, work out what's actually blocked.
  const statuses: NodeStatus[] = nodes.map((node) => {
    const created = state.nodes[node.id];
    const liveState = liveStateById.get(node.id);
    const done = Boolean(liveState && DONE_PATTERN.test(liveState));
    const blockedBy = node.dependsOn.filter((dep) => {
      const depLiveState = liveStateById.get(dep);
      return !depLiveState || !DONE_PATTERN.test(depLiveState);
    });
    return {
      id: node.id,
      kind: node.kind,
      title: node.title,
      depth: DEPTH[node.kind],
      trackerId: created?.trackerId,
      url: created?.url,
      liveState,
      done,
      blockedBy,
    };
  });

  const stories = statuses.filter((s) => s.kind === "story");
  const totals = {
    stories: stories.length,
    created: stories.filter((s) => s.trackerId).length,
    done: stories.filter((s) => s.done).length,
    pendingCreation: stories.filter((s) => !s.trackerId).length,
  };

  return { nodes: statuses, totals };
}

export function renderPlanStatus(report: PlanStatusReport): string {
  const lines: string[] = [];
  for (const node of report.nodes) {
    const indent = "  ".repeat(node.depth);
    const ref = node.trackerId ? `#${node.trackerId}` : "(not created yet)";
    const state = node.liveState ? ` — ${node.liveState}` : "";
    const blocked = node.blockedBy.length ? ` [blocked by: ${node.blockedBy.join(", ")}]` : "";
    lines.push(`${indent}[${node.kind}] ${node.id} ${ref} ${node.title}${state}${blocked}`);
  }
  lines.push("");
  lines.push(
    `${report.totals.done}/${report.totals.stories} stories done, ` +
      `${report.totals.created}/${report.totals.stories} created, ` +
      `${report.totals.pendingCreation} not yet created.`,
  );
  if (report.totals.pendingCreation > 0) {
    lines.push(`Run "agentflow plan seed" again against the same plan file to create the rest — already-created tickets are skipped automatically.`);
  }
  return lines.join("\n");
}
