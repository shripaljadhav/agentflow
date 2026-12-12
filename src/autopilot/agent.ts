import { writeFileSync } from "node:fs";
import type { AgentFlowConfig, AgentPreset } from "../config.js";
import type { Ticket } from "../trackers/types.js";
import { runShell, type ShellResult } from "../util/shell.js";

/**
 * Commands that run each coding agent non-interactively on a prompt file.
 * They follow each tool's documented headless mode at the time of writing;
 * check them against the version you have installed, or set
 * autopilot.agent.command to your own. The prompt is in $AGENTFLOW_PROMPT_FILE.
 */
export const AGENT_PRESETS: Record<AgentPreset, string> = {
  claude: `claude -p "$(cat "$AGENTFLOW_PROMPT_FILE")" --permission-mode acceptEdits --allowedTools "Bash,Edit,Write,Read,Glob,Grep"`,
  codex: `codex exec --full-auto "$(cat "$AGENTFLOW_PROMPT_FILE")"`,
  cursor: `cursor-agent -p --force "$(cat "$AGENTFLOW_PROMPT_FILE")"`,
  gemini: `gemini --yolo -p "$(cat "$AGENTFLOW_PROMPT_FILE")"`,
};

export function agentCommand(config: AgentFlowConfig): string {
  const a = config.autopilot?.agent;
  if (a?.command) return a.command;
  return AGENT_PRESETS[a?.preset ?? "claude"];
}

export interface PromptInput {
  ticket: Ticket;
  isBug: boolean;
  specPath: string;
  appUrl?: string;
  devStackCommand?: string;
  attempt: number;
  /** What went wrong on the previous attempt, verbatim. */
  feedback?: string;
}

export function buildPrompt(p: PromptInput): string {
  const lines = [
    `You are implementing ticket ${p.ticket.id}: "${p.ticket.title}", unattended, using AgentFlow.`,
    `Read AGENTS.md and CONTEXT.md first and follow them. The ticket is the requirement: don't add, drop or reinterpret anything in it.`,
    ``,
    `--- Ticket ${p.ticket.id} ---`,
    p.ticket.description.replace(/<!-- agentflow:[a-z]+ -->/g, "").trim() || "(no description)",
    `--- end of ticket ---`,
    ``,
    `What to do:`,
    `1. Read the code that's relevant before changing anything. Fit the existing structure and conventions.`,
  ];
  if (p.isBug) {
    lines.push(
      `2. This is a BUG. Before changing any code, write the acceptance spec at ${p.specPath} that reproduces it, start the app,`,
      `   and run: agentflow proof run ${p.specPath}`,
      `   It must FAIL, at the step that shows the bug. That failing run is required evidence. Then fix the bug.`,
    );
  } else {
    lines.push(`2. Implement the ticket. Add or update unit tests the way this project already does.`);
    lines.push(`   Write the acceptance spec at ${p.specPath} covering every acceptance criterion as browser steps.`);
  }
  lines.push(
    `3. Run the app${p.devStackCommand ? ` (${p.devStackCommand})` : ""}${p.appUrl ? ` at ${p.appUrl}` : ""} and run: agentflow proof run ${p.specPath}`,
    `   It runs on every platform (phone, tablet, desktop, large screen as configured). Fix real problems until it passes.`,
    `   See docs/agents/proof.md for the spec format.`,
    `4. Run: agentflow gate`,
    `   It runs the project's checks and replays every earlier acceptance spec. If anything that used to work fails,`,
    `   fix your change. Never edit, weaken or retire an earlier spec to make it pass (only if this ticket changes that`,
    `   behaviour on purpose, and then say so in a file named AGENTFLOW_NOTES.md at the repo root).`,
    ``,
    `Rules:`,
    `- Stay on the current git branch. Don't commit, push, merge or switch branches: AgentFlow does that after checking your work.`,
    `- Don't resolve or close the ticket, and don't change its labels.`,
    `- Keep ${p.specPath} exactly where it is; it becomes a permanent regression check.`,
    `- If something only a person can answer blocks you, stop and write the question in AGENTFLOW_NOTES.md.`,
    `- AgentFlow re-runs the proof and the gate itself afterwards; claiming success doesn't count, passing does.`,
  );
  if (p.feedback) {
    lines.push(``, `This is attempt ${p.attempt}. The previous attempt was checked and did NOT pass:`, p.feedback, `Fix these problems.`);
  }
  return lines.join("\n");
}

export async function runAgent(
  config: AgentFlowConfig,
  prompt: string,
  opts: { cwd: string; promptFile: string; logPath: string; ticketId: string; specPath: string },
): Promise<ShellResult> {
  writeFileSync(opts.promptFile, prompt);
  return runShell(agentCommand(config), {
    cwd: opts.cwd,
    logPath: opts.logPath,
    timeoutSeconds: (config.autopilot?.agent?.timeoutMinutes ?? 60) * 60,
    env: { AGENTFLOW_PROMPT_FILE: opts.promptFile, AGENTFLOW_TICKET: opts.ticketId, AGENTFLOW_SPEC: opts.specPath },
  });
}
