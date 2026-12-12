/**
 * Every tracker AgentFlow talks to (GitHub Issues, Jira, Linear, Azure DevOps Boards,
 * or anything added later) is reduced to this one contract. The rest of AgentFlow
 * (the CLI, the proof runner, the SKILL.md instructions) only ever calls through
 * TrackerAdapter — it never knows which tracker is behind it.
 *
 * To add a new tracker: implement this interface in src/trackers/<name>.ts, map the
 * five canonical labels to that tracker's native label/tag/state mechanism, and
 * register it in src/trackers/registry.ts. Nothing else in the codebase changes.
 */

/** The five workflow-readiness roles every AgentFlow project uses, independent of tracker. */
export type TriageLabel =
  | "needs-triage"
  | "needs-info"
  | "ready-for-agent"
  | "ready-for-human"
  | "wontfix";

export interface TicketRef {
  /** Tracker-native id (issue number, work item id, Jira key, Linear identifier). */
  id: string;
  /** Human-facing URL to the ticket, if the tracker can produce one. */
  url?: string;
}

export interface Ticket extends TicketRef {
  title: string;
  description: string;
  labels: string[];
  state: string;
  assignee?: string;
  /** The tracker's own item type when it has one, e.g. "Bug" in Jira or Azure DevOps. */
  type?: string;
  /** Sprint / cycle / iteration / milestone the ticket is planned in, if any. */
  iteration?: string;
  /** 1 = most urgent ... 5 = least, from the tracker's own priority field. Undefined when unset. */
  priority?: number;
}

export type TicketKind = "epic" | "feature" | "story";

export interface CreateTicketInput {
  kind: TicketKind;
  title: string;
  body: string;
  labels?: string[];
  /** Tracker-native id of the containing epic/feature, if any. */
  parentId?: string;
}

export interface AttachmentUpload {
  /** Local path to the file to attach (e.g. the proof evidence zip). */
  filePath: string;
  /** Suggested filename on the tracker side. */
  fileName: string;
}

export interface TrackerAdapter {
  /** Short machine name, e.g. "github", "jira", "linear", "azure-devops". */
  readonly name: string;

  /** Verify credentials/config are usable before doing any real work. */
  checkAccess(): Promise<{ ok: true } | { ok: false; reason: string }>;

  /** Fetch one ticket by its tracker-native id. */
  getTicket(id: string): Promise<Ticket>;

  /**
   * List tickets carrying a given canonical triage label, newest/most-actionable first.
   * Adapters translate the canonical label to whatever the tracker calls it.
   */
  listByLabel(label: TriageLabel): Promise<TicketRef[]>;

  /**
   * Create a new ticket of the given kind, linked under parentId if given.
   * Used by `agentflow plan seed` to turn a PlanSpec into real tickets with
   * real hierarchy — how "kind" and "parentId" are realized is tracker-
   * specific (native epic/feature/story types on Azure DevOps, parent-field
   * links on Jira/Linear, labels + a body reference on GitHub). See
   * docs/idea-to-production.md for exactly what each adapter does.
   */
  createTicket(input: CreateTicketInput): Promise<TicketRef>;

  /**
   * Record that `id` depends on (is blocked by) `dependsOnId` — however the
   * tracker represents that (a real dependency link, an issue relation, or a
   * comment on trackers with no native concept of it).
   */
  linkDependency(id: string, dependsOnId: string): Promise<void>;

  /** Add a label: a canonical triage label, or another one such as "bug". Created on the tracker if needed. */
  addLabel(id: string, label: TriageLabel | string): Promise<void>;

  /** Remove a label from a ticket. */
  removeLabel(id: string, label: TriageLabel | string): Promise<void>;

  /** Replace the ticket's description (Markdown). Used by triage to add acceptance criteria. */
  updateDescription(id: string, body: string): Promise<void>;

  /** Post a plain-text/markdown comment — used for proof verdicts and progress notes. */
  addComment(id: string, body: string): Promise<void>;

  /** Upload a file and attach it to the ticket. Returns a tracker-side reference/URL if any. */
  attachFile(id: string, upload: AttachmentUpload): Promise<{ url?: string }>;

  /**
   * Move the ticket to its "in progress" state. Adapters map this to whatever the
   * tracker calls that state (e.g. GitHub: no native state, no-op or label swap).
   */
  markInProgress(id: string): Promise<void>;

  /**
   * Move the ticket to its "done" state. AgentFlow only ever calls this after a
   * passing, verified proof run has been attached — never before.
   */
  markResolved(id: string): Promise<void>;
}

export class TrackerError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = "TrackerError";
  }
}
