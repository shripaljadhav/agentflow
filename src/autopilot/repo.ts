import { execFileSync } from "node:child_process";

/** Thin, synchronous git/gh helpers for the autopilot. Every call runs in `root`. */
export class Repo {
  constructor(readonly root: string) {}

  git(args: string[]): string {
    try {
      return execFileSync("git", args, { cwd: this.root, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).trim();
    } catch (err) {
      const e = err as { stderr?: string; message: string };
      throw new Error(`git ${args.join(" ")} failed: ${(e.stderr || e.message).toString().trim()}`);
    }
  }

  tryGit(args: string[]): string | undefined {
    try {
      return this.git(args);
    } catch {
      return undefined;
    }
  }

  isRepo(): boolean {
    return this.tryGit(["rev-parse", "--is-inside-work-tree"]) === "true";
  }

  currentBranch(): string {
    return this.git(["rev-parse", "--abbrev-ref", "HEAD"]);
  }

  head(): string {
    return this.git(["rev-parse", "HEAD"]);
  }

  /** Uncommitted changes, ignoring AgentFlow's own session output. */
  pendingChanges(): string[] {
    // -z keeps each entry's leading status columns intact (and handles odd file names).
    const raw = execFileSync("git", ["status", "--porcelain", "-z", "--untracked-files=all"], { cwd: this.root, encoding: "utf-8" });
    const entries = raw.split("\0").filter(Boolean);
    const files: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const status = entries[i].slice(0, 2);
      files.push(entries[i].slice(3));
      if (status.includes("R") || status.includes("C")) i++; // a rename's original path follows
    }
    return files.filter((f) => !f.startsWith(".agentflow-sessions"));
  }

  hasOrigin(): boolean {
    return (this.tryGit(["remote"]) ?? "").split("\n").includes("origin");
  }

  /** True when origin is on GitHub and the gh CLI is signed in, so pull requests can be opened and merged. */
  canUseGitHub(): boolean {
    const url = this.hasOrigin() ? this.tryGit(["remote", "get-url", "origin"]) : undefined;
    if (!url || !/github\.com[:/]/.test(url)) return false;
    try {
      execFileSync("gh", ["auth", "status"], { cwd: this.root, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }

  /** Fetches the base branch from origin (if any) and returns the ref to start from. */
  baseRef(base: string): string {
    if (this.hasOrigin() && this.tryGit(["fetch", "-q", "origin", base]) !== undefined) return `origin/${base}`;
    return base;
  }

  /** Creates (or resets) `branch` at the tip of `base` and checks it out. */
  startBranch(branch: string, base: string): void {
    this.git(["switch", "-q", "-C", branch, this.baseRef(base)]);
  }

  switchTo(branch: string): void {
    this.git(["switch", "-q", branch]);
  }

  /** Commits everything except AgentFlow's session output. Returns false if there was nothing to commit. */
  commitAll(message: string): boolean {
    this.git(["add", "-A", "--", "."]);
    // Never commit AgentFlow's own output, whether or not the project ignores it.
    this.git(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ".agentflow-sessions"]);
    if (!this.tryGit(["diff", "--cached", "--name-only"])) return false;
    this.git(["-c", "user.name=" + this.identity().name, "-c", "user.email=" + this.identity().email, "commit", "-q", "-m", message]);
    return true;
  }

  private identity(): { name: string; email: string } {
    return {
      name: this.tryGit(["config", "user.name"]) || "AgentFlow",
      email: this.tryGit(["config", "user.email"]) || "agentflow@localhost",
    };
  }

  /** Files this branch changes compared with where it started from `base`. */
  changedFiles(base: string): string[] {
    const ref = this.tryGit(["rev-parse", "-q", "--verify", `origin/${base}`]) ? `origin/${base}` : base;
    return (this.tryGit(["diff", "--name-only", `${ref}...HEAD`]) ?? "").split("\n").filter(Boolean);
  }

  commitsAhead(base: string): number {
    const ref = this.tryGit(["rev-parse", "-q", "--verify", `origin/${base}`]) ? `origin/${base}` : base;
    return Number(this.tryGit(["rev-list", "--count", `${ref}..HEAD`]) ?? "0");
  }

  /**
   * Brings the latest base into the branch. Returns "unchanged" when base hadn't
   * moved, "merged" when it did and merged cleanly, "conflict" (merge aborted)
   * when a person has to sort it out.
   */
  updateFromBase(base: string): "unchanged" | "merged" | "conflict" {
    const ref = this.baseRef(base);
    if (this.tryGit(["merge-base", "--is-ancestor", ref, "HEAD"]) !== undefined) return "unchanged";
    if (this.tryGit(["-c", "user.name=" + this.identity().name, "-c", "user.email=" + this.identity().email, "merge", "-q", "--no-edit", ref]) === undefined) {
      this.tryGit(["merge", "--abort"]);
      return "conflict";
    }
    return "merged";
  }

  push(branch: string): void {
    if (this.hasOrigin()) this.git(["push", "-q", "-u", "origin", branch, "--force-with-lease"]);
  }

  /** Squash-merges `branch` into `base` locally and pushes base if there's a remote. */
  mergeLocally(branch: string, base: string, message: string): void {
    this.git(["switch", "-q", base]);
    if (this.hasOrigin()) this.tryGit(["pull", "-q", "--ff-only", "origin", base]);
    this.git(["merge", "-q", "--squash", branch]);
    this.git(["-c", "user.name=" + this.identity().name, "-c", "user.email=" + this.identity().email, "commit", "-q", "-m", message]);
    if (this.hasOrigin()) this.git(["push", "-q", "origin", base]);
    this.tryGit(["branch", "-q", "-D", branch]);
  }

  gh(args: string[]): string {
    try {
      return execFileSync("gh", args, { cwd: this.root, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    } catch (err) {
      const e = err as { stderr?: string; message: string };
      throw new Error(`gh ${args[0]} ${args[1] ?? ""} failed: ${(e.stderr || e.message).toString().trim()}`);
    }
  }

  /** Opens a pull request (or returns the one already open for the branch). */
  openPullRequest(branch: string, base: string, title: string, body: string): string {
    const existing = this.tryGh(["pr", "view", branch, "--json", "url,state", "--jq", 'select(.state=="OPEN") | .url']);
    if (existing) return existing;
    return this.gh(["pr", "create", "--base", base, "--head", branch, "--title", title, "--body", body]);
  }

  /** Squash-merges a pull request on GitHub and brings the local base up to date. */
  mergePullRequest(url: string, base: string): void {
    this.gh(["pr", "merge", url, "--squash", "--delete-branch"]);
    this.tryGit(["switch", "-q", base]);
    this.tryGit(["pull", "-q", "--ff-only", "origin", base]);
  }

  private tryGh(args: string[]): string | undefined {
    try {
      return this.gh(args) || undefined;
    } catch {
      return undefined;
    }
  }
}

/** Glob match for humanReviewPaths: "*" stays inside a folder, "**" crosses folders. */
export function matchesGlob(file: string, glob: string): boolean {
  const re = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/?/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${re}$`).test(file) || (!glob.includes("/") && new RegExp(`(^|/)${re}$`).test(file));
}
