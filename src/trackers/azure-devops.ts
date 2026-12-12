import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import type { AttachmentUpload, CreateTicketInput, Ticket, TicketRef, TrackerAdapter, TriageLabel } from "./types.js";

const WORK_ITEM_TYPE: Record<CreateTicketInput["kind"], string> = {
  epic: "Epic",
  feature: "Feature",
  story: "User Story",
};

const exec = promisify(execFile);

export interface AzureDevOpsConfig {
  organization: string; // e.g. https://dev.azure.com/match-best
  project: string; // e.g. mbg-fms
  /** Azure AD resource id used to mint an access token for the REST attachment API. */
  resourceId?: string;
}

/**
 * Azure DevOps Boards adapter, shelling out to `az boards` (same tool mbg-fms's own
 * docs/agents/issue-tracker.md documents). Canonical triage labels map to ADO "tags".
 *
 * Auth note, carried over deliberately from mbg-fms's own playbook: `az login` is
 * interactive AAD sign-in. AgentFlow never attempts to run it itself — if a command
 * fails with an auth error, it surfaces that to whoever is driving it rather than
 * falling back to a PAT or switching tenants on its own.
 */
export class AzureDevOpsAdapter implements TrackerAdapter {
  readonly name = "azure-devops";

  constructor(private readonly cfg: AzureDevOpsConfig) {}

  private async az(args: string[]): Promise<string> {
    const { stdout } = await exec("az", [
      ...args,
      "--organization",
      this.cfg.organization,
      ...(args[0] === "boards" ? ["--project", this.cfg.project] : []),
    ]);
    return stdout.trim();
  }

  async checkAccess() {
    try {
      await this.az(["devops", "project", "list"]);
      return { ok: true as const };
    } catch (err) {
      return {
        ok: false as const,
        reason:
          `az cannot reach ${this.cfg.organization}/${this.cfg.project}: ${(err as Error).message}. ` +
          `A human needs to run "az login" first — this adapter never attempts sign-in itself.`,
      };
    }
  }

  async createTicket(input: CreateTicketInput): Promise<TicketRef> {
    // Azure DevOps has real, native Epic/Feature/User Story types and a real
    // parent relation — the closest built-in fit of the four trackers.
    const json = await this.az([
      "boards",
      "work-item",
      "create",
      "--type",
      WORK_ITEM_TYPE[input.kind],
      "--title",
      input.title,
      "--description",
      input.body,
      ...(input.labels?.length ? ["--fields", `System.Tags=${input.labels.join(";")}`] : []),
      "-o",
      "json",
    ]);
    const data = JSON.parse(json);
    const id = String(data.id);
    if (input.parentId) {
      await this.az(["boards", "work-item", "relation", "add", "--id", id, "--relation-type", "parent", "--target-id", input.parentId]);
    }
    return { id, url: data._links?.html?.href };
  }

  async linkDependency(id: string, dependsOnId: string): Promise<void> {
    // System.LinkTypes.Dependency-Reverse — "Predecessor" in the mbg-fms
    // convention this adapter was modeled on: id (Successor) is blocked by
    // dependsOnId (Predecessor).
    await this.az(["boards", "work-item", "relation", "add", "--id", id, "--relation-type", "predecessor", "--target-id", dependsOnId]);
  }

  async getTicket(id: string): Promise<Ticket> {
    const json = await this.az(["boards", "work-item", "show", "--id", id, "-o", "json"]);
    const data = JSON.parse(json);
    const fields = data.fields ?? {};
    return {
      id: String(data.id),
      url: data._links?.html?.href,
      title: fields["System.Title"],
      description: fields["System.Description"] ?? "",
      labels: (fields["System.Tags"] ?? "")
        .split(";")
        .map((t: string) => t.trim())
        .filter(Boolean),
      state: fields["System.State"],
      assignee: fields["System.AssignedTo"]?.displayName,
      type: fields["System.WorkItemType"],
      iteration: fields["System.IterationPath"],
      priority: fields["Microsoft.VSTS.Common.Priority"] ?? undefined,
    };
  }

  async listByLabel(label: TriageLabel): Promise<TicketRef[]> {
    const wiql = `SELECT [System.Id] FROM WorkItems WHERE [System.Tags] CONTAINS '${label}' AND [System.State] <> 'Closed' AND [System.State] <> 'Removed'`;
    const json = await this.az(["boards", "query", "--wiql", wiql, "-o", "json"]);
    const data = JSON.parse(json) as { id: number }[];
    return data.map((d) => ({
      id: String(d.id),
      url: `${this.cfg.organization}/${this.cfg.project}/_workitems/edit/${d.id}`,
    }));
  }

  private async setTags(id: string, tags: string[]): Promise<void> {
    await this.az(["boards", "work-item", "update", "--id", id, "--fields", `System.Tags=${tags.join(";")}`]);
  }

  private async currentTags(id: string): Promise<string[]> {
    return (await this.getTicket(id)).labels;
  }

  async addLabel(id: string, label: string): Promise<void> {
    const tags = await this.currentTags(id);
    if (!tags.includes(label)) await this.setTags(id, [...tags, label]);
  }

  async removeLabel(id: string, label: string): Promise<void> {
    const tags = await this.currentTags(id);
    await this.setTags(id, tags.filter((t) => t !== label));
  }

  async updateDescription(id: string, body: string): Promise<void> {
    // The description field is HTML: keep markup that's already there and turn
    // the Markdown's line breaks into <br> so it doesn't collapse into one line.
    await this.az(["boards", "work-item", "update", "--id", id, "--description", body.replace(/\n/g, "<br>"), "-o", "none"]);
  }

  async addComment(id: string, body: string): Promise<void> {
    // `az boards work-item update` doesn't post discussion comments; use the REST
    // comments endpoint directly, same pattern as mbg-fms's AGENTS.md.
    const token = await this.accessToken();
    await fetch(
      `${this.cfg.organization}/${this.cfg.project}/_apis/wit/workItems/${id}/comments?api-version=7.1-preview.4`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text: body }),
      },
    );
  }

  async attachFile(id: string, upload: AttachmentUpload): Promise<{ url?: string }> {
    const token = await this.accessToken();
    const bytes = await readFile(upload.filePath);
    const uploadRes = await fetch(
      `${this.cfg.organization}/${this.cfg.project}/_apis/wit/attachments?fileName=${encodeURIComponent(upload.fileName)}&api-version=7.1`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
        body: bytes,
      },
    );
    const uploaded = (await uploadRes.json()) as { url: string };
    await fetch(
      `${this.cfg.organization}/${this.cfg.project}/_apis/wit/workitems/${id}?api-version=7.1`,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json-patch+json" },
        body: JSON.stringify([
          {
            op: "add",
            path: "/relations/-",
            value: { rel: "AttachedFile", url: uploaded.url, attributes: { comment: "agentflow proof evidence" } },
          },
        ]),
      },
    );
    return { url: uploaded.url };
  }

  async markInProgress(id: string): Promise<void> {
    await this.az(["boards", "work-item", "update", "--id", id, "--state", "Active"]);
  }

  async markResolved(id: string): Promise<void> {
    await this.az(["boards", "work-item", "update", "--id", id, "--state", "Resolved"]);
  }

  private async accessToken(): Promise<string> {
    const resource = this.cfg.resourceId ?? "499b84ac-1321-427f-aa17-267ca6975798"; // ADO's own resource id
    const { stdout } = await exec("az", [
      "account",
      "get-access-token",
      "--resource",
      resource,
      "--query",
      "accessToken",
      "-o",
      "tsv",
    ]);
    return stdout.trim();
  }
}
