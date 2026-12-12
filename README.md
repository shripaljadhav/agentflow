# AgentFlow

**A ticket-driven, evidence-gated development loop an AI coding agent can run unattended.**

In plain language: tickets get written clearly enough that an agent doesn't need to ask
follow-up questions, the agent implements exactly what the ticket says, and nothing is ever
marked "done" until a real browser has actually clicked through the feature, recorded a video
of itself doing it, and that video is attached to the ticket. No self-certification allowed —
the tool itself refuses to close a ticket without a passing, verified recording attached.

This is a generalized, open-source re-implementation of a pattern first seen in production use
on a project that paired Azure DevOps Boards with a commercial `visual-agent` CLI. AgentFlow
reproduces the same loop for **any** tracker (GitHub Issues, Jira, Linear, Azure DevOps Boards,
or your own) with a Playwright-based proof runner instead of a licensed service, so the whole
thing is free, self-hostable, and has no dependency beyond your own tracker.

---

## Who is this for?

Pick the section that matches what you're trying to do right now:

- **["I want it to run on its own, from idea or ticket to production"](docs/autopilot.md)** — the autopilot: triage, build, prove, check nothing broke, merge, release, close.
- **["I have an idea, not a project yet"](#2-from-a-plain-language-idea-to-real-tickets)** — a product description in plain English, turned into a brief, an architecture, and real tickets.
- **["I want to add this to a project of mine"](#1-adding-agentflow-to-your-project)** — most people with an existing codebase start here.
- **["I'm an AI coding agent, and someone pointed me at this repo"](#3-if-youre-an-ai-agent)**
- **["My tracker isn't GitHub/Jira/Linear/Azure DevOps"](#4-adding-a-tracker-this-doesnt-ship-with)**
- **["I want to understand how it works under the hood / contribute"](#5-how-it-works-under-the-hood)**

---

## 0. Install AgentFlow itself

This is a one-time setup on your machine (or CI runner) — you do this once, not once per
project.

```bash
git clone https://github.com/shripaljadhav/agentflow.git
cd agentflow
npm install
npx playwright install chromium   # one-time browser download, needed for `agentflow proof`
npm link                          # makes the `agentflow` command work from any folder
```

After `npm link`, open a **new** terminal and confirm it worked:

```bash
agentflow --help
```

If that prints a list of commands from any folder (not just this one), you're set. If you'd
rather not run `npm link`, every command below also works by calling the binary via its full
path instead: `node /path/to/agentflow/bin/agentflow <command>`.

---

## 1. Adding AgentFlow to your project

Works on a brand-new project or one with years of history — it only ever creates files that
don't already exist, and tells you which ones it left alone.

### Step 1 — Run `init` from inside your project

```bash
cd ~/code/your-project

agentflow init \
  --tracker github \
  --project-name "Your Project" \
  --app-url http://localhost:3000 \
  --dev-stack-command "docker compose up" \
  --tracker-config '{"repo":"your-org/your-repo"}' \
  --platforms web-desktop,web-mobile
```

`--platforms` lists where your product has to work: `web-desktop`, `web-mobile`,
`web-tablet`, `web-large`. Every ticket then has to be proven on each of them before it can be
resolved (see [Proving on every platform](#proving-on-every-platform)). Leave it out and one
desktop proof is enough.

Using Cursor, Claude Code, Copilot or Gemini CLI? Add `--agents cursor` (or a comma-separated
list, or `all`) so each tool loads the rules automatically. See
[Using it with Cursor, Copilot and other AI tools](#using-it-with-cursor-copilot-and-other-ai-tools).

`--tracker` is one of `github`, `jira`, `linear`, `azure-devops`. The right shape for
`--tracker-config` depends on which one:

| Tracker | `--tracker-config` JSON | Extra env vars needed |
|---|---|---|
| `github` | `{"repo": "owner/name"}` | none — reuses your existing `gh auth login` session |
| `azure-devops` | `{"organization": "https://dev.azure.com/org", "project": "project-name"}` | none — reuses your existing `az login` session |
| `jira` | `{"baseUrl": "https://org.atlassian.net", "projectKey": "KEY"}` | `JIRA_EMAIL`, `JIRA_API_TOKEN` |
| `linear` | `{"teamId": "team-id-or-key"}` | `LINEAR_API_KEY` |

This writes 11 files into your project and never touches anything already there:

```
AGENTS.md                        ← the rulebook an agent reads first
CONTEXT.md                       ← your project's glossary (starts empty, fills in over time)
docs/adr/0000-template.md        ← copy this to record a real decision
docs/agents/issue-tracker.md     ← how to talk to your tracker through agentflow
docs/agents/triage-labels.md     ← what the 5 canonical labels mean
docs/agents/domain.md            ← how to use CONTEXT.md/ADRs before coding
docs/agents/proof.md             ← how to write and run an acceptance spec
docs/product-brief.md            ← starting from an idea? fill this in first (see section 2)
docs/architecture.md             ← the system's moving parts and key decisions
docs/idea-to-production.md       ← the full idea -> plan -> tickets walkthrough
agentflow.config.json            ← the settings you just passed, saved for next time
```

### Step 2 — Create your five triage labels on the tracker (one-time, per repo)

AgentFlow speaks in five canonical labels no matter which tracker you use:
`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. Create them with
your tracker's own tooling, e.g. for GitHub:

```bash
gh label create ready-for-agent --color "0E8A16" --description "Fully specified, ready for an AFK agent"
gh label create needs-triage    --color "D93F0B" --description "Maintainer needs to evaluate this issue"
gh label create needs-info      --color "FBCA04" --description "Waiting on reporter for more information"
gh label create ready-for-human --color "1D76DB" --description "Requires human implementation"
gh label create wontfix         --color "FFFFFF" --description "Will not be actioned"
```

(Jira/Linear/Azure DevOps don't need this step — those labels/tags get created automatically
the first time AgentFlow applies them.)

### Step 3 — Write a real ticket, tag it `ready-for-agent`

A ticket an agent can pick up unattended needs, at minimum: what already exists, what's
missing, and acceptance criteria written as `Given / when / then`. See
[`docs/agents/issue-tracker.md`](templates/docs/agents/issue-tracker.md.tmpl) (generated into
your project by `init`) for the exact shape.

### Step 4 — Point an agent at it, or do the loop yourself

```bash
agentflow ticket list --label ready-for-agent     # find work
agentflow ticket show <id>                        # read it fully
agentflow ticket claim <id>                       # marks it in-progress on the real tracker
```

Implement the change. Then write an acceptance spec (copy
[`examples/acceptance.example.yaml`](examples/acceptance.example.yaml)) describing the ticket's
criteria as browser steps, and run the proof:

```bash
agentflow proof run docs/evidence/<ticket-id>-<slug>/acceptance.yaml --headless=false
```

Watch it the first few times — that's how you catch a spec that technically passes against the
wrong element. Once it passes:

```bash
agentflow proof verify <sessionId>                        # must print "verified": true
agentflow ticket attach-evidence <ticket-id> <sessionId>  # attaches video+trace, posts a verdict comment
agentflow gate                                            # checks nothing else broke (below)
agentflow ticket resolve <ticket-id> --session <sessionId>
```

That last command **physically refuses to run** unless the session you point it at passed and
verified, and the gate passed on the code you're shipping. This isn't a convention you have to
remember; it's enforced in the code ([`src/gate/resolve.ts`](src/gate/resolve.ts)).

### Making sure nothing else broke

Every acceptance spec stays in `docs/evidence/` after its ticket is done, and together they form
a **regression suite** that grows with the product. `agentflow gate` runs the project's own
checks (tests, type checks, linters; `init` finds the ones you already have), then replays the
whole suite on every platform, starting the app first if it isn't running. A ticket can only be
resolved after a passing gate on exactly the code being shipped, and with its own spec in the
suite so the feature stays protected from then on.

```bash
agentflow gate          # project checks + every spec ever proven, on every platform
agentflow gate --list   # what's in the suite
```

Add `--with-gate-ci` to `init` to run the gate on every pull request in GitHub Actions; make it a
required check so nothing merges past it.

**Bugs have to fail first.** For a ticket labelled `bug`, run its spec before changing any code
(it must fail), fix the bug, run the same spec again (it must pass), and resolve with both:
`agentflow ticket resolve <id> --before <failing> --session <passing>`. A test that never failed
proves nothing about the bug. Full rules: [`docs/proof-cli.md`](docs/proof-cli.md#agentflow-gate).

### Proving on every platform

One acceptance spec runs once per target, each with its own browser, video and trace. By
default that's one target per platform in `agentflow.config.json`; to pick the devices
yourself, list them in the spec:

```yaml
targets:                       # optional: leave out to use agentflow.config.json "platforms"
  - { device: "Pixel 7" }                       # web-mobile
  - { device: "iPad Pro 11" }                   # web-tablet
  - { viewport: [1440, 900] }                   # web-desktop
  - { viewport: [2560, 1440] }                  # web-large
  # - { device: "iPhone 15", browser: webkit }  # Safari engine: npx playwright install webkit
```

A step that only applies to some screens (opening a mobile menu, say) takes
`only: [web-mobile]`. Every target runs even if one fails, so one run shows every broken
platform. `ticket resolve` refuses until every platform the ticket affects has a verified
pass: the ticket's own `Prove on:` line (written by `plan seed` for platform-specific
stories), or else every platform in the config. Full reference:
[`docs/proof-cli.md`](docs/proof-cli.md#platforms-and-devices).

Native iOS/Android apps and TV apps can't be proven yet. This covers web products on every
screen size, not native apps.

### A ticket with no browser surface?

Backend-only work (an engine, a migration, infra) has nothing to click through. For those:
attach whatever evidence you do have — test output, a CI run link, logs — via
`tracker.addComment`/`attachFile` directly, say plainly in the comment why `agentflow proof`
didn't apply, and only then resolve. Never resolve with zero evidence of any kind.

### Step 5 — Optional: skip running the loop by hand entirely (GitHub only)

Everything above still needs someone to type `agentflow ticket claim` and kick the loop off.
Add `--with-auto-trigger` to `init` (or re-run it) and that stops being true for GitHub repos:
tagging an issue `ready-for-agent` fires a GitHub Actions workflow that claims it, implements
it, proves it in a real browser, attaches the evidence, opens a PR with `Closes #<id>` in the
body, and emails you either way.

```bash
agentflow init --tracker github --with-auto-trigger --base-branch main \
  --tracker-config '{"repo":"your-org/your-repo"}' \
  --app-url http://localhost:3000 --dev-stack-command "npm run dev"
```

This writes `.github/workflows/agentflow-auto.yml` plus
[`docs/runbooks/auto-trigger.md`](templates/docs/runbooks/auto-trigger.md.tmpl) explaining the
six GitHub secrets you add yourself (an Anthropic API key + SMTP creds for the email) and
exactly what it will and won't do. The one thing it deliberately never does on its own: merge
its own pull request. That click stays yours — the issue closes automatically once you do.

---

## 2. From a plain-language idea to real tickets

For a product that doesn't exist as code yet — "build me an app that..." — you describe the
idea and AgentFlow writes everything else: the product brief, the architecture, ADRs, and an
Epic → Feature → Story plan. Then it creates the tickets.

### Step 1 — Describe the idea

```bash
agentflow init --tracker github --tracker-config '{"repo":"your-org/your-repo"}'   # once
agentflow idea "an app where dog walkers share their favourite routes and rate them"
```

For a longer description, put it in a file and run `agentflow idea --file idea.md`.

This sends the idea to Claude (Claude Opus 5.5 by default; change it with `--model`) and
writes:

```
docs/product-brief.md       ← what, who, why, out of scope, assumptions, open questions
docs/architecture.md        ← system shape, stack, data model, links to the ADRs
docs/adr/0001-*.md …        ← 2–5 key decisions
docs/plan/<name>.yaml       ← Epics → Features → Stories, Given/when/then criteria, dependsOn
```

It needs Anthropic credentials. Run `ant auth login`, or set `ANTHROPIC_API_KEY`. Each run is
one API call, usually a few minutes long. A plan that breaks the rules (a duplicate id, a
missing acceptance criterion, a `dependsOn` loop) goes back to Claude to fix before anything is
written. The command refuses to overwrite a brief or architecture you wrote yourself unless you
pass `--force`.

Next it prints the plan with every **assumption Claude made** and every **open question** it
couldn't decide for you. Stories that need one of those decisions are left without
`ready-for-agent`. Then it asks:

```
Create these 23 tickets on github? [y/N]
```

**Read the assumptions before you say yes.** A one-sentence idea leaves a lot open, and Claude
fills each gap with a conventional guess (who the users are, which stack, what's out of
scope). Answer `n`, edit the plan or the docs, then run `agentflow plan seed` yourself. Pass
`--yes` to skip the question (in CI, for example), or `--no-seed` to only write the files.

Prefer to write the breakdown by hand? Skip `agentflow idea` and fill in the brief and
architecture yourself, then copy [`examples/plan.example.yaml`](examples/plan.example.yaml) to
`docs/plan/<name>.yaml`.

### Step 2 — Seed it, resumably

`agentflow idea` runs this step for you when you answer `y`. Run it yourself after editing a
plan, or to finish a seed that was interrupted:

```bash
agentflow plan seed docs/plan/<name>.yaml
```

This creates every epic, feature, and story as a real ticket on your tracker, in the right
hierarchy, with your dependency links applied, and `ready-for-agent` on every fully-specified
story. **Interrupt it however you like — kill the process, close the laptop, let a token
expire mid-run — and just run the exact same command again.** Every single creation and link is
checkpointed to a `<planfile>.state.json` file the instant it happens, not batched at the end,
so already-created tickets are detected and skipped; nothing is ever duplicated.

### Step 3 — Check progress from anywhere, any time

```bash
agentflow plan status docs/plan/<name>.yaml
```

This is the actual answer to "if a session dies, how do we pick back up?" — a brand-new
session, with zero memory of anything that happened before, runs this one command and sees
exactly what's created, what's done, what's blocked on an unfinished dependency, and what's
still pending creation, read live from the plan file and the real tracker:

```
[epic] E1 #2 Notifications — OPEN
  [feature] F1.1 #3 Basic notification list — OPEN
    [story] S1.1.1 #4 Show a notification bell with an unread count — OPEN
    [story] S1.1.2 #5 Open the notification list and mark all as read — OPEN [blocked by: S1.1.1]

0/2 stories done, 2/2 created, 0 not yet created.
```

### Step 4 — Work it exactly like section 1 above

From here it's the same `ticket list --label ready-for-agent` → claim → implement →
`proof run` → verify → attach → resolve loop as any other project, one unblocked story at a
time — `plan status`'s `blocked by` column tells you which stories aren't safe to start yet.

---

## 2½. Let it run on its own: the autopilot

Everything above can run without anyone typing commands:

```bash
agentflow init ... --with-autopilot --autopilot-level merge   # or: agentflow new "<idea>" --dir app ...
agentflow autopilot --watch
```

Each cycle **triages** new tickets (adds testable criteria, asks questions, splits big ones, or
hands sensitive ones to a person), **picks** the next unblocked ticket by priority and sprint,
has your **coding agent** (Claude Code, Codex, Cursor or Gemini CLI) build it on a branch,
**checks it independently** (its own proof replay plus the full regression gate; failures go
back to the agent for another try), and then opens a pull request (`assist`), merges and
closes the ticket (`merge`), or also **releases** to staging and production with live checks
and automatic rollback (`full`). Anything it can't finish goes to a person with the reasons.
Full guide: [`docs/autopilot.md`](docs/autopilot.md). Trying it for the first time? Follow
[`docs/demo-run.md`](docs/demo-run.md), a step-by-step rehearsal on a throwaway repository.

## 3. If you're an AI agent

If the project was set up with `agentflow init`, read its `AGENTS.md` first: it's the complete
rulebook, including how to turn a plain-language idea into a plan and tickets, and it's the same
whichever AI tool you are.

### Using it with Cursor, Copilot and other AI tools

Nothing in AgentFlow depends on one AI tool. The `agentflow` CLI runs from any terminal, the
"done" gate is enforced by the CLI itself, and `AGENTS.md` holds every rule. Tools differ only
in which file they read on their own, so `init --agents` writes a small pointer for each:

| `--agents` | File written | How it reaches `AGENTS.md` |
|---|---|---|
| `cursor` | `.cursor/rules/agentflow.mdc` | Always-applied rule that references `@AGENTS.md` |
| `claude` | `CLAUDE.md` | Imports it with `@AGENTS.md` |
| `copilot` | `.github/copilot-instructions.md` | Points to it and repeats the hard rules |
| `gemini` | `GEMINI.md` | Imports it with `@AGENTS.md` |

```bash
agentflow init --tracker github --tracker-config '{"repo":"you/app"}' --agents cursor,claude
```

Tools that read `AGENTS.md` natively need nothing extra. Like the rest of `init`, existing files
are never touched; if one doesn't mention `AGENTS.md`, `init` prints the line to add.

Two parts remain Claude-specific: the Claude Code skill below, and the GitHub Actions
auto-trigger (`--with-auto-trigger`), which runs Claude Code. `agentflow idea` works from any
tool's terminal, but calls Claude through the Anthropic API, so it needs Anthropic credentials.

### Claude Code skill

Load [`skills/agentflow/SKILL.md`](skills/agentflow/SKILL.md) — either by copying/symlinking
`skills/agentflow` into your skills directory (for Claude Code: `.claude/skills/agentflow`), or
via a plugin install using [`.claude-plugin/plugin.json`](.claude-plugin/plugin.json). That file
is the actual playbook: when to run `init`, how to pick up a ticket, when a proof run applies,
and three hard rules it states explicitly:

- Never invent or relax a ticket's acceptance criteria to make implementation easier.
- Never resolve a ticket without a verified, passing proof session attached (or an explicit,
  stated reason the gate doesn't apply).
- Never authenticate a tracker on the human's behalf — if a command fails on missing
  credentials, say so and stop.

---

## 4. Adding a tracker this doesn't ship with

Everything AgentFlow does to a tracker goes through one interface:
[`TrackerAdapter`](src/trackers/types.ts). To add one that isn't built in:

1. Create `src/trackers/<name>.ts` implementing `TrackerAdapter`.
2. Decide how the five canonical labels map onto that tracker's native label/tag/state
   mechanism.
3. Add one `case "<name>":` to [`src/trackers/registry.ts`](src/trackers/registry.ts).

Nothing in the CLI, the proof runner, or the skill needs to change — they only ever call
through the interface. Full reference: [`docs/tracker-adapters.md`](docs/tracker-adapters.md).

---

## 5. How it works under the hood

| Path | What it is |
|---|---|
| [`skills/agentflow/SKILL.md`](skills/agentflow/SKILL.md) | The Claude Code skill — the playbook an AI agent follows. |
| [`src/cli.ts`](src/cli.ts) | The `agentflow` CLI: `init`, `idea`, `plan …`, `ticket …`, `proof …`. |
| [`src/trackers/`](src/trackers/) | The tracker adapter interface + GitHub/Jira/Linear/Azure DevOps implementations. |
| [`src/proof/`](src/proof/) | The Playwright-based proof runner ([`runner.ts`](src/proof/runner.ts)), evidence bundler ([`evidence.ts`](src/proof/evidence.ts)), and local verifier ([`verify.ts`](src/proof/verify.ts)). |
| [`src/gate/`](src/gate/) | `agentflow gate` (project checks + regression replay, [`gate.ts`](src/gate/gate.ts)), the code fingerprint ([`git.ts`](src/gate/git.ts)), and every rule `ticket resolve` enforces ([`resolve.ts`](src/gate/resolve.ts)). |
| [`src/triage/`](src/triage/) | `agentflow triage`: Claude's decision per ticket and how it's written onto the tracker. |
| [`src/autopilot/`](src/autopilot/) | The queue ([`queue.ts`](src/autopilot/queue.ts)), the coding-agent runner and prompt ([`agent.ts`](src/autopilot/agent.ts)), git/PR handling ([`repo.ts`](src/autopilot/repo.ts)), and the per-ticket loop ([`run.ts`](src/autopilot/run.ts)). |
| [`src/deploy/`](src/deploy/) | `agentflow deploy` / `release`: deploy, replay specs on the live app, roll back. |
| [`src/new/`](src/new/) | `agentflow new`: idea to a ready-to-build repository with a foundation story first. |
| [`src/idea/`](src/idea/) | `agentflow idea`: one structured-output Claude call that writes the brief, architecture, ADRs and plan ([`generate.ts`](src/idea/generate.ts)), and the file writer that never overwrites a hand-written brief ([`write.ts`](src/idea/write.ts)). |
| [`src/plan/`](src/plan/) | The idea-to-tickets pipeline: the Epic/Feature/Story schema ([`schema.ts`](src/plan/schema.ts)), the resumable checkpoint ([`state.ts`](src/plan/state.ts)), the seed engine ([`seed.ts`](src/plan/seed.ts)), and the resume/progress report ([`status.ts`](src/plan/status.ts)). |
| [`src/init/scaffold.ts`](src/init/scaffold.ts) | The pure template-filler behind `agentflow init` — no project-scanning, just substitutes the flags you pass into the files in [`templates/`](templates/). |
| [`templates/`](templates/) | What `agentflow init` writes into a target project. |
| [`examples/acceptance.example.yaml`](examples/acceptance.example.yaml) | A starting point for writing your own acceptance specs. |
| [`examples/plan.example.yaml`](examples/plan.example.yaml) | A starting point for writing your own Epic/Feature/Story plan. |

**Important mechanical note:** apart from finding your existing test commands for the gate,
`agentflow init` does not scan your project to guess the tracker, app URL, or boot command — those are only ever whatever you pass as flags (or whatever an agent
following the skill infers from your `package.json`/`docker-compose.yml` before asking you).
The templates it writes ([`templates/AGENTS.md.tmpl`](templates/AGENTS.md.tmpl) etc.) are the
same generic rulebook for every project; only your domain-specific `CONTEXT.md` and `docs/adr/`
are meant to fill in over time, on purpose, rather than being guessed upfront.

Full command reference for the proof runner: [`docs/proof-cli.md`](docs/proof-cli.md).

### Running the tests

```bash
npm test          # unit + integration tests (node:test), ~6s
npm run typecheck # source and tests
```

The browser tests in [`test/runner.test.ts`](test/runner.test.ts) drive a real Chromium and are
skipped when it isn't installed (`npx playwright install chromium`). Nothing in the suite calls
a real tracker or the real Anthropic API: [`test/helpers.ts`](test/helpers.ts) provides an
in-memory tracker and a local stand-in for the Messages API.
Getting-started walkthrough: [`docs/getting-started.md`](docs/getting-started.md).

---

## Honest limitations (read this before trusting it in place of a commercial equivalent)

- **Phone and tablet proofs are emulated, not real devices.** Playwright reproduces a device's
  screen size, touch input, user agent and pixel density inside a desktop browser engine. That
  catches layout and interaction bugs, but not real-device quirks (an actual iOS Safari
  keyboard, OS-level gestures, device performance). Use `browser: webkit` for the closest match
  to Safari. Native iOS/Android/TV apps aren't covered at all yet.

- **`proof verify` is a local integrity check, not a tamper-proof third-party attestation.** It
  confirms the video/trace exist, are non-empty, and match the recorded verdict — it does not
  prove the session wasn't replayed or doctored by someone with filesystem access. If your org
  needs that stronger guarantee, pair it with uploading the raw session directory to storage
  you don't control, and treat that upload — not the local `verified: true` — as the real gate.
- **The locator vocabulary (`tag`/`role`/`name`/`text`/`testId`/`hrefIncludes`/`inputType`/`nthOf`)
  is a close analogue, not a byte-for-byte reimplementation**, of the rules it was modeled on.
  Extend [`src/proof/runner.ts`](src/proof/runner.ts)'s `buildLocator` for cases it doesn't
  handle yet.
- **GitHub Issues has no native attachment API**, so evidence there is pushed as a parentless
  commit to a new branch (via `git hash-object`/`mktree`/`commit-tree` — deliberately never
  touching your working tree, HEAD, or index) and linked, rather than attached the way
  Jira/Linear/Azure DevOps can do directly. If your repo's size limits make that unworkable,
  swap in your own storage (S3, a Gist, etc.) in [`src/trackers/github.ts`](src/trackers/github.ts)'s `attachFile`.
- **The standalone `ticket create` command is intentionally a stub** — ad-hoc single-ticket
  creation conventions vary too much per tracker/org to generalize safely; use your tracker's
  native create flow for a one-off ticket. (`agentflow plan seed` is different — it has a real,
  tested `createTicket` behind it, used for the structured Epic/Feature/Story pipeline.)
- **Epic/Feature/Story hierarchy is a genuinely different fit per tracker**, not a uniform
  abstraction pretending otherwise:
  - **Azure DevOps**: a real native fit — actual Epic/Feature/User Story work-item types and a
    real parent relation.
  - **GitHub Issues**: no native hierarchy at all. A `type:epic`/`type:feature`/`type:story`
    label plus a `Parent: #N` line in the body is a *soft* link, not a structural one — nothing
    stops someone from editing that text away.
  - **Jira Cloud**: no native third "feature" tier without Advanced Roadmaps. Features are
    created as plain Stories; the `parent` field reliably links a Story to an Epic, but a
    feature-as-parent-of-story link may not be honored on every Jira setup (classic/
    company-managed projects especially). Labels get their `:` replaced with `-` since Jira
    disallows colons.
  - **Linear**: the best native fit after Azure DevOps — real sub-issues via `parentId`. Not
    live-tested end-to-end in this project (no Linear workspace was available while building
    it) — if issue creation with a `parentId` set fails on your workspace, check whether Linear
    expects the issue's internal UUID rather than its human-readable identifier there, and
    adjust [`src/trackers/linear.ts`](src/trackers/linear.ts) accordingly.

  See [`docs/idea-to-production.md`](templates/docs/idea-to-production.md.tmpl) for the full
  per-tracker picture.
- **No auto-detection of your project's app URL / boot command / tracker** — see the note under
  "How it works under the hood" above. If you want this, it's a reasonable thing to add to
  [`src/init/scaffold.ts`](src/init/scaffold.ts) — contributions welcome.

- **The autopilot is only as good as its coding agent and its checks.** It never merges work
  that failed a check it ran itself, but it can't catch what no spec or test covers; a new
  project starts with little coverage, and it grows with every ticket. Keep `assist` (pull
  requests a person merges) until you trust the suite.
- **The coding-agent presets** (`claude`, `codex`, `cursor`, `gemini`) follow each tool's
  documented headless mode, but only the general mechanism was tested here (with a scripted
  stand-in), not each tool's current release. Check the command against the version you run.
- **Not tested against live services here:** triage and `agentflow new` against the real
  Anthropic API, the autopilot against a real tracker and GitHub pull requests, the GitHub
  Actions workflows, sprint and priority fields on Jira/Linear/Azure DevOps (Jira's sprint
  field id varies: set `trackerConfig.sprintField` if yours isn't `customfield_10020`), and
  deploys to a real host.

## License

[MIT](LICENSE) — clone it, use it, modify it, ship it, in a personal project or a company one.
Attribution appreciated but not required beyond keeping the license file.
