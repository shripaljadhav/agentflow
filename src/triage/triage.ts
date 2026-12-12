import { askStructured } from "../ai/structured.js";
import type { AgentFlowConfig } from "../config.js";
import { renderStoryBody } from "../plan/schema.js";
import { WEB_PLATFORMS, assertPlatforms, type Platform } from "../proof/platforms.js";
import type { Ticket, TrackerAdapter } from "../trackers/types.js";

/**
 * Triage: what a good tech lead does with a new ticket before anyone builds it.
 * Claude reads the ticket (and the project's docs) and decides:
 *
 *  - it's clear and small enough: add testable acceptance criteria and the
 *    platforms to prove on, mark bugs as bugs, and tag it `ready-for-agent`;
 *  - it's missing something only a person knows: ask those exact questions on
 *    the ticket and tag it `needs-info`;
 *  - it's too big for one change: split it into stories, each ready to build;
 *  - it touches something a person must own (payments, security, legal, data
 *    deletion, spending money): hand it to a human with `ready-for-human`.
 *
 * Nothing is guessed silently: every assumption is written on the ticket.
 */

export type TicketKind = "bug" | "feature" | "story" | "epic" | "chore" | "question";

export interface TriageStory {
  title: string;
  userStory: string;
  acceptanceCriteria: string[];
  platforms: Platform[];
}

export interface TriageDecision {
  kind: TicketKind;
  /** One line: what the ticket asks for, in plain words. */
  summary: string;
  /** "ready" | "needs-info" | "split" | "needs-human" */
  outcome: "ready" | "needs-info" | "split" | "needs-human";
  /** Why this outcome, in one or two sentences. */
  reason: string;
  /** For needs-info: the exact questions a person has to answer. */
  questions: string[];
  /** For ready: testable "Given..., when..., then..." criteria. */
  acceptanceCriteria: string[];
  /** For bugs: steps that reproduce it. */
  reproSteps: string[];
  /** Platforms the change has to be proven on; empty means every platform the project supports. */
  platforms: Platform[];
  /** Assumptions made to fill small gaps, written on the ticket for review. */
  assumptions: string[];
  /** For split: the stories, in build order. */
  stories: TriageStory[];
}

const STRING = { type: "string" } as const;
const STRING_ARRAY = { type: "array", items: STRING } as const;
const PLATFORMS = { type: "array", items: { type: "string", enum: [...WEB_PLATFORMS] } } as const;
const obj = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });

export const TRIAGE_SCHEMA = obj({
  kind: { type: "string", enum: ["bug", "feature", "story", "epic", "chore", "question"] },
  summary: STRING,
  outcome: { type: "string", enum: ["ready", "needs-info", "split", "needs-human"] },
  reason: STRING,
  questions: STRING_ARRAY,
  acceptanceCriteria: STRING_ARRAY,
  reproSteps: STRING_ARRAY,
  platforms: PLATFORMS,
  assumptions: STRING_ARRAY,
  stories: { type: "array", items: obj({ title: STRING, userStory: STRING, acceptanceCriteria: STRING_ARRAY, platforms: PLATFORMS }) },
});

const SYSTEM_PROMPT = `You triage tickets for AgentFlow, where an AI coding agent implements each ready ticket unattended and the ticket can only be closed once a recorded browser run (Playwright) proves its acceptance criteria on every affected screen size, and the full regression suite still passes.

Decide one outcome:

- "ready": the ticket says clearly enough what to build or fix, and it fits in one pull request. Write 2-5 acceptanceCriteria as "Given ..., when ..., then ..." that a browser run can check through the UI or HTTP. Fill small gaps with conventional choices and list each in assumptions. For a bug, also give reproSteps, and phrase one criterion so it fails while the bug exists.
- "needs-info": something only a person can answer is missing, and guessing would likely build the wrong thing (which of two conflicting behaviours, a business rule, a number, copy that matters). Ask the fewest, most specific questions possible. Don't ask about things you can reasonably assume.
- "split": the ticket is an epic or several features (more than one pull request of work). Give 2-8 stories in build order, each a thin vertical slice with its own acceptance criteria.
- "needs-human": the work involves payments or money movement, authentication/authorization or other security controls, deleting user data, legal or compliance text, production infrastructure or spending money, or anything irreversible. Explain why in reason. Still write acceptanceCriteria if you can, to help the person.

kind is what the ticket is (bug = existing behaviour is wrong; feature/story = new behaviour; epic = large; chore = maintenance with no user-visible change; question = not a work request).
A "question" or a "chore" with no observable behaviour is usually "needs-human" (nothing for a browser to prove) unless it can be checked through HTTP.
platforms: only list them when the ticket is specific to some screens (e.g. a phone-only menu); otherwise leave empty.
Use the project's own vocabulary from the docs you are given. Write for the people reading the ticket: plain, specific, short.`;

export interface TriageOptions {
  model?: string;
  /** Excerpts of CONTEXT.md, the product brief, architecture: so the decision fits the project. */
  projectContext?: string;
  onProgress?: (m: string) => void;
}

export async function decideTriage(ticket: Ticket, opts: TriageOptions = {}): Promise<TriageDecision> {
  const user = [
    `Ticket ${ticket.id}: ${ticket.title}`,
    ticket.type ? `Tracker type: ${ticket.type}` : "",
    ticket.labels.length ? `Labels: ${ticket.labels.join(", ")}` : "",
    "",
    "Description:",
    stripMarkers(ticket.description).trim() || "(empty)",
    ...(opts.projectContext ? ["", "Project docs (excerpts):", opts.projectContext] : []),
  ].filter((l) => l !== undefined).join("\n");
  return askStructured({
    system: SYSTEM_PROMPT,
    user,
    schema: TRIAGE_SCHEMA,
    validate: normalizeDecision,
    noun: "triage decision",
    model: opts.model,
    maxTokens: 16000,
    effort: "medium",
    onProgress: opts.onProgress,
  });
}

export function normalizeDecision(raw: unknown): TriageDecision {
  const d = raw as TriageDecision;
  if (!d || typeof d !== "object") throw new Error("Expected an object.");
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String).map((s) => s.trim()).filter(Boolean) : []);
  const out: TriageDecision = {
    kind: d.kind,
    summary: String(d.summary ?? "").trim(),
    outcome: d.outcome,
    reason: String(d.reason ?? "").trim(),
    questions: list(d.questions),
    acceptanceCriteria: list(d.acceptanceCriteria),
    reproSteps: list(d.reproSteps),
    platforms: [...new Set(assertPlatforms(d.platforms ?? [], "platforms"))],
    assumptions: list(d.assumptions),
    stories: (d.stories ?? []).map((s) => ({
      title: String(s.title ?? "").trim(),
      userStory: String(s.userStory ?? "").trim(),
      acceptanceCriteria: list(s.acceptanceCriteria),
      platforms: [...new Set(assertPlatforms(s.platforms ?? [], "stories[].platforms"))],
    })),
  };
  if (!["ready", "needs-info", "split", "needs-human"].includes(out.outcome)) throw new Error(`Unknown outcome "${d.outcome}".`);
  if (out.outcome === "ready" && out.acceptanceCriteria.length === 0) throw new Error('A "ready" ticket needs at least one acceptance criterion.');
  if (out.outcome === "needs-info" && out.questions.length === 0) throw new Error('"needs-info" needs at least one question.');
  if (out.outcome === "split") {
    if (out.stories.length < 2) throw new Error('"split" needs at least two stories.');
    out.stories.forEach((s, i) => {
      if (!s.title) throw new Error(`stories[${i}] has no title.`);
      if (!s.acceptanceCriteria.length) throw new Error(`stories[${i}] ("${s.title}") has no acceptance criteria.`);
    });
  }
  return out;
}

// --- Applying a decision to the tracker ------------------------------------

/** Marks a ticket's description as already triaged, so a re-run never appends twice. */
export const TRIAGED_MARKER = "<!-- agentflow:triaged -->";
const SPLIT_MARKER = "<!-- agentflow:split -->";

function stripMarkers(s: string): string {
  return s.replace(/<!-- agentflow:[a-z]+ -->/g, "");
}

export interface TriageOutcome {
  outcome: TriageDecision["outcome"];
  /** Tickets created by a split. */
  created: string[];
  labels: string[];
}

/**
 * Writes the decision onto the ticket. Safe to re-run after a crash: a split
 * records each child in the parent's description as it's created, and is
 * picked up from there; a ticket already marked triaged isn't edited again.
 */
export async function applyTriage(tracker: TrackerAdapter, ticket: Ticket, d: TriageDecision, config: AgentFlowConfig): Promise<TriageOutcome> {
  const labels: string[] = [];
  const created: string[] = [];
  const header = `**AgentFlow triage: ${label(d.outcome)}** (${d.kind})\n\n${d.reason}`;
  const assumptionLines = d.assumptions.length ? `\n\nAssumptions made (correct me if wrong):\n${d.assumptions.map((a) => `- ${a}`).join("\n")}` : "";
  const add = async (l: string) => {
    await tracker.addLabel(ticket.id, l);
    labels.push(l);
  };

  if (d.outcome === "needs-info") {
    await tracker.addComment(ticket.id, `${header}\n\nBefore this can be built, please answer:\n${d.questions.map((q, i) => `${i + 1}. ${q}`).join("\n")}${assumptionLines}\n\nWhen it's answered (edit the description or reply), move it back to \`needs-triage\`.`);
    await add("needs-info");
  } else if (d.outcome === "needs-human") {
    const ac = d.acceptanceCriteria.length ? `\n\nSuggested acceptance criteria:\n${d.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}` : "";
    await tracker.addComment(ticket.id, `${header}\n\nThis needs a person to own it, so the autopilot won't pick it up.${ac}${assumptionLines}`);
    await add("ready-for-human");
  } else if (d.outcome === "split") {
    let description = ticket.description;
    const already = existingChildren(description);
    for (const [i, story] of d.stories.entries()) {
      if (already.has(story.title)) continue;
      const ref = await tracker.createTicket({
        kind: "story",
        title: story.title,
        body: renderStoryBody({
          id: `S${i + 1}`,
          title: story.title,
          userStory: story.userStory || undefined,
          context: `Split from ${ticket.id} (${ticket.title}) by AgentFlow triage.`,
          acceptanceCriteria: story.acceptanceCriteria,
          platforms: story.platforms.length ? story.platforms : undefined,
        }) + `\n\n${TRIAGED_MARKER}`,
        labels: ["ready-for-agent", ...(d.kind === "bug" ? ["bug"] : [])],
        parentId: ticket.id,
      });
      created.push(ref.id);
      // Recorded on the parent straight away: a crash here leaves an exact record of what exists.
      description = appendChild(description, story.title, ref.id);
      await tracker.updateDescription(ticket.id, description);
    }
    await tracker.addComment(ticket.id, `${header}\n\nSplit into ${d.stories.length} stories, each ready for the agent:\n${d.stories.map((s) => `- ${s.title}`).join("\n")}${assumptionLines}`);
  } else {
    if (!ticket.description.includes(TRIAGED_MARKER)) {
      const sections = [
        stripMarkers(ticket.description).trimEnd(),
        "## Acceptance criteria",
        d.acceptanceCriteria.map((c) => `- ${c}`).join("\n"),
        ...(d.reproSteps.length ? ["## Steps to reproduce", d.reproSteps.map((s, i) => `${i + 1}. ${s}`).join("\n")] : []),
        ...(d.platforms.length ? ["## Platforms", `Prove on: ${d.platforms.join(", ")}`] : []),
        TRIAGED_MARKER,
      ].filter(Boolean);
      await tracker.updateDescription(ticket.id, sections.join("\n\n"));
    }
    await tracker.addComment(ticket.id, `${header}\n\nAdded acceptance criteria${d.reproSteps.length ? " and reproduction steps" : ""} to the description.${assumptionLines}`);
    if (d.kind === "bug" && !isBugLabelled(ticket, config)) await add((config.bugLabels ?? ["bug"])[0]);
    await add("ready-for-agent");
  }
  await tracker.removeLabel(ticket.id, "needs-triage").catch(() => undefined);
  return { outcome: d.outcome, created, labels };
}

function label(o: TriageDecision["outcome"]): string {
  return { ready: "ready to build", "needs-info": "needs more information", split: "split into stories", "needs-human": "needs a person" }[o];
}

function isBugLabelled(ticket: Ticket, config: AgentFlowConfig): boolean {
  const marks = (config.bugLabels ?? ["bug", "defect"]).map((l) => l.toLowerCase());
  return ticket.labels.some((l) => marks.includes(l.toLowerCase())) || /^(bug|defect)$/i.test(ticket.type ?? "");
}

function existingChildren(description: string): Set<string> {
  const i = description.indexOf(SPLIT_MARKER);
  if (i === -1) return new Set();
  return new Set([...description.slice(i).matchAll(/^- (.+) \(→ [^)]+\)$/gm)].map((m) => m[1]));
}

function appendChild(description: string, title: string, id: string): string {
  const line = `- ${title} (→ ${id})`;
  if (!description.includes(SPLIT_MARKER)) return `${description.trimEnd()}\n\n## Split into stories\n\n${SPLIT_MARKER}\n${line}`;
  return `${description.trimEnd()}\n${line}`;
}

/** Runs triage on every ticket labelled needs-triage. One failure doesn't stop the rest. */
export async function triageAll(
  tracker: TrackerAdapter,
  config: AgentFlowConfig,
  opts: TriageOptions & { decide?: (t: Ticket) => Promise<TriageDecision>; log?: (l: string) => void } = {},
): Promise<{ id: string; outcome?: TriageOutcome; error?: string }[]> {
  const results: { id: string; outcome?: TriageOutcome; error?: string }[] = [];
  for (const ref of await tracker.listByLabel("needs-triage")) {
    try {
      const ticket = await tracker.getTicket(ref.id);
      const decision = await (opts.decide ?? ((t) => decideTriage(t, opts)))(ticket);
      const outcome = await applyTriage(tracker, ticket, decision, config);
      opts.log?.(`${ticket.id}: ${label(outcome.outcome)}${outcome.created.length ? ` (${outcome.created.join(", ")})` : ""}`);
      results.push({ id: ref.id, outcome });
    } catch (err) {
      opts.log?.(`${ref.id}: triage failed: ${(err as Error).message}`);
      results.push({ id: ref.id, error: (err as Error).message });
    }
  }
  return results;
}
