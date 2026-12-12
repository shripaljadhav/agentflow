# `agentflow proof` reference

## `agentflow proof run <specPath> [--headless true|false]`

Loads the YAML acceptance spec at `specPath` (see [`src/proof/schema.ts`](../src/proof/schema.ts)
for the full shape) and runs its steps against `spec.baseUrl` once **per target**: each phone,
tablet, desktop or large-screen setup it should be proven on (see "Platforms and devices"
below). Each target gets its own browser, video and trace. Recording starts before the first
step and stops after the last, so every target has a complete video of everything attempted,
pass or fail.

On a target, a failing step stops that target's run (later steps are never attempted once the
flow has diverged) and takes a screenshot at the point of failure. The other targets still run,
so one run shows every platform that's broken. The session is written to
`<project>/.agentflow-sessions/<sessionId>/`, one sub-folder per target plus a `verdict.json`.

Prints one `PASS`/`FAIL` line per target to stderr and the `SessionResult` JSON to stdout.
Exits `0` only if every target passed.

## `agentflow proof verify <sessionId>`

Re-reads that session's files from disk and checks:

- every target actually passed (no failed step, and at least one step ran on it),
- each target's video file exists and is non-empty,
- each target's trace file exists and is non-empty,
- `verdict.json` on disk matches the session being verified (same id, same targets and steps).

Prints `{ "verified": boolean, "reasons": string[], "provenPlatforms": [...] }`. Only a `true` here is good enough to
attach to a ticket — `ticket attach-evidence` and `ticket resolve` both re-run this check
themselves and refuse to proceed if it fails, so skipping it manually doesn't skip the gate.

See the README's "Honest limitations" section for what this check does *not* guarantee.

## `agentflow proof export <sessionId> --out <path>`

Zips the session's video, trace, screenshots, and verdict into one file at `path`. This is
what `ticket attach-evidence` calls internally before uploading; use it directly if you want to
inspect or share a bundle without going through a tracker.

## Platforms and devices

A product can be proven on four web platforms:

| Platform | What it means | Default target |
|---|---|---|
| `web-desktop` | Laptop/desktop browser | 1440×900, Chromium |
| `web-mobile` | Phone browser | `Pixel 7` (touch, mobile user agent) |
| `web-tablet` | Tablet browser | `iPad Pro 11` |
| `web-large` | Large or TV-sized screen | 2560×1440 |

List the ones your product supports in `agentflow.config.json` (`agentflow init --platforms
web-desktop,web-mobile`, or `agentflow idea` sets it for you):

```json
"platforms": ["web-desktop", "web-mobile"]
```

A spec with no `targets` then runs once on each platform's default target. To choose the
devices yourself, list them in the spec:

```yaml
targets:                       # optional: leave out to use agentflow.config.json "platforms"
  - { device: "Pixel 7" }                       # web-mobile
  - { device: "iPad Pro 11" }                   # web-tablet
  - { viewport: [1440, 900] }                   # web-desktop
  - { viewport: [2560, 1440] }                  # web-large
  # - { device: "iPhone 15", browser: webkit }  # Safari engine: npx playwright install webkit
```

Each target takes any of:
- `device`: a Playwright device name (`npx playwright` ships descriptors for current iPhones, Pixels, Galaxys and iPads). It sets the screen size, touch and the mobile user agent.
- `viewport`: `[width, height]`, which overrides the device's size.
- `browser`: `chromium` (default), `webkit` (the Safari engine) or `firefox`. Install extra engines with `npx playwright install webkit firefox`.
- `platform`: which platform it proves. When left out it's worked out from the screen: under 600px wide is `web-mobile`, under 1024px (or any other mobile device) `web-tablet`, 2000px and wider `web-large`, everything else `web-desktop`.
- `name`: label for the verdict and the evidence folder.

When a step only makes sense on some screens (opening a hamburger menu, say), limit it with
`only`:

```yaml
  - action: click
    only: [web-mobile]
    locator: { role: button, name: "Open menu" }
```

A target where `only` skipped every step fails: nothing was proven on it.

### The resolve rule (platforms)

`agentflow ticket resolve` also needs a verified proof on **every platform the ticket affects**:

1. the platforms on the ticket's `Prove on:` line, which `agentflow plan seed` writes for stories with `platforms` in the plan;
2. otherwise every platform in `agentflow.config.json`;
3. otherwise (no `platforms` configured) one verified session is enough, as before.

You can pass several sessions (`--session <id1> <id2>`) when platforms were proven in
separate runs. A missing platform is refused just like a failed one.

## `agentflow gate`

Shows that nothing else broke. In order:

1. Runs every command in `checks` in `agentflow.config.json` (tests, type checks, linters) from
   the project root. Each must exit 0. `agentflow init` fills `checks` in from what the project
   already has (`package.json` scripts `typecheck`, `lint`, `test`; `go test`; `cargo test`;
   `pytest`).
2. Replays the **regression suite**: every `acceptance.yaml` (or `*.acceptance.yaml`) under the
   evidence folder, on every target, with video and trace like any proof run. If the app isn't
   reachable and `devStackCommand` is set, the gate starts it, waits for `appUrl`, and stops it
   afterwards. A spec that fails is retried once (`gate.retries`); one that passes on the retry is
   reported as **flaky**.
3. Records the result in `.agentflow-sessions/gates/<id>/gate.json`, with a fingerprint of the
   exact code it checked (every tracked and untracked file, committed or not).

| Option | |
|---|---|
| `--list` | Show the checks and specs in the suite without running anything |
| `--base-url <url>` | Where the app runs, overriding every spec's `baseUrl` (default: `appUrl`) |
| `--no-boot` | Never start the dev stack |
| `--checks-only`, `--regression-only` | Partial runs for debugging; they never count as a pass |

A spec marked `smoke: true` is safe to replay against production (read-only, or test data
only); `agentflow deploy` runs only those on production. See [autopilot.md](autopilot.md#releasing-agentflow-deploy-agentflow-release).

A spec for behaviour that was changed on purpose can leave the suite with
`retired: "<reason>"`. Retired specs are listed in every gate result, so they stay visible.

Config:

```json
{
  "checks": [{ "name": "Tests", "run": "npm test", "timeoutSeconds": 1200 }],
  "bugLabels": ["bug", "defect"],
  "gate": { "required": true, "retries": 1, "bootTimeoutSeconds": 120 }
}
```

### What `ticket resolve` requires

1. Every `--session` is a verified pass, and together they cover every platform the ticket affects.
2. A passing gate whose fingerprint matches the code **as it is now**. Change anything after the
   gate (code or specs) and you have to run it again.
3. That gate's suite contains each session's spec, unchanged (matched by a hash of its steps and
   targets), so the feature stays protected from then on.
4. For bugs (a `bugLabels` label, or a tracker item of type Bug): `--before <session>` ran the same
   spec earlier and **failed**, at a step after the first one (so the app was up and the failure
   is the behaviour), on different code that is an ancestor of the fixed commit.

On success, resolve posts a comment on the ticket listing the proof sessions, the gate, and the
before/after bug sessions. `"gate": { "required": false }` switches rule 2 and 3 off; resolve then
says so in its output and its comment.

## `clear_cookies`

Ends whatever session is active in the browser, without depending on the product having its
own sign-out endpoint. Useful for testing a sign-in flow right after creating the account in
the same run: `goto` → sign up (lands signed in) → `clear_cookies` → test sign-in from a clean
slate — all in one spec, without needing a second browser context.

## Locator fields (used inside `click`/`fill`/`wait`/`assert_text`/`assert_value` steps)

| Field | Resolves to |
|---|---|
| `tag` | `page.locator(tag)` |
| `role` + `name` | `page.getByRole(role, { name })` |
| `text` | filters the above to elements containing this text |
| `testId` | `page.getByTestId(testId)` |
| `hrefIncludes` | `a[href*="..."]` |
| `inputType` | filters to `[type="..."]` |
| `nthOf` | `.nth(n)`, 0-indexed, when more than one element matches |

If you need a combination `buildLocator` in [`src/proof/runner.ts`](../src/proof/runner.ts)
doesn't support yet, extend it there — it's a small, single function.
