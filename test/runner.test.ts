import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { runAcceptance } from "../src/proof/runner.js";
import { verifySession } from "../src/proof/verify.js";
import type { AcceptanceSpec } from "../src/proof/schema.js";
import { serveStatic, tempDir } from "./helpers.js";

// Drives a real browser. Skipped (not failed) when Chromium isn't installed:
// run `npx playwright install chromium` to include it.
const hasChromium = existsSync(chromium.executablePath());

let site: { url: string; close: () => Promise<void> };
let tmp: { dir: string; cleanup: () => void };

before(async () => {
  tmp = tempDir();
  const root = path.join(tmp.dir, "site");
  mkdirSync(root);
  // A nav that collapses behind a menu button on narrow screens.
  writeFileSync(
    path.join(root, "index.html"),
    `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>nav{display:flex;gap:1rem}#menu{display:none}
@media (max-width:700px){nav{display:none}nav.open{display:flex}#menu{display:block}}</style></head>
<body><button id="menu" aria-label="Open menu" onclick="document.querySelector('nav').classList.toggle('open')">Menu</button>
<nav><a href="/routes.html">Routes</a></nav><h1>Walk Share</h1></body></html>`,
  );
  writeFileSync(path.join(root, "routes.html"), "<!doctype html><h1>All routes</h1>");
  site = await serveStatic(root);
});

after(async () => {
  await site?.close();
  tmp?.cleanup();
});

function spec(withMenuStep: boolean): AcceptanceSpec {
  return {
    name: "Open Routes from the nav",
    baseUrl: site.url,
    targets: [{ viewport: [1440, 900] }, { device: "Pixel 7" }],
    steps: [
      { action: "goto", path: "/" },
      ...(withMenuStep ? [{ action: "click" as const, only: ["web-mobile" as const], locator: { role: "button", name: "Open menu" } }] : []),
      { action: "click", timeoutMs: 2000, locator: { role: "link", name: "Routes" } },
      { action: "assert_text", locator: { tag: "h1" }, text: "All routes" },
    ],
  };
}

test("a spec runs on every target, each with its own video and trace", { skip: !hasChromium && "Chromium not installed" }, async () => {
  const session = await runAcceptance(spec(true), { outDir: path.join(tmp.dir, "sessions") });
  assert.equal(session.passed, true, JSON.stringify(session.targets?.map((t) => t.error ?? t.steps.find((s) => !s.ok)?.error)));
  const [desktop, phone] = session.targets!;
  assert.equal(desktop.platform, "web-desktop");
  assert.equal(phone.platform, "web-mobile");
  assert.equal(desktop.steps[1].skipped, true, "menu step skipped on desktop");
  assert.equal(phone.steps[1].skipped, undefined, "menu step ran on the phone");
  for (const t of session.targets!) {
    assert.ok(statSync(t.videoPath!).size > 0, `${t.name} video`);
    assert.ok(statSync(t.tracePath!).size > 0, `${t.name} trace`);
  }
  const v = await verifySession(session);
  assert.equal(v.verified, true, v.reasons.join("\n"));
  assert.deepEqual(v.provenPlatforms.sort(), ["web-desktop", "web-mobile"]);
});

test("a layout broken on phones fails only the phone target, and the rest still run", { skip: !hasChromium && "Chromium not installed" }, async () => {
  const session = await runAcceptance(spec(false), { outDir: path.join(tmp.dir, "sessions") });
  assert.equal(session.passed, false);
  const [desktop, phone] = session.targets!;
  assert.equal(desktop.passed, true);
  assert.equal(phone.passed, false);
  assert.match(phone.steps.at(-1)!.error!, /Timeout/);
  assert.ok(existsSync(phone.steps.at(-1)!.screenshotPath!), "failure screenshot taken");
  assert.equal((await verifySession(session)).verified, false);
});

test("a browser engine that isn't installed fails with an install hint", async () => {
  const session = await runAcceptance(
    { name: "n", baseUrl: "http://127.0.0.1:1", targets: [{ browser: "firefox" }], steps: [{ action: "goto", path: "/" }] },
    { outDir: path.join(tmp.dir, "sessions") },
  ).catch((e) => e);
  // Firefox may or may not be installed on this machine; only assert the hint when it isn't.
  if (session instanceof Error) throw session;
  const t = session.targets![0];
  if (!t.passed && t.error?.startsWith("Couldn't start")) assert.match(t.error, /npx playwright install firefox/);
});
