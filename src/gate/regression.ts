import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { assertValidSpec, type AcceptanceSpec } from "../proof/schema.js";
import { specHash } from "../proof/runner.js";

export interface SuiteEntry {
  /** Relative to the project root. */
  specPath: string;
  spec: AcceptanceSpec;
  specHash: string;
}

export interface Suite {
  active: SuiteEntry[];
  retired: { specPath: string; reason: string }[];
  /** Spec files that couldn't be read: the gate fails on these rather than silently skipping a test. */
  broken: { specPath: string; error: string }[];
}

/**
 * The regression suite is every acceptance spec ever written under the evidence
 * folder (files named acceptance.yaml / acceptance.yml, or *.acceptance.yaml).
 * Each ticket's proof spec stays there after the ticket is done, so the suite
 * grows with the product and every later change has to keep it passing.
 */
export function loadSuite(root: string, evidenceDir: string): Suite {
  const suite: Suite = { active: [], retired: [], broken: [] };
  const base = path.join(root, evidenceDir);
  for (const abs of findSpecFiles(base)) {
    const specPath = path.relative(root, abs);
    try {
      const spec = assertValidSpec(yaml.load(readFileSync(abs, "utf-8")));
      if (spec.retired) suite.retired.push({ specPath, reason: spec.retired });
      else suite.active.push({ specPath, spec, specHash: specHash(spec) });
    } catch (err) {
      suite.broken.push({ specPath, error: (err as Error).message });
    }
  }
  return suite;
}

function findSpecFiles(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of entries.sort()) {
    if (name.startsWith(".") || name === "node_modules") continue;
    const abs = path.join(dir, name);
    if (statSync(abs).isDirectory()) out.push(...findSpecFiles(abs));
    else if (/^acceptance\.ya?ml$|\.acceptance\.ya?ml$/.test(name)) out.push(abs);
  }
  return out;
}
