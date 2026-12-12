import { readFile } from "node:fs/promises";
import type { AttachmentUpload, CreateTicketInput, Ticket, TicketRef, TrackerAdapter, TriageLabel } from "./types.js";

const ISSUE_TYPE: Record<CreateTicketInput["kind"], string> = {
  epic: "Epic",
  feature: "Story", // Jira Cloud's default hierarchy has no native "feature" tier without Advanced Roadmaps.
  story: "Story",
};

export interface JiraConfig {
  /** e.g. https://yourorg.atlassian.net */
  baseUrl: string;
  /** Jira project key, e.g. "FMS". */
  projectKey: string;
  /** The custom field holding sprints (default customfield_10020, Jira Cloud's usual one). */
  sprintField?: string;
  /** Transition name used for the "in progress" state; defaults to "In Progress". */
  inProgressTransition?: string;
  /** Transition name used for "done"; defaults to "Done". */
  doneTransition?: string;
}

/**
 * Jira Cloud adapter via the REST API (v3), auth'd with an email + API token
 * (Basic auth), read from JIRA_EMAIL / JIRA_API_TOKEN env vars so no secret ever
 * sits in agentflow.config.json.
 *
 * Jira has no fixed "label" vocabulary like GitHub — the five canonical triage
 * labels are just plain Jira labels (`ready-for-agent`, etc.), created on first use.
 */
export class JiraAdapter implements TrackerAdapter {
  readonly name = "jira";

  constructor(private readonly cfg: JiraConfig) {}

  private authHeader(): string {
    const email = process.env.JIRA_EMAIL;
    const token = process.env.JIRA_API_TOKEN;
    if (!email || !token) {
      throw new Error("JIRA_EMAIL and JIRA_API_TOKEN must be set in the environment.");
    }
    return "Basic " + Buffer.from(`${email}:${token}`).toString("base64");
  }

  private async api(path: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(`${this.cfg.baseUrl}/rest/api/3${path}`, {
      ...init,
      headers: {
        Authorization: this.authHeader(),
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });
    if (!res.ok) {
      throw new Error(`Jira ${init.method ?? "GET"} ${path} -> ${res.status}: ${await res.text()}`);
    }
    return res;
  }

  async checkAccess() {
    try {
      await this.api("/myself");
      return { ok: true as const };
    } catch (err) {
      return { ok: false as const, reason: (err as Error).message };
    }
  }

  async createTicket(input: CreateTicketInput): Promise<TicketRef> {
    // Jira's default (team-managed) hierarchy is Epic -> Story, with no native
    // third "feature" tier — see ISSUE_TYPE's comment. The "parent" field only
    // reliably links a Story to an Epic; a feature-as-parent-of-story link may
    // not be honored on every Jira setup (classic/company-managed projects
    // especially). See docs/idea-to-production.md.
    const res = await this.api("/issue", {
      method: "POST",
      body: JSON.stringify({
        fields: {
          project: { key: this.cfg.projectKey },
          summary: input.title,
          description: plainTextToAdf(input.body),
          issuetype: { name: ISSUE_TYPE[input.kind] },
          labels: (input.labels ?? []).map((l) => l.replace(/:/g, "-")), // Jira labels disallow ":" — see docs/idea-to-production.md
          ...(input.parentId ? { parent: { key: input.parentId } } : {}),
        },
      }),
    });
    const data = await res.json();
    return { id: data.key, url: `${this.cfg.baseUrl}/browse/${data.key}` };
  }

  async linkDependency(id: string, dependsOnId: string): Promise<void> {
    await this.api("/issueLink", {
      method: "POST",
      body: JSON.stringify({
        type: { name: "Blocks" },
        inwardIssue: { key: dependsOnId }, // the blocker
        outwardIssue: { key: id }, // the blocked one
      }),
    });
  }

  async getTicket(id: string): Promise<Ticket> {
    const res = await this.api(`/issue/${id}`);
    const data = await res.json();
    return {
      id: data.key,
      url: `${this.cfg.baseUrl}/browse/${data.key}`,
      title: data.fields.summary,
      description: adfToPlainText(data.fields.description),
      labels: data.fields.labels ?? [],
      state: data.fields.status?.name,
      assignee: data.fields.assignee?.displayName,
      type: data.fields.issuetype?.name,
      iteration: jiraSprint(data.fields[this.cfg.sprintField ?? "customfield_10020"]),
      priority: JIRA_PRIORITY[String(data.fields.priority?.name ?? "").toLowerCase()],
    };
  }

  async listByLabel(label: TriageLabel): Promise<TicketRef[]> {
    const jql = `project = "${this.cfg.projectKey}" AND labels = "${label}" AND statusCategory != Done`;
    const res = await this.api(`/search?jql=${encodeURIComponent(jql)}&fields=key`);
    const data = await res.json();
    return (data.issues ?? []).map((i: { key: string }) => ({
      id: i.key,
      url: `${this.cfg.baseUrl}/browse/${i.key}`,
    }));
  }

  async addLabel(id: string, label: string): Promise<void> {
    await this.api(`/issue/${id}`, {
      method: "PUT",
      body: JSON.stringify({ update: { labels: [{ add: label }] } }),
    });
  }

  async removeLabel(id: string, label: string): Promise<void> {
    await this.api(`/issue/${id}`, {
      method: "PUT",
      body: JSON.stringify({ update: { labels: [{ remove: label }] } }),
    });
  }

  async updateDescription(id: string, body: string): Promise<void> {
    await this.api(`/issue/${id}`, {
      method: "PUT",
      body: JSON.stringify({ fields: { description: plainTextToAdf(body) } }),
    });
  }

  async addComment(id: string, body: string): Promise<void> {
    await this.api(`/issue/${id}/comment`, {
      method: "POST",
      body: JSON.stringify({ body: plainTextToAdf(body) }),
    });
  }

  async attachFile(id: string, upload: AttachmentUpload): Promise<{ url?: string }> {
    const bytes = await readFile(upload.filePath);
    const form = new FormData();
    form.append("file", new Blob([bytes]), upload.fileName);
    const res = await fetch(`${this.cfg.baseUrl}/rest/api/3/issue/${id}/attachments`, {
      method: "POST",
      headers: { Authorization: this.authHeader(), "X-Atlassian-Token": "no-check" },
      body: form,
    });
    if (!res.ok) throw new Error(`Jira attachment upload -> ${res.status}: ${await res.text()}`);
    const data = await res.json();
    return { url: data[0]?.content };
  }

  private async transitionTo(id: string, transitionName: string): Promise<void> {
    const res = await this.api(`/issue/${id}/transitions`);
    const data = await res.json();
    const match = (data.transitions ?? []).find(
      (t: { name: string }) => t.name.toLowerCase() === transitionName.toLowerCase(),
    );
    if (!match) {
      throw new Error(
        `No "${transitionName}" transition available on ${id}. Set jira.inProgressTransition/doneTransition ` +
          `in agentflow.config.json to match this project's workflow.`,
      );
    }
    await this.api(`/issue/${id}/transitions`, {
      method: "POST",
      body: JSON.stringify({ transition: { id: match.id } }),
    });
  }

  async markInProgress(id: string): Promise<void> {
    await this.transitionTo(id, this.cfg.inProgressTransition ?? "In Progress");
  }

  async markResolved(id: string): Promise<void> {
    await this.transitionTo(id, this.cfg.doneTransition ?? "Done");
  }
}

function plainTextToAdf(text: string) {
  return {
    type: "doc",
    version: 1,
    content: text.split("\n\n").map((para) => ({
      type: "paragraph",
      content: para ? [{ type: "text", text: para }] : [],
    })),
  };
}

function adfToPlainText(adf: unknown): string {
  if (!adf || typeof adf !== "object") return "";
  const walk = (node: any): string => {
    if (!node) return "";
    if (node.type === "text") return node.text ?? "";
    if (Array.isArray(node.content)) return node.content.map(walk).join(node.type === "paragraph" ? "" : "");
    return "";
  };
  const doc = adf as { content?: unknown[] };
  return (doc.content ?? []).map(walk).join("\n\n");
}

const JIRA_PRIORITY: Record<string, number> = { highest: 1, blocker: 1, high: 2, critical: 2, medium: 3, major: 3, low: 4, minor: 4, lowest: 5, trivial: 5 };

/** Jira's sprint field holds every sprint the issue has been in: prefer the active one, else the latest. */
function jiraSprint(field: unknown): string | undefined {
  if (!Array.isArray(field) || !field.length) return undefined;
  const sprints = field as { name?: string; state?: string }[];
  return (sprints.find((s) => s.state === "active") ?? sprints[sprints.length - 1]).name;
}
