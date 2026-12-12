import { readFile, stat } from "node:fs/promises";
import type { AttachmentUpload, CreateTicketInput, Ticket, TicketRef, TrackerAdapter, TriageLabel } from "./types.js";

export interface LinearConfig {
  /** Linear team key or id, e.g. "ENG". Scopes label lookup and workflow states. */
  teamId: string;
}

/**
 * Linear adapter via its GraphQL API, auth'd with LINEAR_API_KEY (read from the
 * environment, never written to agentflow.config.json).
 *
 * Linear has no fixed set of workflow states across teams — every team can name
 * its own. markInProgress/markResolved pick the first state of the matching
 * *category* ("started" / "completed") rather than hardcoding a name.
 */
export class LinearAdapter implements TrackerAdapter {
  readonly name = "linear";

  constructor(private readonly cfg: LinearConfig) {}

  private apiKey(): string {
    const key = process.env.LINEAR_API_KEY;
    if (!key) throw new Error("LINEAR_API_KEY must be set in the environment.");
    return key;
  }

  private async gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch("https://api.linear.app/graphql", {
      method: "POST",
      headers: { Authorization: this.apiKey(), "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const json = await res.json();
    if (json.errors) throw new Error(`Linear GraphQL error: ${JSON.stringify(json.errors)}`);
    return json.data as T;
  }

  async checkAccess() {
    try {
      await this.gql<{ viewer: { id: string } }>(`query { viewer { id } }`);
      return { ok: true as const };
    } catch (err) {
      return { ok: false as const, reason: (err as Error).message };
    }
  }

  async createTicket(input: CreateTicketInput): Promise<TicketRef> {
    // Linear's native sub-issue relation (parentId) is an exact fit for
    // feature-under-epic and story-under-feature — no faking needed here.
    const labelIds = await Promise.all((input.labels ?? []).map((l) => this.labelId(l)));
    const data = await this.gql<{ issueCreate: { issue: { id: string; identifier: string; url: string } } }>(
      `mutation($team: String!, $title: String!, $description: String!, $labelIds: [String!]!, $parentId: String) {
        issueCreate(input: { teamId: $team, title: $title, description: $description, labelIds: $labelIds, parentId: $parentId }) {
          issue { id identifier url }
        }
      }`,
      { team: this.cfg.teamId, title: input.title, description: input.body, labelIds, parentId: input.parentId ?? null },
    );
    const issue = data.issueCreate.issue;
    return { id: issue.identifier, url: issue.url }; // identifier (e.g. "ENG-123"), consistent with getTicket/listByLabel
  }

  async linkDependency(id: string, dependsOnId: string): Promise<void> {
    // issueId is the one that blocks; relatedIssueId is the one blocked.
    await this.gql(
      `mutation($issueId: String!, $relatedId: String!) {
        issueRelationCreate(input: { issueId: $issueId, relatedIssueId: $relatedId, type: blocks }) { success }
      }`,
      { issueId: dependsOnId, relatedId: id },
    );
  }

  async getTicket(id: string): Promise<Ticket> {
    const data = await this.gql<{ issue: any }>(
      `query($id: String!) {
        issue(id: $id) {
          id identifier title description url priority
          cycle { name number }
          state { name }
          assignee { name }
          labels { nodes { name } }
        }
      }`,
      { id },
    );
    const issue = data.issue;
    return {
      id: issue.identifier,
      url: issue.url,
      title: issue.title,
      description: issue.description ?? "",
      labels: issue.labels.nodes.map((l: { name: string }) => l.name),
      state: issue.state?.name,
      assignee: issue.assignee?.name,
      iteration: issue.cycle ? issue.cycle.name || `Cycle ${issue.cycle.number}` : undefined,
      priority: issue.priority ? issue.priority : undefined, // Linear: 0 none, 1 urgent ... 4 low
    };
  }

  async listByLabel(label: TriageLabel): Promise<TicketRef[]> {
    const data = await this.gql<{ issues: { nodes: { identifier: string; url: string }[] } }>(
      `query($team: ID!, $label: String!) {
        issues(filter: {
          team: { id: { eq: $team } }
          labels: { name: { eq: $label } }
          state: { type: { nin: ["completed", "canceled"] } }
        }) { nodes { identifier url } }
      }`,
      { team: this.cfg.teamId, label },
    );
    return data.issues.nodes.map((n) => ({ id: n.identifier, url: n.url }));
  }

  /** Looks up (or lazily creates) the workspace label id for a canonical triage label. */
  private async labelId(label: string): Promise<string> {
    const found = await this.gql<{ issueLabels: { nodes: { id: string }[] } }>(
      `query($team: ID!, $name: String!) {
        issueLabels(filter: { team: { id: { eq: $team } }, name: { eq: $name } }) { nodes { id } }
      }`,
      { team: this.cfg.teamId, name: label },
    );
    if (found.issueLabels.nodes[0]) return found.issueLabels.nodes[0].id;
    const created = await this.gql<{ issueLabelCreate: { issueLabel: { id: string } } }>(
      `mutation($team: String!, $name: String!) {
        issueLabelCreate(input: { teamId: $team, name: $name }) { issueLabel { id } }
      }`,
      { team: this.cfg.teamId, name: label },
    );
    return created.issueLabelCreate.issueLabel.id;
  }

  private async currentLabelIds(id: string): Promise<string[]> {
    const data = await this.gql<{ issue: { labels: { nodes: { id: string }[] } } }>(
      `query($id: String!) { issue(id: $id) { labels { nodes { id } } } }`,
      { id },
    );
    return data.issue.labels.nodes.map((n) => n.id);
  }

  async addLabel(id: string, label: string): Promise<void> {
    const [current, target] = await Promise.all([this.currentLabelIds(id), this.labelId(label)]);
    const next = Array.from(new Set([...current, target]));
    await this.gql(
      `mutation($id: String!, $labelIds: [String!]!) {
        issueUpdate(id: $id, input: { labelIds: $labelIds }) { success }
      }`,
      { id, labelIds: next },
    );
  }

  async removeLabel(id: string, label: string): Promise<void> {
    const [current, target] = await Promise.all([this.currentLabelIds(id), this.labelId(label)]);
    const next = current.filter((l) => l !== target);
    await this.gql(
      `mutation($id: String!, $labelIds: [String!]!) {
        issueUpdate(id: $id, input: { labelIds: $labelIds }) { success }
      }`,
      { id, labelIds: next },
    );
  }

  async updateDescription(id: string, body: string): Promise<void> {
    await this.gql(
      `mutation($id: String!, $description: String!) {
        issueUpdate(id: $id, input: { description: $description }) { success }
      }`,
      { id, description: body },
    );
  }

  async addComment(id: string, body: string): Promise<void> {
    await this.gql(
      `mutation($id: String!, $body: String!) {
        commentCreate(input: { issueId: $id, body: $body }) { success }
      }`,
      { id, body },
    );
  }

  async attachFile(id: string, upload: AttachmentUpload): Promise<{ url?: string }> {
    const bytes = await readFile(upload.filePath);
    const { size } = await stat(upload.filePath);
    const uploadMeta = await this.gql<{
      fileUpload: { uploadFile: { uploadUrl: string; assetUrl: string; headers: { key: string; value: string }[] } };
    }>(
      `mutation($contentType: String!, $filename: String!, $size: Int!) {
        fileUpload(contentType: $contentType, filename: $filename, size: $size) {
          uploadFile { uploadUrl assetUrl headers { key value } }
        }
      }`,
      { contentType: "application/zip", filename: upload.fileName, size },
    );
    const { uploadUrl, assetUrl, headers } = uploadMeta.fileUpload.uploadFile;
    const headerMap: Record<string, string> = { "Content-Type": "application/zip" };
    for (const h of headers) headerMap[h.key] = h.value;
    await fetch(uploadUrl, { method: "PUT", headers: headerMap, body: bytes });

    await this.gql(
      `mutation($issueId: String!, $url: String!, $title: String!) {
        attachmentCreate(input: { issueId: $issueId, url: $url, title: $title }) { success }
      }`,
      { issueId: id, url: assetUrl, title: upload.fileName },
    );
    return { url: assetUrl };
  }

  private async findStateByCategory(category: "started" | "completed"): Promise<string> {
    const data = await this.gql<{ workflowStates: { nodes: { id: string; type: string }[] } }>(
      `query($team: ID!) {
        workflowStates(filter: { team: { id: { eq: $team } } }) { nodes { id type } }
      }`,
      { team: this.cfg.teamId },
    );
    const match = data.workflowStates.nodes.find((s) => s.type === category);
    if (!match) throw new Error(`No workflow state of type "${category}" found for team ${this.cfg.teamId}.`);
    return match.id;
  }

  async markInProgress(id: string): Promise<void> {
    const stateId = await this.findStateByCategory("started");
    await this.gql(
      `mutation($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }`,
      { id, stateId },
    );
  }

  async markResolved(id: string): Promise<void> {
    const stateId = await this.findStateByCategory("completed");
    await this.gql(
      `mutation($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }`,
      { id, stateId },
    );
  }
}
