import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { SessionResult } from "./runner.js";

const exec = promisify(execFile);

/**
 * Bundles a session's video + trace + screenshots + verdict.json into one zip,
 * same artefact shape as `va export`. Shells out to the system `zip` binary
 * (present on macOS/Linux by default) instead of adding a bundling dependency.
 */
export async function exportEvidence(session: SessionResult, outFile: string): Promise<string> {
  const dir = session.sessionDir;
  await exec("zip", ["-r", "-j", path.resolve(outFile), "."], { cwd: dir });
  return outFile;
}

/** Re-packs without trace.zip when a tracker rejects the bundle size (mirrors mbg-fms's own 60MB note). */
export async function exportEvidenceWithoutTrace(session: SessionResult, outFile: string): Promise<string> {
  const dir = session.sessionDir;
  await exec("zip", ["-r", "-j", path.resolve(outFile), ".", "-x", "trace.zip"], { cwd: dir });
  return outFile;
}

export async function fileSizeMB(filePath: string): Promise<number> {
  const s = await stat(filePath);
  return s.size / (1024 * 1024);
}
