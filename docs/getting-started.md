# Getting started

## 1. Install AgentFlow itself

```bash
git clone <this repo> agentflow
cd agentflow
npm install
npx playwright install chromium
```

(There's no published npm package yet — run it from the clone via `node <path>/bin/agentflow`,
or `npm link` to get a plain `agentflow` command on your `PATH`.)

## 2. Point it at a target project

Run `agentflow init` **from inside the target project's directory**, not from inside the
AgentFlow checkout:

```bash
cd ~/code/your-project
node ~/code/agentflow/bin/agentflow init --tracker github --tracker-config '{"repo":"you/your-project"}' \
  --platforms web-desktop,web-mobile --agents cursor
```

`--platforms` is where the product has to work (`web-desktop`, `web-mobile`, `web-tablet`,
`web-large`). Every ticket must then be proven on each one before it can be resolved.

Add `--agents cursor` (or `claude`, `copilot`, `gemini`, a comma-separated list, or `all`) so
your AI tool loads `AGENTS.md` automatically.

This is safe to run on a brand-new project or an existing one with years of history — it only
ever creates files that don't already exist, and tells you which ones it left alone.

## 3. Set tracker credentials

- **GitHub**: `gh auth login` once on the machine; the adapter reuses that session.
- **Azure DevOps**: `az login` once, interactively, as a human — AgentFlow will never attempt
  this itself.
- **Jira**: set `JIRA_EMAIL` and `JIRA_API_TOKEN` in the environment.
- **Linear**: set `LINEAR_API_KEY` in the environment.

Check it worked:

```bash
node ~/code/agentflow/bin/agentflow ticket list --label ready-for-agent
```

## 4. Starting from an idea? Let AgentFlow write the plan

```bash
ant auth login   # or set ANTHROPIC_API_KEY
node ~/code/agentflow/bin/agentflow idea "an app where dog walkers share their favourite routes"
```

Claude writes the product brief, architecture, ADRs and an Epic → Feature → Story plan, shows
you its assumptions, and asks before creating the tickets. See the README's section 2.

## 5. Tag a ticket `ready-for-agent`

Write (or pick) a ticket with a self-contained description and real acceptance criteria, then
label it `ready-for-agent` in your tracker's own UI (AgentFlow doesn't create tickets for you —
see the README's "honest limitations").

## 6. Point an agent at it

Load the `agentflow` skill (see the README's "Installing the skill" section) and ask the agent
to pick up that ticket. It will read `AGENTS.md`, claim the ticket, implement it, write an
acceptance spec, run `agentflow proof run`, verify, attach, and resolve — stopping and asking
at any point it hits an ambiguity the ticket doesn't settle.

## 7. Watch the first proof run with your own eyes

```bash
node ~/code/agentflow/bin/agentflow proof run docs/evidence/<ticket>-<slug>/acceptance.yaml --headless=false
```

Watching the browser do it is how you catch a spec that technically passes against the wrong
element. Once you trust a given spec, CI can run it with `--headless=true`.

## 8. Let it run on its own

Once you've watched a few tickets go through by hand, add `--with-autopilot` to `init` (or start
from nothing with `agentflow new "<idea>" --dir <folder> --tracker ...`) and run
`agentflow autopilot`. It triages new tickets, builds ready ones with your coding agent, checks
them independently, and opens pull requests, merges, or releases depending on
`autopilot.level`. Start with `assist`. Full guide: [autopilot.md](autopilot.md).

