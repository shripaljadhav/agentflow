/**
 * The acceptance-spec format a proof run executes. Deliberately close to the
 * locator vocabulary already in use for `va run-yaml` acceptance.yaml files
 * (tag/role/name/text/testId/hrefIncludes/inputType/nthOf) so teams coming from
 * that workflow don't have to relearn a new mental model — just a YAML shape.
 */

import { assertPlatforms, type Platform, type ProofTarget } from "./platforms.js";

export interface Locator {
  tag?: string;
  role?: string;
  name?: string;
  text?: string;
  testId?: string;
  hrefIncludes?: string;
  inputType?: string;
  nthOf?: number;
}

/** Fields every step can carry. */
export interface StepCommon {
  /** Run this step only on these platforms (e.g. opening a hamburger menu on web-mobile). Default: every target. */
  only?: Platform[];
}

export type Step = StepCommon & (
  | { action: "goto"; path: string }
  | { action: "clear_cookies" }
  | { action: "click"; locator: Locator; timeoutMs?: number }
  | { action: "fill"; locator: Locator; value: string; timeoutMs?: number }
  | { action: "wait"; locator?: Locator; text?: string; timeoutMs?: number; forNetworkIdle?: boolean }
  | { action: "assert_text"; locator: Locator; text: string }
  | { action: "assert_value"; locator: Locator; value: string }
  | {
      action: "http_request";
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      path: string;
      headers?: Record<string, string>;
      body?: unknown;
      assertStatus: number;
    }
);

export interface AcceptanceSpec {
  /** Short human title; echoed into the verdict and the attached comment. */
  name: string;
  /** Which acceptance criteria this run exercises — free text, shown in the verdict. */
  covers?: string[];
  /** Base URL the dev stack is served at, e.g. http://127.0.0.1:5183 */
  baseUrl: string;
  /**
   * Where to run the steps: phones, tablets, desktop and large screens. Each
   * target gets its own video and trace. Leave out to use one default target per
   * platform in agentflow.config.json's "platforms" (or a single desktop run).
   */
  targets?: ProofTarget[];
  steps: Step[];
  /**
   * Takes the spec out of the regression suite `agentflow gate` replays, with
   * the reason, e.g. "Checkout redesigned in #142; replaced by 142-checkout".
   * Only for behaviour that was changed on purpose: never to silence a failure.
   */
  retired?: string;
  /**
   * Safe to replay against production: read-only, or only touches test data.
   * `agentflow deploy` runs just these on environments set to "smoke".
   */
  smoke?: boolean;
}

export function assertValidSpec(spec: unknown): AcceptanceSpec {
  const s = spec as Partial<AcceptanceSpec>;
  if (!s || typeof s !== "object") throw new Error("Acceptance spec must be a YAML object.");
  if (!s.name) throw new Error('Acceptance spec is missing "name".');
  if (!s.baseUrl) throw new Error('Acceptance spec is missing "baseUrl".');
  if (!Array.isArray(s.steps) || s.steps.length === 0) {
    throw new Error('Acceptance spec must have a non-empty "steps" array.');
  }
  for (const [i, step] of s.steps.entries()) {
    if (!step || typeof (step as Step).action !== "string") {
      throw new Error(`steps[${i}] is missing "action".`);
    }
    if ((step as Step).only !== undefined) assertPlatforms((step as Step).only, `steps[${i}].only`);
  }
  if (s.retired !== undefined && (typeof s.retired !== "string" || !s.retired.trim())) {
    throw new Error('"retired" must be the reason the spec no longer applies, e.g. "Replaced by 142-new-checkout".');
  }
  if (s.targets !== undefined && (!Array.isArray(s.targets) || s.targets.length === 0)) {
    throw new Error('"targets" must be a non-empty list when given.');
  }
  return s as AcceptanceSpec;
}
