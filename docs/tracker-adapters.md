# Tracker adapters

Everything AgentFlow does to a tracker goes through the `TrackerAdapter` interface in
[`src/trackers/types.ts`](../src/trackers/types.ts):

```ts
interface TrackerAdapter {
  name: string;
  checkAccess(): Promise<{ ok: true } | { ok: false; reason: string }>;
  getTicket(id: string): Promise<Ticket>;
  listByLabel(label: TriageLabel): Promise<TicketRef[]>;
  addLabel(id: string, label: TriageLabel): Promise<void>;
  removeLabel(id: string, label: TriageLabel): Promise<void>;
  addComment(id: string, body: string): Promise<void>;
  attachFile(id: string, upload: AttachmentUpload): Promise<{ url?: string }>;
  markInProgress(id: string): Promise<void>;
  markResolved(id: string): Promise<void>;
}
```

## Built-in adapters

| Tracker | File | Auth | Notes |
|---|---|---|---|
| GitHub Issues | [`github.ts`](../src/trackers/github.ts) | `gh auth login` (reused, not managed by AgentFlow) | Attachments pushed to an orphan evidence branch and linked — no native attachment API. |
| Azure DevOps Boards | [`azure-devops.ts`](../src/trackers/azure-devops.ts) | `az login` (human-run, interactive) | Canonical labels map to ADO "tags" (`System.Tags`, semicolon-joined). |
| Jira Cloud | [`jira.ts`](../src/trackers/jira.ts) | `JIRA_EMAIL` + `JIRA_API_TOKEN` env vars | `markInProgress`/`markResolved` look up the matching workflow transition by name — override via `trackerConfig.inProgressTransition`/`doneTransition` if your project's workflow uses different names. |
| Linear | [`linear.ts`](../src/trackers/linear.ts) | `LINEAR_API_KEY` env var | `markInProgress`/`markResolved` pick the first workflow state of type `started`/`completed` for the configured team — no name matching needed since Linear exposes state categories directly. |

## Adding one that isn't listed

1. Create `src/trackers/<name>.ts` implementing `TrackerAdapter`.
2. Decide how the five canonical labels (`needs-triage`, `needs-info`, `ready-for-agent`,
   `ready-for-human`, `wontfix`) map onto that tracker's native mechanism — a label, a tag, a
   custom field, whatever it has.
3. Add one `case "<name>":` to [`src/trackers/registry.ts`](../src/trackers/registry.ts).
4. Document any required `trackerConfig` fields and environment variables in this file.

Nothing in `src/cli.ts`, `src/proof/`, or the skill needs to change — they only ever call
through the interface.
