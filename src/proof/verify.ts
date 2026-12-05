import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { SessionResult } from "./runner.js";

export interface VerifyResult {
  verified: boolean;
  reasons: string[];
}

/**
 * Local integrity verification of a proof session, standing in for `va verify`'s
 * Cloud-side check. Honest limitation, stated plainly: this confirms the evidence
 * bundle is internally consistent and non-empty — it does NOT provide a
 * tamper-proof, third-party-witnessed attestation the way an external Cloud
 * service would. If that stronger guarantee matters for your org, pair this with
 * uploading the raw session directory somewhere you don't control (e.g. a
 * write-once bucket) rather than trusting the local filesystem alone.
 */
export async function verifySession(session: SessionResult): Promise<VerifyResult> {
  const reasons: string[] = [];

  if (!session.passed) reasons.push("Session did not pass: a step failed or the run did not complete.");

  if (!session.videoPath) {
    reasons.push("No video was recorded.");
  } else {
    try {
      const s = await stat(session.videoPath);
      if (s.size === 0) reasons.push("Video file is empty.");
    } catch {
      reasons.push(`Video file missing on disk: ${session.videoPath}`);
    }
  }

  if (!session.tracePath) {
    reasons.push("No trace was recorded.");
  } else {
    try {
      const s = await stat(session.tracePath);
      if (s.size === 0) reasons.push("Trace file is empty.");
    } catch {
      reasons.push(`Trace file missing on disk: ${session.tracePath}`);
    }
  }

  const verdictPath = path.join(session.sessionDir, "verdict.json");
  try {
    const onDisk = JSON.parse(await readFile(verdictPath, "utf-8")) as SessionResult;
    if (onDisk.sessionId !== session.sessionId) {
      reasons.push("verdict.json on disk does not match the session being verified.");
    }
    if (onDisk.steps.length !== session.steps.length) {
      reasons.push("verdict.json step count does not match the session's recorded steps.");
    }
  } catch {
    reasons.push(`verdict.json missing or unreadable at ${verdictPath}.`);
  }

  if (session.steps.some((s) => !s.ok && session.steps.indexOf(s) !== session.steps.length - 1)) {
    // A failed step should always be the last one recorded (the runner stops on first failure).
    reasons.push("A failed step was found before the last recorded step — session trace looks inconsistent.");
  }

  return { verified: reasons.length === 0, reasons };
}
