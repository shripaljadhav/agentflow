import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { assertValidPlan, flattenPlan } from "../plan/schema.js";
import { loadPlanState, statePathFor } from "../plan/state.js";
import type { Ticket, TrackerAdapter } from "../trackers/types.js";

export const DONE_STATE = /closed|resolved|done|completed/i;

export interface QueueEntry {
  ticket: Ticket;
  /** Dependencies (tracker ids) that aren't done yet. Empty means it can start. */
  blockedBy: string[];
  /** Lower runs first. */
  rank: { priority: number; planOrder: number };
}

export interface Queue {
  /** Ready and unblocked, in the order they'll be worked. */
  ready: QueueEntry[];
  /** Tagged ready-for-agent, but waiting on something. */
  waiting: { ticket: Ticket; reason: string }[];
}

interface PlanGraph {
  /** tracker id -> tracker ids it depends on */
  deps: Map<string, string[]>;
  /** tracker id -> position in its plan (build order) */
  order: Map<string, number>;
  /** plan-local id (S1.1.1) -> tracker id */
  localToTracker: Map<string, string>;
}

/** Reads every seeded plan under docs/plan so dependencies and build order are known. */
export function loadPlanGraph(root: string, planDir = "docs/plan"): PlanGraph {
  const graph: PlanGraph = { deps: new Map(), order: new Map(), localToTracker: new Map() };
  const dir = path.join(root, planDir);
  if (!existsSync(dir)) return graph;
  let offset = 0;
  for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
    const planPath = path.join(dir, file);
    const statePath = statePathFor(planPath);
    if (!existsSync(statePath)) continue;
    try {
      const plan = assertValidPlan(yaml.load(readFileSync(planPath, "utf-8")));
      const state = loadPlanState(statePath);
      const nodes = flattenPlan(plan);
      for (const n of nodes) {
        const tid = state.nodes[n.id]?.trackerId;
        if (tid) graph.localToTracker.set(n.id, tid);
      }
      nodes.forEach((n, i) => {
        const tid = state.nodes[n.id]?.trackerId;
        if (!tid) return;
        graph.order.set(tid, offset + i);
        graph.deps.set(tid, n.dependsOn.map((d) => state.nodes[d]?.trackerId).filter((x): x is string => Boolean(x)));
      });
      offset += nodes.length;
    } catch {
      /* an unreadable plan just contributes nothing */
    }
  }
  return graph;
}

/** "Depends on: #12, PROJ-4, S1.2.1" lines in a ticket body. */
export function dependenciesInBody(body: string, graph: PlanGraph): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(/^\s*Depends on:?\s*(.+)$/gim)) {
    for (const raw of m[1].split(/[,\s]+/)) {
      const token = raw.replace(/[^\w.#-]/g, "").replace(/\.$/, "");
      if (!token) continue;
      const mapped = graph.localToTracker.get(token);
      if (mapped) out.push(mapped);
      else if (/^#?\d+$|^[A-Z][A-Z0-9]+-\d+$/.test(token)) out.push(token.replace(/^#/, ""));
    }
  }
  return out;
}

const PRIORITY_LABELS: [RegExp, number][] = [
  [/^(p0|priority[:\s-]*(urgent|critical|highest|blocker))$/i, 1],
  [/^(p1|priority[:\s-]*high)$/i, 2],
  [/^(p2|priority[:\s-]*(medium|normal))$/i, 3],
  [/^(p3|priority[:\s-]*low)$/i, 4],
  [/^(p4|priority[:\s-]*lowest)$/i, 5],
];

export function priorityOf(ticket: Ticket): number {
  if (ticket.priority) return ticket.priority;
  for (const l of ticket.labels) for (const [re, p] of PRIORITY_LABELS) if (re.test(l.trim())) return p;
  return 3.5; // unset: after explicit "medium", before "low"
}

const NOT_FOR_AGENT = new Set(["in-progress", "ready-for-human", "needs-info", "needs-triage", "wontfix"]);

/**
 * What the autopilot can work on next: tickets tagged ready-for-agent, in the
 * chosen sprint if one is set, whose dependencies are all done, most urgent
 * first and then in plan order.
 */
export async function buildQueue(tracker: TrackerAdapter, root: string, opts: { iteration?: string } = {}): Promise<Queue> {
  const graph = loadPlanGraph(root);
  const queue: Queue = { ready: [], waiting: [] };
  const doneCache = new Map<string, boolean>();
  const isDone = async (id: string) => {
    if (!doneCache.has(id)) {
      doneCache.set(id, await tracker.getTicket(id).then((t) => DONE_STATE.test(t.state ?? ""), () => false));
    }
    return doneCache.get(id)!;
  };

  for (const ref of await tracker.listByLabel("ready-for-agent")) {
    const ticket = await tracker.getTicket(ref.id);
    if (DONE_STATE.test(ticket.state ?? "")) continue;
    const stop = ticket.labels.find((l) => NOT_FOR_AGENT.has(l));
    if (stop) {
      queue.waiting.push({ ticket, reason: `labelled ${stop}` });
      continue;
    }
    if (opts.iteration && ticket.iteration !== opts.iteration) {
      queue.waiting.push({ ticket, reason: `not in ${opts.iteration}${ticket.iteration ? ` (it's in ${ticket.iteration})` : ""}` });
      continue;
    }
    const deps = [...new Set([...(graph.deps.get(ticket.id) ?? []), ...dependenciesInBody(ticket.description, graph)])].filter((d) => d !== ticket.id);
    const blockedBy: string[] = [];
    for (const d of deps) if (!(await isDone(d))) blockedBy.push(d);
    if (blockedBy.length) {
      queue.waiting.push({ ticket, reason: `waiting on ${blockedBy.join(", ")}` });
      continue;
    }
    queue.ready.push({ ticket, blockedBy, rank: { priority: priorityOf(ticket), planOrder: graph.order.get(ticket.id) ?? Number.MAX_SAFE_INTEGER } });
  }
  queue.ready.sort((a, b) => a.rank.priority - b.rank.priority || a.rank.planOrder - b.rank.planOrder || compareIds(a.ticket.id, b.ticket.id));
  return queue;
}

function compareIds(a: string, b: string): number {
  const na = Number(a.replace(/\D/g, "")), nb = Number(b.replace(/\D/g, ""));
  return na !== nb ? na - nb : a.localeCompare(b);
}
