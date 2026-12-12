import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { sessionTargets, type SessionResult, type TargetResult } from "./runner.js";
import type { Platform } from "./platforms.js";

export interface VerifyResult {
  verified: boolean;
  reasons: string[];
  /** Platforms with at least one target that passed and whose evidence checks out. */
  provenPlatforms: Platform[];
}

/**
 * Local integrity verification of a proof session, standing in for `va verify`'s
 * Cloud-side check. Honest limitation, stated plainly: this confirms the evidence
 * bundle is internally consistent and non-empty — it does NOT provide a
 * tamper-proof, third-party-witnessed attestation the way an external Cloud
 * service would. If that stronger guarantee matters for your org, pair this with
 * uploading the raw session directory somewhere you don't control (e.g. a
 * write-once bucket) rather than trusting the local filesystem alone.
 *
 * A multi-target session verifies only if every target passed with a non-empty
 * video and trace: one broken platform fails the whole session.
 */
export async function verifySession(session: SessionResult): Promise<VerifyResult> {
  const reasons: string[] = [];
  const targets = sessionTargets(session);
  const proven = new Set<Platform>();

  if (!session.passed) reasons.push("Session did not pass: a step failed or a run did not complete.");
  if (targets.length === 0) reasons.push("Session has no targets.");

  for (const t of targets) {
    const own = await verifyTarget(t);
    const label = targets.length > 1 || session.targets ? `[${t.name}] ` : "";
    reasons.push(...own.map((r) => label + r));
    if (own.length === 0) proven.add(t.platform);
  }

  const verdictPath = path.join(session.sessionDir, "verdict.json");
  try {
    const onDisk = JSON.parse(await readFile(verdictPath, "utf-8")) as SessionResult;
    if (onDisk.sessionId !== session.sessionId) {
      reasons.push("verdict.json on disk does not match the session being verified.");
    }
    const diskTargets = sessionTargets(onDisk);
    if (diskTargets.length !== targets.length) {
      reasons.push("verdict.json target count does not match the session's recorded targets.");
    } else if (diskTargets.some((t, i) => t.steps.length !== targets[i].steps.length)) {
      reasons.push("verdict.json step count does not match the session's recorded steps.");
    }
  } catch {
    reasons.push(`verdict.json missing or unreadable at ${verdictPath}.`);
  }

  if (session.passed !== targets.every((t) => t.passed)) {
    reasons.push("Session says it passed, but not every target did.");
  }

  const verified = reasons.length === 0;
  return { verified, reasons, provenPlatforms: verified ? [...proven] : [] };
}

async function verifyTarget(t: TargetResult): Promise<string[]> {
  const reasons: string[] = [];
  if (t.error) reasons.push(t.error);
  if (!t.passed) {
    const failed = t.steps.find((s) => !s.ok);
    reasons.push(failed ? `Failed at "${failed.step.action}": ${failed.error ?? "unknown error"}` : "Did not pass.");
  }

  for (const [kind, p] of [["Video", t.videoPath], ["Trace", t.tracePath]] as const) {
    if (!p) {
      reasons.push(`No ${kind.toLowerCase()} was recorded.`);
      continue;
    }
    try {
      if ((await stat(p)).size === 0) reasons.push(`${kind} file is empty.`);
    } catch {
      reasons.push(`${kind} file missing on disk: ${p}`);
    }
  }

  const firstFail = t.steps.findIndex((s) => !s.ok);
  if (firstFail !== -1 && firstFail !== t.steps.length - 1) {
    // A failed step should always be the last one recorded (the runner stops on first failure).
    reasons.push("A failed step was found before the last recorded step — trace looks inconsistent.");
  }
  return reasons;
}
