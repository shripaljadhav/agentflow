import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { AttachmentUpload, Ticket, TicketRef, TrackerAdapter, TriageLabel } from "./types.js";

const exec = promisify(execFile);

/** Runs a command, writes `input` to its stdin, and resolves with trimmed stdout. */
function execWithStdin(cmd: string, args: string[], input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`${cmd} ${args.join(" ")} exited ${code}: ${stderr}`));
    });
    child.on("error", reject);
    child.stdin.end(input);
  });
}

/**
 * GitHub Issues adapter. Shells out to the `gh` CLI rather than calling the REST
 * API directly, so it inherits whatever auth the host machine already has
 * (`gh auth login`) instead of AgentFlow having to manage its own PAT.
 *
 * Canonical labels are used verbatim as GitHub labels (`ready-for-agent`, etc.) —
 * create them once per repo with `gh label create`, which `agentflow init --tracker github`
 * does for you.
 */
export class GitHubAdapter implements TrackerAdapter {
  readonly name = "github";

  constructor(private readonly repo: string) {
    // repo is "owner/name", matching `gh --repo`.
  }

  private async gh(args: string[]): Promise<string> {
    const { stdout } = await exec("gh", [...args, "--repo", this.repo]);
    return stdout.trim();
  }

  async checkAccess() {
    try {
      await exec("gh", ["repo", "view", this.repo, "--json", "name"]);
      return { ok: true as const };
    } catch (err) {
      return { ok: false as const, reason: `gh cannot reach ${this.repo}: ${(err as Error).message}` };
    }
  }

  async getTicket(id: string): Promise<Ticket> {
    const json = await this.gh([
      "issue",
      "view",
      id,
      "--json",
      "number,title,body,labels,state,assignees,url",
    ]);
    const data = JSON.parse(json);
    return {
      id: String(data.number),
      url: data.url,
      title: data.title,
      description: data.body ?? "",
      labels: (data.labels ?? []).map((l: { name: string }) => l.name),
      state: data.state,
      assignee: data.assignees?.[0]?.login,
    };
  }

  async listByLabel(label: TriageLabel): Promise<TicketRef[]> {
    const json = await this.gh([
      "issue",
      "list",
      "--label",
      label,
      "--state",
      "open",
      "--json",
      "number,url",
    ]);
    const data = JSON.parse(json) as { number: number; url: string }[];
    return data.map((d) => ({ id: String(d.number), url: d.url }));
  }

  async addLabel(id: string, label: TriageLabel): Promise<void> {
    await this.gh(["issue", "edit", id, "--add-label", label]);
  }

  async removeLabel(id: string, label: TriageLabel): Promise<void> {
    await this.gh(["issue", "edit", id, "--remove-label", label]);
  }

  async addComment(id: string, body: string): Promise<void> {
    await this.gh(["issue", "comment", id, "--body", body]);
  }

  async attachFile(id: string, upload: AttachmentUpload): Promise<{ url?: string }> {
    // GitHub Issues has no attachment API over `gh`. Build the evidence commit
    // purely with git plumbing (hash-object / mktree / commit-tree) and push
    // that commit straight to a new branch ref — HEAD, the index, and the
    // working directory are never touched, so this is safe to run from inside
    // whatever branch the caller currently has checked out.
    const blobSha = (await exec("git", ["hash-object", "-w", upload.filePath])).stdout.trim();
    const treeSha = await execWithStdin("git", ["mktree"], `100644 blob ${blobSha}\t${upload.fileName}\n`);
    const commitSha = (
      await exec("git", ["commit-tree", treeSha, "-m", `agentflow: evidence for #${id}`])
    ).stdout.trim();
    const branch = `agentflow-evidence/${id}/${Date.now()}`;
    await exec("git", ["push", "origin", `${commitSha}:refs/heads/${branch}`]);
    const url = `https://github.com/${this.repo}/blob/${branch}/${upload.fileName}`;
    return { url };
  }

  async markInProgress(id: string): Promise<void> {
    // GitHub Issues has no native "in progress" state short of Projects v2;
    // the label swap is the portable signal everyone can see without Projects access.
    await this.removeLabel(id, "ready-for-agent").catch(() => undefined);
    await this.gh(["issue", "edit", id, "--add-label", "in-progress"]).catch(() => undefined);
  }

  async markResolved(id: string): Promise<void> {
    await this.gh(["issue", "close", id, "--reason", "completed"]);
  }
}
