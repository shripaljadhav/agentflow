# AgentFlow

A ticket-driven, evidence-gated development loop an AI coding agent can run unattended:

1. A ticket tagged `ready-for-agent` means "fully specified, no clarification needed."
2. The agent reads your project's vocabulary (`CONTEXT.md`) and past decisions (`docs/adr/`),
   then implements the ticket — never redefining what it asks for.
3. Nothing is marked done until `agentflow proof` has driven a real browser through the
   ticket's acceptance criteria, recorded video + a full trace, and that evidence has been
   verified and attached to the ticket.

This is a generalized, open-source re-implementation of a pattern observed in production use
on another project (Azure DevOps + a commercial `visual-agent` CLI). AgentFlow reproduces the
same loop with: a pluggable tracker adapter (ships with GitHub Issues, Jira, Linear, and Azure
DevOps Boards — add your own in one file), and a Playwright-based proof runner instead of a
licensed third-party service, so the whole loop is self-hostable with no external dependency
beyond the tracker itself.

## What's in here

| Path | What it is |
|---|---|
| [`skills/agentflow/SKILL.md`](skills/agentflow/SKILL.md) | The Claude Code skill — load this into a project (or a Claude Code plugin install) and an agent knows the whole workflow. |
| [`src/cli.ts`](src/cli.ts) | The `agentflow` CLI: `init`, `ticket …`, `proof …`. |
| [`src/trackers/`](src/trackers/) | The tracker adapter interface + GitHub/Jira/Linear/Azure DevOps implementations. |
| [`src/proof/`](src/proof/) | The Playwright-based proof runner, evidence bundler, and local verifier. |
| [`templates/`](templates/) | What `agentflow init` writes into a target project (`AGENTS.md`, `CONTEXT.md`, `docs/adr/`, `docs/agents/*.md`). |
| [`examples/acceptance.example.yaml`](examples/acceptance.example.yaml) | A starting point for writing your own acceptance specs. |

## Quick start

```bash
npm install
npx playwright install chromium   # one-time browser download

# In the target project you want this workflow on:
cd /path/to/your/project
node /path/to/agentflow/bin/agentflow init \
  --tracker github \
  --project-name "Your Project" \
  --app-url http://localhost:3000 \
  --dev-stack-command "docker compose up" \
  --tracker-config '{"repo":"your-org/your-repo"}'
```

This writes `agentflow.config.json`, `AGENTS.md`, `CONTEXT.md`, `docs/adr/0000-template.md`,
and `docs/agents/{issue-tracker,triage-labels,domain,proof}.md` into the target project —
never overwriting a file that already exists there.

From then on, point an AI coding agent at the project with the `agentflow` skill loaded (see
[Installing the skill](#installing-the-skill)) and tell it to pick up a `ready-for-agent`
ticket. See [`docs/getting-started.md`](docs/getting-started.md) for the full walkthrough.

## Installing the skill

Copy or symlink `skills/agentflow` into the target environment's skills directory (for Claude
Code: `.claude/skills/agentflow`), or package this repo as a plugin per
`.claude-plugin/plugin.json` — **verify that manifest against your Claude Code version's
current plugin schema before publishing it to a marketplace**; it's written to the shape
documented at the time this was built and may need adjusting as that schema evolves.

## Adding a tracker this doesn't ship with

Implement [`TrackerAdapter`](src/trackers/types.ts) in one new file under `src/trackers/`, map
the five canonical labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`,
`wontfix`) onto that tracker's native label/tag/state mechanism, and add one case to
[`src/trackers/registry.ts`](src/trackers/registry.ts). Nothing else in the CLI, the proof
runner, or the skill needs to change — see [`docs/tracker-adapters.md`](docs/tracker-adapters.md).

## Honest limitations (read before trusting this in place of the commercial version)

- **`proof verify` is a local integrity check**, not a tamper-proof third-party attestation.
  It confirms the video/trace exist, are non-empty, and match the recorded verdict — it does
  not prove the session wasn't replayed or doctored by someone with filesystem access. If your
  org needs that stronger guarantee, pair it with uploading the raw session directory to
  storage you don't control, and treat that upload — not the local `verified: true` — as the
  real gate.
- **The locator vocabulary is a close analogue, not a byte-for-byte reimplementation**, of the
  `tag`/`role`/`name`/`text`/`testId`/`hrefIncludes`/`inputType`/`nthOf` rules it was modeled
  on. Expect to extend `src/proof/runner.ts`'s `buildLocator` for cases it doesn't yet handle.
  cleanly.
- **GitHub Issues has no native attachment API**, so evidence there is pushed to an orphan git
  branch and linked rather than attached the way Jira/Linear/Azure DevOps can do directly. If
  your repo's branch protection or size limits make that unworkable, swap in your own storage
  (S3, a Gist, etc.) in `src/trackers/github.ts`'s `attachFile`.
- **`ticket create` is a stub** — ticket creation conventions (templates, required fields,
  hierarchy) vary too much per tracker/org to generalize safely; use your tracker's native
  create flow, or fill this in for your own adapter.
