import { mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { chromium, firefox, webkit, devices, type BrowserType, type Page } from "playwright";
import type { AcceptanceSpec, Locator, Step } from "./schema.js";
import { targetsFor, type BrowserName, type Platform, type ResolvedTarget } from "./platforms.js";

export interface StepResult {
  step: Step;
  ok: boolean;
  /** True when the step's `only` list excluded this target's platform. */
  skipped?: boolean;
  error?: string;
  screenshotPath?: string;
}

/** One device/screen the spec ran on, with its own recording. */
export interface TargetResult {
  name: string;
  platform: Platform;
  device?: string;
  browser: BrowserName;
  viewport: { width: number; height: number };
  passed: boolean;
  steps: StepResult[];
  videoPath?: string;
  tracePath?: string;
  /** Set when the browser couldn't even start (e.g. webkit not installed). */
  error?: string;
}

export interface SessionResult {
  sessionId: string;
  name: string;
  covers: string[];
  startedAt: string;
  finishedAt: string;
  /** True only when every target passed. */
  passed: boolean;
  /** One entry per device/screen. Missing on sessions recorded before multi-target runs. */
  targets?: TargetResult[];
  /** Legacy single-target fields (sessions recorded before multi-target runs). */
  steps?: StepResult[];
  videoPath?: string;
  tracePath?: string;
  sessionDir: string;
  /** The spec file this session ran, relative to the project root. */
  specPath?: string;
  /** Fingerprint of the spec's steps and targets: two sessions with the same hash ran the same test. */
  specHash?: string;
  /** Where the project's code stood when this ran. */
  commit?: string;
  codeFingerprint?: string;
  dirty?: boolean;
}

export interface RunOptions {
  /** Directory evidence (video/trace/screenshots/verdict.json) is written under. */
  outDir: string;
  headless?: boolean;
  /** The project's supported platforms (agentflow.config.json), used when the spec lists no targets. */
  platforms?: Platform[];
  /** Called as each target finishes. */
  onTarget?: (t: TargetResult) => void;
  /** Overrides the spec's baseUrl (e.g. the app runs on another port in CI). */
  baseUrl?: string;
  /** Recorded on the session so later checks can tie it to a spec and a version of the code. */
  provenance?: Pick<SessionResult, "specPath" | "commit" | "codeFingerprint" | "dirty">;
}

const BROWSERS: Record<BrowserName, BrowserType> = { chromium, webkit, firefox };

/** Reads a session's targets, turning a legacy single-run session into one web-desktop target. */
export function sessionTargets(session: SessionResult): TargetResult[] {
  if (session.targets) return session.targets;
  return [
    {
      name: "web-desktop",
      platform: "web-desktop",
      browser: "chromium",
      viewport: { width: 1280, height: 720 },
      passed: session.passed,
      steps: session.steps ?? [],
      videoPath: session.videoPath,
      tracePath: session.tracePath,
    },
  ];
}

function buildLocator(page: Page, locator: Locator) {
  let loc = locator.testId
    ? page.getByTestId(locator.testId)
    : locator.role
      ? page.getByRole(locator.role as Parameters<Page["getByRole"]>[0], {
          name: locator.name,
          exact: false,
        })
      : locator.hrefIncludes
        ? page.locator(`a[href*="${locator.hrefIncludes}"]`)
        : page.locator(locator.tag ?? "*");

  if (locator.text) loc = loc.filter({ hasText: locator.text });
  if (locator.inputType) loc = loc.and(page.locator(`[type="${locator.inputType}"]`));
  if (locator.name && !locator.role) loc = loc.and(page.locator(`[aria-label="${locator.name}"], [name="${locator.name}"]`));
  if (typeof locator.nthOf === "number") loc = loc.nth(locator.nthOf);
  return loc;
}

/**
 * Runs one acceptance spec on every target (phone, tablet, desktop, large
 * screen...), recording a video and a full Playwright trace for each. This is
 * the mechanical core of the "proof" gate: nothing here can pass silently,
 * because every step either resolves against the real DOM or that target's run
 * stops and is marked failed. A failure on one target doesn't stop the others,
 * so one run shows every platform that's broken.
 */
export async function runAcceptance(specIn: AcceptanceSpec, opts: RunOptions): Promise<SessionResult> {
  const spec = opts.baseUrl ? { ...specIn, baseUrl: opts.baseUrl } : specIn;
  const targets = targetsFor(spec.targets, opts.platforms);
  const sessionId = new Date().toISOString().replace(/[:.]/g, "-") + "-" + Math.random().toString(36).slice(2, 8);
  const sessionDir = path.join(opts.outDir, sessionId);
  await mkdir(sessionDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const results: TargetResult[] = [];
  for (const target of targets) {
    const result = await runTarget(spec, target, path.join(sessionDir, folderName(target.name)), opts.headless ?? true);
    results.push(result);
    opts.onTarget?.(result);
  }

  const session: SessionResult = {
    sessionId,
    name: spec.name,
    covers: spec.covers ?? [],
    startedAt,
    finishedAt: new Date().toISOString(),
    passed: results.every((r) => r.passed),
    targets: results,
    sessionDir,
    specHash: specHash(specIn),
    ...opts.provenance,
  };

  await writeFile(path.join(sessionDir, "verdict.json"), JSON.stringify(session, null, 2));
  return session;
}

async function runTarget(spec: AcceptanceSpec, target: ResolvedTarget, dir: string, headless: boolean): Promise<TargetResult> {
  await mkdir(dir, { recursive: true });
  const base = { name: target.name, platform: target.platform, device: target.device, browser: target.browser, viewport: target.viewport };

  let browser;
  try {
    browser = await BROWSERS[target.browser].launch({ headless });
  } catch (err) {
    const msg = (err as Error).message;
    const hint = /Executable doesn't exist|install/i.test(msg) ? ` Install it with: npx playwright install ${target.browser}` : "";
    return { ...base, passed: false, steps: [], error: `Couldn't start ${target.browser}.${hint}\n${msg.split("\n")[0]}` };
  }

  // A device profile brings touch, a mobile user agent and the device scale factor;
  // the browser engine is whatever the target asked for.
  const { defaultBrowserType: _ignored, ...deviceOptions } = target.device ? devices[target.device] : ({} as (typeof devices)[string]);
  if (target.browser === "firefox") delete (deviceOptions as { isMobile?: boolean }).isMobile; // firefox has no mobile mode
  const context = await browser.newContext({
    ...deviceOptions,
    viewport: target.viewport,
    recordVideo: { dir, size: fitVideo(target.viewport) },
    baseURL: spec.baseUrl,
  });
  await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
  const page = await context.newPage();

  const steps: StepResult[] = [];
  let ok = true;
  for (const [i, step] of spec.steps.entries()) {
    if (step.only && !step.only.includes(target.platform)) {
      steps.push({ step, ok: true, skipped: true });
      continue;
    }
    try {
      await runStep(page, spec.baseUrl, step);
      steps.push({ step, ok: true });
    } catch (err) {
      const screenshotPath = path.join(dir, `step-${String(i).padStart(3, "0")}.jpg`);
      await page.screenshot({ path: screenshotPath, type: "jpeg" }).catch(() => undefined);
      steps.push({ step, ok: false, error: (err as Error).message, screenshotPath });
      ok = false;
      break; // stop at first failure — a later step passing proves nothing once the flow has diverged
    }
  }

  const tracePath = path.join(dir, "trace.zip");
  await context.tracing.stop({ path: tracePath });
  await context.close();
  const videoPath = await page.video()?.path().catch(() => undefined);
  await browser.close();

  const ranAnything = steps.some((s) => !s.skipped);
  return {
    ...base,
    passed: ok && ranAnything,
    steps,
    videoPath,
    tracePath,
    ...(ranAnything ? {} : { error: `Every step is limited to other platforms with "only", so nothing was proven on ${target.platform}.` }),
  };
}

/**
 * Identifies the test itself: its steps and targets. The name, covers and
 * baseUrl are left out, so moving the app to another port or retitling the
 * spec doesn't make it a "different test".
 */
export function specHash(spec: AcceptanceSpec): string {
  return createHash("sha256").update(stableJson({ steps: spec.steps, targets: spec.targets ?? null })).digest("hex").slice(0, 16);
}

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/** Keeps large-screen videos to a sane size while preserving the aspect ratio. */
function fitVideo(v: { width: number; height: number }): { width: number; height: number } {
  const scale = Math.min(1, 1280 / Math.max(v.width, v.height));
  const even = (n: number) => Math.max(2, Math.round((n * scale) / 2) * 2);
  return { width: even(v.width), height: even(v.height) };
}

function folderName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "target";
}

async function runStep(page: Page, baseUrl: string, step: Step): Promise<void> {
  const timeout = (step as { timeoutMs?: number }).timeoutMs ?? 10_000;

  switch (step.action) {
    case "goto":
      await page.goto(new URL(step.path, baseUrl).toString());
      return;

    case "clear_cookies":
      // Ends whatever session is active, without depending on the product
      // having its own sign-out endpoint yet — useful for testing a sign-in
      // flow cleanly right after creating the account in the same session.
      await page.context().clearCookies();
      return;

    case "click":
      await buildLocator(page, step.locator).first().click({ timeout });
      return;

    case "fill":
      await buildLocator(page, step.locator).first().fill(step.value, { timeout });
      return;

    case "wait":
      if (step.forNetworkIdle) await page.waitForLoadState("networkidle", { timeout });
      if (step.locator) await buildLocator(page, step.locator).first().waitFor({ timeout });
      if (step.text) await page.getByText(step.text).first().waitFor({ timeout });
      return;

    case "assert_text": {
      const text = await buildLocator(page, step.locator).first().innerText({ timeout });
      if (!text.includes(step.text)) {
        throw new Error(`Expected text to include "${step.text}", got "${text}".`);
      }
      return;
    }

    case "assert_value": {
      const value = await buildLocator(page, step.locator).first().inputValue({ timeout });
      if (value !== step.value) {
        throw new Error(`Expected value "${step.value}", got "${value}".`);
      }
      return;
    }

    case "http_request": {
      const res = await page.request.fetch(new URL(step.path, baseUrl).toString(), {
        method: step.method,
        headers: step.headers,
        data: step.body,
      });
      if (res.status() !== step.assertStatus) {
        throw new Error(`Expected HTTP ${step.assertStatus} from ${step.path}, got ${res.status()}.`);
      }
      return;
    }
  }
}
