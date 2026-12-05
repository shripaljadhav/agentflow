import { existsSync, readFileSync, writeFileSync } from "node:fs";

/**
 * The checkpoint that makes `agentflow plan seed` resumable across a crashed
 * process, a killed session, or an expired auth token. Written to disk after
 * EVERY single ticket creation and dependency link — never batched — so a
 * process that dies mid-run leaves a checkpoint reflecting exactly what was
 * actually created, and re-running the same command picks up from there
 * instead of duplicating anything.
 */
export interface PlanState {
  /** local plan-node id -> the ticket actually created for it. */
  nodes: Record<string, { trackerId: string; url?: string }>;
  /** local plan-node ids whose dependency links have already been applied. */
  linkedDeps: Record<string, string[]>;
}

export function loadPlanState(statePath: string): PlanState {
  if (!existsSync(statePath)) return { nodes: {}, linkedDeps: {} };
  const raw = JSON.parse(readFileSync(statePath, "utf-8"));
  return { nodes: raw.nodes ?? {}, linkedDeps: raw.linkedDeps ?? {} };
}

export function savePlanState(statePath: string, state: PlanState): void {
  writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
}

export function statePathFor(planFilePath: string): string {
  return `${planFilePath}.state.json`;
}
