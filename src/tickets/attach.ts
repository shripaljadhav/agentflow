import path from "node:path";
import type { AgentFlowConfig } from "../config.js";
import { exportEvidence, exportEvidenceWithoutTrace, fileSizeMB } from "../proof/evidence.js";
import { requiredPlatforms } from "../proof/platforms.js";
import { sessionTargets, type SessionResult } from "../proof/runner.js";
import { verifySession } from "../proof/verify.js";
import type { TrackerAdapter } from "../trackers/types.js";

export interface AttachResult {
  url?: string;
  /** Platforms the ticket needs that this session doesn't prove. */
  notCovered: string[];
}

/**
 * Verifies a proof session, bundles its video/trace/screenshots, uploads the
 * bundle to the ticket and posts a verdict comment. Refuses a session that
 * doesn't verify. `label` (e.g. "before the fix") is added to the comment.
 */
export async function attachEvidence(
  tracker: TrackerAdapter,
  config: AgentFlowConfig,
  ticketId: string,
  session: SessionResult,
  opts: { label?: string; allowFailed?: boolean } = {},
): Promise<AttachResult> {
  const verdict = await verifySession(session);
  if (!verdict.verified && !opts.allowFailed) {
    throw new Error(`Refusing to attach: session ${session.sessionId} did not verify.\n - ${verdict.reasons.join("\n - ")}`);
  }
  const required = requiredPlatforms((await tracker.getTicket(ticketId)).description ?? "", config.platforms);
  const notCovered = opts.allowFailed ? [] : required.platforms.filter((p) => !verdict.provenPlatforms.includes(p));

  const zipPath = path.join(session.sessionDir, "evidence.zip");
  await exportEvidence(session, zipPath);
  let finalZip = zipPath;
  if ((await fileSizeMB(zipPath)) > 55) {
    finalZip = path.join(session.sessionDir, "evidence-no-trace.zip");
    await exportEvidenceWithoutTrace(session, finalZip);
  }
  const { url } = await tracker.attachFile(ticketId, { filePath: finalZip, fileName: `${session.sessionId}-${path.basename(finalZip)}` });

  const coversLine = session.covers.length ? session.covers.map((c) => `- ${c}`).join("\n") : "(not specified)";
  const targetLines = sessionTargets(session).map(
    (t) => `- ${t.passed ? "PASS" : "FAIL"} ${t.platform}: ${t.name} (${t.viewport.width}x${t.viewport.height}, ${t.browser}), ${t.steps.filter((x) => !x.skipped).length} steps`,
  );
  await tracker.addComment(
    ticketId,
    [
      `**agentflow proof: ${session.passed ? "PASS" : "FAIL"}**${opts.label ? ` (${opts.label})` : ""}`,
      `Session: \`${session.sessionId}\``,
      ...(session.passed ? [`Platforms proven: ${verdict.provenPlatforms.join(", ") || "none"}`] : []),
      ...(notCovered.length ? [`Platforms still needing proof: ${notCovered.join(", ")}`] : []),
      ``,
      ...targetLines,
      ``,
      url ? `Evidence: ${url}` : `Evidence attached.`,
      ``,
      `Acceptance criteria covered:`,
      coversLine,
    ].join("\n"),
  );
  return { url, notCovered };
}
