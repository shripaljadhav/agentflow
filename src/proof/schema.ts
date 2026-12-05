/**
 * The acceptance-spec format a proof run executes. Deliberately close to the
 * locator vocabulary already in use for `va run-yaml` acceptance.yaml files
 * (tag/role/name/text/testId/hrefIncludes/inputType/nthOf) so teams coming from
 * that workflow don't have to relearn a new mental model — just a YAML shape.
 */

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

export type Step =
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
    };

export interface AcceptanceSpec {
  /** Short human title; echoed into the verdict and the attached comment. */
  name: string;
  /** Which acceptance criteria this run exercises — free text, shown in the verdict. */
  covers?: string[];
  /** Base URL the dev stack is served at, e.g. http://127.0.0.1:5183 */
  baseUrl: string;
  steps: Step[];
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
  }
  return s as AcceptanceSpec;
}
