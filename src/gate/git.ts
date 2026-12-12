import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** Where the project's code stood when something ran. All fields are absent outside a git repository. */
export interface CodeState {
  /** HEAD commit, if the repository has one. */
  commit?: string;
  /** True when there were uncommitted changes (other than AgentFlow's own session output). */
  dirty?: boolean;
  /**
   * A hash of every tracked and untracked (non-ignored) file's content. Two runs
   * with the same fingerprint ran against exactly the same code, specs included,
   * committed or not.
   */
  codeFingerprint?: string;
}

/** Folders that hold AgentFlow's own output and never count as a code change. */
const OWN_OUTPUT = [".agentflow-sessions"];

function git(root: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 });
  } catch {
    return undefined;
  }
}

function isOwnOutput(file: string): boolean {
  return OWN_OUTPUT.some((dir) => file === dir || file.startsWith(dir + "/"));
}

export function codeState(root: string): CodeState {
  if (git(root, ["rev-parse", "--is-inside-work-tree"])?.trim() !== "true") return {};
  const top = git(root, ["rev-parse", "--show-toplevel"])?.trim() ?? root;
  const commit = git(root, ["rev-parse", "--verify", "-q", "HEAD"])?.trim() || undefined;

  const status = (git(top, ["status", "--porcelain", "--untracked-files=all"]) ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3).replace(/^"|"$/g, "").split(" -> ").pop()!);
  const dirty = status.some((f) => !isOwnOutput(f));

  const files = (git(top, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]) ?? "")
    .split("\0")
    .filter((f) => f && !isOwnOutput(f));
  const hash = createHash("sha256");
  for (const f of [...new Set(files)].sort()) {
    const abs = path.join(top, f);
    const content = existsSync(abs) ? createHash("sha256").update(readFileSync(abs)).digest("hex") : "deleted";
    hash.update(`${f}\0${content}\n`);
  }
  return { commit, dirty, codeFingerprint: hash.digest("hex") };
}

/** True when `ancestor` is `descendant` or one of its ancestors. Undefined when git can't tell (e.g. a commit is missing). */
export function isAncestor(root: string, ancestor: string, descendant: string): boolean | undefined {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd: root, stdio: "ignore" });
    return true;
  } catch (err) {
    return (err as { status?: number }).status === 1 ? false : undefined;
  }
}
