import { DEFAULT_BUG_LABELS, type AgentFlowConfig } from "../config.js";
import type { Ticket } from "../trackers/types.js";
import { sessionTargets, type SessionResult } from "../proof/runner.js";
import { verifySession } from "../proof/verify.js";
import { requiredPlatforms, type Platform } from "../proof/platforms.js";
import type { CodeState } from "./git.js";
import type { GateResult } from "./gate.js";

export interface ResolveInput {
  ticket: Ticket;
  config: AgentFlowConfig;
  /** Passing proof sessions for this ticket. */
  sessions: SessionResult[];
  /** For bugs: the session recorded before the fix, which must have failed. */
  before?: SessionResult;
  /** Recorded gate runs, newest first. */
  gates: GateResult[];
  /** The code as it is now. */
  current: CodeState;
  /** Whether one commit is an ancestor of another; undefined when it can't tell. */
  isAncestor?: (ancestor: string, descendant: string) => boolean | undefined;
}

export interface ResolveDecision {
  ok: boolean;
  /** Why it can't be resolved yet, each with what to do about it. */
  problems: string[];
  /** Things worth knowing that don't block, e.g. a flaky spec. */
  notes: string[];
  /** The comment posted on the ticket when it's resolved: what was proven, and how. */
  summary: string[];
}

export function isBug(ticket: Ticket, config: AgentFlowConfig): boolean {
  const marks = (config.bugLabels ?? DEFAULT_BUG_LABELS).map((l) => l.toLowerCase());
  return [...ticket.labels, ticket.type ?? ""].some((l) => marks.includes(l.toLowerCase()));
}

/**
 * Everything that has to be true before a ticket can be marked done:
 *  1. every proof session passed and verifies;
 *  2. together they cover every platform the ticket affects;
 *  3. the gate passed on exactly this code: the project's own checks plus the
 *     whole regression suite, which must include this ticket's own spec, so
 *     the feature stays protected from now on;
 *  4. for a bug: the same spec failed before the fix and passes after it.
 */
export async function assessResolve(input: ResolveInput): Promise<ResolveDecision> {
  const { ticket, config, sessions, before, gates, current } = input;
  const problems: string[] = [];
  const notes: string[] = [];
  const summary: string[] = [];

  // 1 + 2: the ticket's own proof.
  const proven = new Set<Platform>();
  for (const s of sessions) {
    const v = await verifySession(s);
    if (!s.passed || !v.verified) {
      problems.push(`Proof session ${s.sessionId} is not a verified pass:\n   - ${v.reasons.join("\n   - ")}`);
    }
    for (const p of v.provenPlatforms) proven.add(p);
  }
  const { platforms: required, source } = requiredPlatforms(ticket.description ?? "", config.platforms);
  const missing = required.filter((p) => !proven.has(p));
  if (missing.length) {
    problems.push(
      `No verified proof yet on ${missing.join(", ")}. Required: ${required.join(", ")} (${source}); proven: ${[...proven].join(", ") || "none"}. ` +
        `Add targets for the missing platforms to the acceptance spec and run "agentflow proof run" again.`,
    );
  }
  summary.push(`Proof: ${sessions.map((s) => s.sessionId).join(", ")}${required.length ? ` (proven on ${required.join(", ")})` : ""}.`);

  // 3: nothing else broke.
  if (config.gate?.required !== false) {
    const gate = current.codeFingerprint
      ? gates.find((g) => g.codeFingerprint === current.codeFingerprint)
      : gates[0];
    if (!current.codeFingerprint) notes.push("Not a git repository, so the gate can't be tied to an exact version of the code; using the most recent gate run.");
    if (!gate) {
      problems.push(
        gates.length && current.codeFingerprint
          ? `The code has changed since the last gate run. Run "agentflow gate" on the code you're shipping.`
          : `No gate run yet. Run "agentflow gate": it runs the project's checks and replays every earlier proof, to show nothing else broke.`,
      );
    } else if (!gate.passed) {
      const failed = [
        ...gate.checks.filter((c) => !c.passed).map((c) => `check "${c.name}"`),
        ...gate.regression.filter((r) => !r.passed).map((r) => `regression spec ${r.specPath}`),
        ...gate.problems,
      ];
      problems.push(`The gate failed on this code (${gate.gateId}): ${failed.join("; ") || "partial run"}. Fix what broke and run "agentflow gate" again.`);
    } else {
      const inSuite = new Set(gate.regression.filter((r) => r.passed).map((r) => r.specHash));
      for (const s of sessions) {
        if (!s.specHash) {
          notes.push(`Session ${s.sessionId} predates spec tracking, so it can't be matched to the regression suite.`);
        } else if (!inSuite.has(s.specHash)) {
          problems.push(
            `The spec proven in session ${s.sessionId}${s.specPath ? ` (${s.specPath})` : ""} isn't in the regression suite the gate ran. ` +
              `Save it as ${config.evidenceDir ?? "docs/evidence"}/<ticket>-<slug>/acceptance.yaml (unchanged) and run "agentflow gate" again, so this feature stays protected.`,
          );
        }
      }
      const flaky = gate.regression.filter((r) => r.flaky);
      if (flaky.length) notes.push(`Flaky specs (failed, then passed on retry): ${flaky.map((r) => r.specPath).join(", ")}. Worth fixing before they hide a real failure.`);
      summary.push(
        `Gate ${gate.gateId}: ${gate.checks.length} project check(s) and ${gate.regression.length} regression spec(s) passed` +
          `${gate.commit ? ` on commit ${gate.commit.slice(0, 8)}${gate.dirty ? " + uncommitted changes" : ""}` : ""}.`,
      );
    }
  } else {
    notes.push('The gate is switched off ("gate": { "required": false }), so nothing checked that other features still work.');
    summary.push("Gate: not required by this project's config.");
  }

  // 4: bugs must be shown to fail first.
  if (isBug(ticket, config)) {
    if (!before) {
      problems.push(
        `${ticket.id} is a bug, so it needs proof the test catches it: run the acceptance spec before fixing the code (it must fail), ` +
          `then resolve with --before <that session id> as well as --session.`,
      );
    } else {
      const own = checkFailsBefore(before, sessions, input.isAncestor);
      problems.push(...own);
      if (!own.length) summary.push(`Bug reproduced first: session ${before.sessionId} failed before the fix, and the same spec passes after it.`);
    }
  }

  return { ok: problems.length === 0, problems, notes, summary };
}

/**
 * A bug fix is proven by a test that failed on the old code and passes on the
 * new code. Without the "failed" half, a test that never exercised the bug
 * would pass just as happily.
 */
export function checkFailsBefore(
  before: SessionResult,
  after: SessionResult[],
  isAncestor?: (ancestor: string, descendant: string) => boolean | undefined,
): string[] {
  const problems: string[] = [];
  const tag = `Session ${before.sessionId} (--before)`;
  if (before.passed) return [`${tag} passed, so it doesn't show the bug. Run the spec on the code before the fix: it has to fail.`];
  if (!before.specHash) return [`${tag} was recorded before spec tracking, so it can't be matched to the fix. Record it again.`];

  const match = after.find((s) => s.specHash === before.specHash);
  if (!match) {
    return [`${tag} ran a different test than the passing session(s). Use the same acceptance spec, unchanged, before and after the fix.`];
  }

  // The failure has to be the behaviour, not the setup: the browser started, the
  // app answered the first step, and a later step failed.
  const realFailure = sessionTargets(before).some((t) => {
    if (t.error) return false;
    const ran = t.steps.map((s, i) => ({ s, i })).filter(({ s }) => !s.skipped);
    const failedAt = ran.findIndex(({ s }) => !s.ok);
    return failedAt > 0;
  });
  if (!realFailure) {
    problems.push(`${tag} failed before reaching the behaviour (the browser didn't start, or the very first step failed, which usually means the app wasn't running). Start the app and record it again.`);
  }

  if (Date.parse(before.startedAt) >= Date.parse(match.startedAt)) {
    problems.push(`${tag} was recorded after the passing session ${match.sessionId}. The failing run has to come first.`);
  }
  if (before.codeFingerprint && match.codeFingerprint && before.codeFingerprint === match.codeFingerprint) {
    problems.push(`${tag} and the passing session ${match.sessionId} ran on exactly the same code, so the difference isn't a fix. Something else (timing, data) changed.`);
  }
  if (before.commit && match.commit && isAncestor && isAncestor(before.commit, match.commit) === false) {
    problems.push(`${tag} ran on commit ${before.commit.slice(0, 8)}, which isn't an earlier version of the fixed code (${match.commit.slice(0, 8)}).`);
  }
  return problems;
}
