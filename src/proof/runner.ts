import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import type { AcceptanceSpec, Locator, Step } from "./schema.js";

export interface StepResult {
  step: Step;
  ok: boolean;
  error?: string;
  screenshotPath?: string;
}

export interface SessionResult {
  sessionId: string;
  name: string;
  covers: string[];
  startedAt: string;
  finishedAt: string;
  passed: boolean;
  steps: StepResult[];
  videoPath?: string;
  tracePath?: string;
  sessionDir: string;
}

export interface RunOptions {
  /** Directory evidence (video/trace/screenshots/verdict.json) is written under. */
  outDir: string;
  headless?: boolean;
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
 * Runs one acceptance spec against a real Chromium browser, recording a video
 * and a full Playwright trace for the whole session — this is the mechanical
 * core of the "proof" gate: nothing here can pass silently, because every step
 * either resolves against the real DOM or the run stops and is marked failed.
 */
export async function runAcceptance(spec: AcceptanceSpec, opts: RunOptions): Promise<SessionResult> {
  const sessionId = new Date().toISOString().replace(/[:.]/g, "-") + "-" + Math.random().toString(36).slice(2, 8);
  const sessionDir = path.join(opts.outDir, sessionId);
  await mkdir(sessionDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const browser: Browser = await chromium.launch({ headless: opts.headless ?? true });
  const context = await browser.newContext({
    recordVideo: { dir: sessionDir },
    baseURL: spec.baseUrl,
  });
  await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
  const page = await context.newPage();

  const results: StepResult[] = [];
  let overallOk = true;

  for (const [i, step] of spec.steps.entries()) {
    try {
      await runStep(page, spec.baseUrl, step);
      results.push({ step, ok: true });
    } catch (err) {
      const screenshotPath = path.join(sessionDir, `step-${String(i).padStart(3, "0")}.jpg`);
      await page.screenshot({ path: screenshotPath, type: "jpeg" }).catch(() => undefined);
      results.push({ step, ok: false, error: (err as Error).message, screenshotPath });
      overallOk = false;
      break; // stop at first failure — a later step passing proves nothing once the flow has diverged
    }
  }

  const tracePath = path.join(sessionDir, "trace.zip");
  await context.tracing.stop({ path: tracePath });
  await context.close();
  const video = await page.video()?.path().catch(() => undefined);
  await browser.close();

  const finishedAt = new Date().toISOString();
  const session: SessionResult = {
    sessionId,
    name: spec.name,
    covers: spec.covers ?? [],
    startedAt,
    finishedAt,
    passed: overallOk,
    steps: results,
    videoPath: video,
    tracePath,
    sessionDir,
  };

  await writeFile(path.join(sessionDir, "verdict.json"), JSON.stringify(session, null, 2));
  return session;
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
