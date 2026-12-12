# Demo run: AgentFlow end to end on a throwaway repository

A rehearsal to do **before** a live demo. It runs every part that the automated tests only
cover with stand-ins: the real Anthropic API, real GitHub issues and pull requests, a real
coding agent, and the real browser proof. Use a throwaway repository: it creates real issues,
branches and pull requests.

Allow about 1–2 hours the first time. It uses Anthropic API credits (planning, triage and the
coding agent).

At each step, **"You should see"** says what success looks like, and **"If not"** says what to
check.

---

## Step 0: One-time setup on your machine

```bash
node --version          # needs 20 or newer
gh auth status          # signed in to the GitHub account that will own the demo repo
```

Give the GitHub CLI permission to push workflow files (`agentflow new` writes some):

```bash
gh auth refresh -h github.com -s workflow
```

Install AgentFlow and a browser (skip if already done):

```bash
git clone https://github.com/shripaljadhav/agentflow.git ~/agentflow
cd ~/agentflow && npm install && npx playwright install chromium && npm link
agentflow --help        # in a NEW terminal: should list init, new, triage, autopilot, gate...
```

Install the coding agent (Claude Code) and sign in once:

```bash
npm install -g @anthropic-ai/claude-code
claude                  # sign in when it asks, then type /exit
```

Make an Anthropic API key available (used by planning and triage):

```bash
export ANTHROPIC_API_KEY=sk-ant-...     # from https://console.anthropic.com
```

**If not:** `agentflow: command not found` means `npm link` didn't put it on your PATH. Open a
new terminal, or use `node ~/agentflow/bin/agentflow` instead of `agentflow` everywhere below.

---

## Step 1: Create the empty GitHub repository

```bash
gh repo create agentflow-demo --private
```

**You should see:** a URL like `https://github.com/<you>/agentflow-demo`.

---

## Step 2: From an idea to a planned project

Keep the idea small: two or three screens.

```bash
cd ~/Desktop
agentflow new "A one-page tip calculator: enter the bill and the tip percentage, see the tip and the total; works on phone and desktop" \
  --dir agentflow-demo \
  --tracker github --tracker-config '{"repo":"<you>/agentflow-demo"}' \
  --platforms web-desktop,web-mobile
```

**You should see**, after a few minutes:

1. "Created Tip Calculator in agentflow-demo…" or similar.
2. A summary: epics and stories, assumptions, open questions. The **first story is "Project
   skeleton"** (the foundation story).
3. The question `Create these N tickets on github? [y/N]`. Type `y`.
4. A summary of the tickets it created.

Check on GitHub, under the repo's **Issues** tab: the epics, features and stories exist, and
every story has an "Acceptance criteria" section. Stories that only apply to some screens also
have a "Prove on:" line; the rest must be proven on both platforms from `--platforms`.

**If not:**
- "Anthropic rejected the credentials": your `ANTHROPIC_API_KEY` is wrong or missing.
- "gh cannot reach …": the repo name in `--tracker-config` doesn't match step 1.
- If seeding stopped partway, run `cd agentflow-demo && agentflow plan seed docs/plan/*.yaml`.
  It continues without making duplicates.

---

## Step 3: Push the project to GitHub

```bash
cd agentflow-demo
git remote add origin https://github.com/<you>/agentflow-demo.git
git push -u origin main
```

Create the five triage labels (`plan seed` creates some, so "already exists" is fine):

```bash
for l in needs-triage needs-info ready-for-agent ready-for-human wontfix; do gh label create $l 2>/dev/null; done
```

**If not:** a push rejected with "refusing to allow … workflow" means step 0's
`gh auth refresh … -s workflow` wasn't done.

---

## Step 4: See what the autopilot would do

```bash
agentflow queue
```

**You should see:** "Ready (1)" with the **Project skeleton** story, and every other story under
"Waiting", each "waiting on #<skeleton issue>".

That shows the dependency order. Nothing can be built before the app exists.

---

## Step 5: Build the first ticket, hands off (`assist` mode)

```bash
agentflow autopilot --max 1 --headless false
```

`--headless false` opens the browser windows, so you can watch the proof runs.

**You should see**, over roughly 10–30 minutes:

1. `━━ #N: Project skeleton…` and `▶ Attempt 1/2: running the coding agent`
2. A pause while Claude Code works. Its log is in
   `.agentflow-sessions/autopilot/<N>/agent-1.log`.
3. `▶ Checking the work independently: agentflow gate`, then lines such as `PASS Unit tests` and
   `PASS <spec name>`, with browser windows opening for desktop and phone.
4. `✓ #N: ready for review (https://github.com/<you>/agentflow-demo/pull/1)`

Then check:
- **The pull request:** the code, `agentflow.config.json` now has `devStackCommand` and
  `checks`, and a spec in `docs/evidence/<N>-…/acceptance.yaml`.
- **The issue:** comments from AgentFlow with the proof result per platform and a link to the
  evidence (video and trace).
- **The evidence:** download it from the link and watch `video.webm`.

**If not:** each failure shows up as `✗ Attempt 1 didn't pass:` with the reasons, and the second
attempt gets them as feedback. If both attempts fail, the issue gets `ready-for-human` and a
comment explaining why, and the work stays on the branch `agentflow/<N>-…`. Common causes:
- "The coding agent exited with code …": open `agent-1.log`. Usually the agent isn't signed in,
  or the command doesn't match your Claude Code version (set `autopilot.agent.command` in
  `agentflow.config.json`).
- "The app isn't reachable": the agent didn't set a working `devStackCommand`. Look at it in
  the branch.

---

## Step 6: Merge it, and let the next ones go

Review and merge the pull request on GitHub, then:

```bash
git pull
agentflow queue                       # the next stories are now "Ready"
agentflow autopilot --max 1           # the next story, the same way
```

When you trust it, let it merge by itself. Set `"level": "merge"` under `autopilot` in
`agentflow.config.json`, commit and push that change, then:

```bash
agentflow autopilot --max 2
```

**You should see:** `✓ #N: merged`. The issue is closed with an "AgentFlow: resolved with
evidence" comment listing the proof, the gate (checks plus how many earlier specs were
re-checked), and the merge.

---

## Step 7: Show the safety net catching a broken feature

On a scratch branch, break something an earlier ticket built (for example, change a label or
heading the skeleton's spec checks), then:

```bash
git switch -c break-something
# ...edit a page so an earlier feature no longer works...
agentflow gate
```

**You should see:** `GATE FAILED`, naming the earlier spec that now fails and the platform it
fails on. That is what stops a ticket being closed, or the autopilot merging, when a change
breaks something else.

Put it back:

```bash
git checkout -- . && git switch main && git branch -D break-something
```

---

## Step 8: Show triage on a new bug report

```bash
gh issue create --title "Total is wrong with a 15% tip" --label needs-triage --label bug \
  --body "Bill 100, tip 15%: the total shows 100 instead of 115."
agentflow triage
```

**You should see:** `#N: ready to build`. On GitHub, the issue now has acceptance criteria and
reproduction steps in its description, the `ready-for-agent` label, and a comment listing the
assumptions it made. If the report is vague (try "the app is broken" as the body), you get
`needs more information` and specific questions instead.

Then `agentflow autopilot --max 1` fixes it. Because it's a bug, the issue gets two pieces of
evidence: the test **failing before the fix**, and passing after.

---

## Step 9 (optional): Run it from GitHub Actions instead of your machine

In the repo's **Settings → Secrets and variables → Actions**, add:

| Secret | Value |
|---|---|
| `ANTHROPIC_API_KEY` | your Anthropic key |
| `AGENTFLOW_TOKEN` | a fine-grained GitHub token for this repo: Contents, Issues and Pull requests set to read and write |

Then open a new issue with the **Bug report** or **Feature or change** form. It's labelled
`needs-triage` by itself. The **AgentFlow — autopilot** workflow starts (see the **Actions**
tab), triages it, builds it, and opens a pull request. The **AgentFlow — gate** workflow then
runs on that pull request.

**If not:** the workflow log shows which step failed. If the project needs its own dependencies
installed, add that (`npm ci`, for example) where the workflow file says "Install your
project's own dependencies here".

---

## Step 10: Clean up

```bash
gh repo delete <you>/agentflow-demo --yes    # needs: gh auth refresh -h github.com -s delete_repo
rm -rf ~/Desktop/agentflow-demo
```

---

## For the live demo itself

The full loop takes minutes per ticket, which is too slow to watch live. A sequence that works:

1. **Before the demo:** run steps 1–6, so the project has a few finished tickets with videos.
2. **Live (about 2 minutes):** `agentflow new` output and the GitHub issues it created (step 2).
3. **Live (about 1 minute):** `agentflow queue` showing the dependency order (step 4).
4. **Live:** open a closed issue, show the evidence comment, and play its phone and desktop
   videos.
5. **Live (about 1 minute):** break something and run `agentflow gate` (step 7). This is the
   moment that shows it won't close work that breaks something else.
6. **Live (about 1 minute):** `agentflow triage` on a vague issue and a clear one (step 8).
7. **Optional, if time allows:** start `agentflow autopilot --max 1 --headless false` on a
   small ticket and let the audience watch the browsers run.
