# `agentflow proof` reference

## `agentflow proof run <specPath> [--headless true|false]`

Loads the YAML acceptance spec at `specPath` (see [`src/proof/schema.ts`](../src/proof/schema.ts)
for the full shape), launches Chromium via Playwright, and executes each step in order against
`spec.baseUrl`. Recording starts before the first step and stops after the last — a session
always has a complete video of everything attempted, pass or fail.

A failing step stops the run immediately (later steps are never attempted once the flow has
diverged) and takes a screenshot at the point of failure. The full session — video, trace,
screenshots, and a `verdict.json` — is written to
`<project>/.agentflow-sessions/<sessionId>/`.

Prints the `SessionResult` JSON to stdout and exits `0` on pass, `1` on fail.

## `agentflow proof verify <sessionId>`

Re-reads that session's files from disk and checks:

- the run actually passed (no failed step),
- the video file exists and is non-empty,
- the trace file exists and is non-empty,
- `verdict.json` on disk matches the session being verified (same id, same step count).

Prints `{ "verified": boolean, "reasons": string[] }`. Only a `true` here is good enough to
attach to a ticket — `ticket attach-evidence` and `ticket resolve` both re-run this check
themselves and refuse to proceed if it fails, so skipping it manually doesn't skip the gate.

See the README's "Honest limitations" section for what this check does *not* guarantee.

## `agentflow proof export <sessionId> --out <path>`

Zips the session's video, trace, screenshots, and verdict into one file at `path`. This is
what `ticket attach-evidence` calls internally before uploading; use it directly if you want to
inspect or share a bundle without going through a tracker.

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
