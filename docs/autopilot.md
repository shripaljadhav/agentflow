# Autopilot: from ticket to production without anyone running commands

The autopilot strings AgentFlow's pieces into one loop that works the tracker on its own. It
works with any tracker and any coding agent that can run headless. This page covers all of it:
triage, the queue, building, the independent checks, merging, releasing, and starting a new
project from an idea.

```bash
agentflow new "an app where dog walkers share routes" --dir walk-share \
  --tracker github --tracker-config '{"repo":"you/walk-share"}' --autopilot-level merge
agentflow queue            # what it would do next, and what's waiting
agentflow autopilot        # one cycle: triage, then the whole queue
agentflow autopilot --watch --interval 5
```

## What one cycle does

1. **Triage** (`agentflow triage`). Every ticket labelled `needs-triage` is read by Claude,
   together with `CONTEXT.md`, the product brief and the architecture doc. One of four things
   happens, written on the ticket:
   - **ready**: testable acceptance criteria (and reproduction steps for bugs) are added to
     the description, bugs get the `bug` label, and it's tagged `ready-for-agent`. Small gaps are
     filled with conventional choices, each listed as an assumption in a comment.
   - **needs-info**: the exact questions only a person can answer are posted, and it's tagged
     `needs-info`. Once someone answers, move it back to `needs-triage`.
   - **split**: a ticket too big for one pull request becomes 2–8 stories, each ready to build,
     linked to the original. A crash mid-split resumes without duplicates.
   - **needs-human**: payments, security controls, deleting user data, legal text,
     infrastructure, spending money, or anything irreversible goes to `ready-for-human`.
2. **Pick** (`agentflow queue`). Tickets tagged `ready-for-agent`, in the configured sprint
   (`autopilot.iteration`: a Jira sprint, Linear cycle, Azure DevOps iteration path or GitHub
   milestone), whose dependencies are all done (from seeded plans and `Depends on:` lines),
   most urgent first (the tracker's priority field, or `P0`–`P4` / `priority: high` labels),
   then in plan order. One ticket at a time; a lock stops two autopilots sharing a repository.
3. **Build.** A branch `agentflow/<id>-<title>` is made from the base branch, and the coding
   agent runs headless with a prompt holding the ticket, the rules, and the exact path for the
   acceptance spec. For bugs, it must record the spec failing before it changes any code.
4. **Check, independently.** The agent's word counts for nothing. The autopilot commits the
   work and runs `agentflow gate` itself: the project's checks, plus every acceptance spec ever
   proven (now including this ticket's), on every platform. Then it applies every
   `ticket resolve` rule: every platform proven, the gate passed on this exact code, the spec
   is in the suite, and for bugs a failing run from before the fix. If anything fails, the
   agent gets the failures verbatim and another try (`maxAttempts`, default 2). If it still
   fails, the ticket goes to `ready-for-human` with the reasons, and the work stays on its branch.
5. **Ship**, as far as `autopilot.level` allows:

| Level | After the checks pass |
|---|---|
| `assist` (default) | Pushes the branch and opens a pull request with the evidence. A person merges. |
| `merge` | Brings in the latest base (re-running the gate if it moved; a conflict goes to a person), merges, and closes the ticket with an evidence comment. |
| `full` | Also releases to each environment in order, checks it there, rolls back if production fails, and closes the ticket only once it's live. |

A change that touches any of `autopilot.humanReviewPaths` always stops at a pull request.

## Releasing (`agentflow deploy`, `agentflow release`)

```json
"environments": {
  "staging":    { "deploy": "./scripts/deploy.sh staging", "url": "https://staging.example.com" },
  "production": { "deploy": "./scripts/deploy.sh production", "url": "https://example.com",
                  "rollback": "./scripts/deploy.sh production --to $AGENTFLOW_PREVIOUS_COMMIT" }
}
```

`agentflow deploy <env>` runs the deploy command (with `AGENTFLOW_COMMIT`,
`AGENTFLOW_PREVIOUS_COMMIT` and `AGENTFLOW_ENVIRONMENT` set), waits for the url, then replays
the regression suite against it:

- **Staging** (or any environment not named prod*): every spec.
- **Production**: only specs with `smoke: true`. Mark specs that are read-only or only touch
  test data; specs that create real records shouldn't run against production.

If those fail and a `rollback` is set, it rolls back and replays the same specs to confirm the
previous release is healthy. The last good commit per environment is kept as the git tag
`agentflow-deployed-<env>` (pushed if there's a remote). `agentflow release` deploys to every
environment in order and stops at the first failure.

AgentFlow doesn't host anything: the deploy and rollback commands are yours (a script, `vercel
deploy`, `fly deploy`, `kubectl`, ...). Setting those up, and the accounts behind them, is a
person's job.

## Starting from nothing (`agentflow new`)

`agentflow new "<idea>" --dir <folder> --tracker ...` creates the repository, sets up AgentFlow
(rulebook, gate, autopilot, and on GitHub the workflows and issue forms), writes the brief,
architecture, ADRs and plan with Claude, and puts a **foundation story** first: a running,
tested skeleton with its dev and test commands recorded in `agentflow.config.json`. Every
other story without a dependency waits for it, so the first thing the autopilot builds is
something it can prove against. It asks before creating tickets (`--yes` skips the question;
`--go` runs the autopilot straight after).

## Running it unattended

- **GitHub**: `init --with-autopilot` (or `agentflow new`) writes
  `.github/workflows/agentflow-autopilot.yml`. It runs when a ticket is labelled `needs-triage`
  or `ready-for-agent`, and hourly. Needs the `ANTHROPIC_API_KEY` secret, and an
  `AGENTFLOW_TOKEN` secret (a fine-grained token with contents, pull requests and issues
  read/write) so the pull requests it opens trigger the gate workflow. The issue forms label new
  bugs and features `needs-triage`, so they enter the loop by themselves.
- **Jira, Linear, Azure DevOps** (or any CI): run `agentflow autopilot --watch` on a machine
  with the repository checked out, or `agentflow autopilot` on a schedule. Make new tickets
  arrive with the `needs-triage` label (a tracker automation rule).

## The coding agent

`autopilot.agent.preset` is `claude` (default), `codex`, `cursor` or `gemini`, or set
`autopilot.agent.command` to anything that reads the prompt from `$AGENTFLOW_PROMPT_FILE`
(`$AGENTFLOW_TICKET` and `$AGENTFLOW_SPEC` are set too). The presets follow each tool's
documented headless mode; check them against the version you have installed.

## What it will not do

- Merge or close anything that didn't pass every check it ran itself.
- Edit, weaken or retire earlier specs to get past the gate (it's told not to, and a weakened
  spec in a pull request is there for a reviewer to see).
- Start over uncommitted work in the repository.
- Decide sensitive things: those go to a person at triage, and sensitive paths never merge
  without review.
- Guarantee nothing ever breaks. It catches what the checks and specs cover, and the suite
  grows with every ticket. Coverage of a brand-new project starts small.
