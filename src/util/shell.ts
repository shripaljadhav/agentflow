import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";

export interface ShellResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** Last lines of output. */
  tail: string;
}

/**
 * Runs a shell command in its own process group, teeing output to a log file,
 * and kills the whole group if it runs past the timeout.
 */
export function runShell(
  command: string,
  opts: { cwd: string; logPath: string; timeoutSeconds: number; env?: Record<string, string>; onOutput?: (chunk: string) => void },
): Promise<ShellResult> {
  const out = createWriteStream(opts.logPath, { flags: "a" });
  const started = Date.now();
  let tail = "";
  return new Promise((resolve) => {
    const child = spawn(command, { cwd: opts.cwd, shell: true, detached: true, env: { ...process.env, ...opts.env } });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        /* already gone */
      }
    }, opts.timeoutSeconds * 1000);
    const onData = (d: Buffer) => {
      out.write(d);
      const s = d.toString();
      tail = (tail + s).slice(-6000);
      opts.onOutput?.(s);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("close", (code) => {
      clearTimeout(timer);
      out.end();
      resolve({ exitCode: code, timedOut, durationMs: Date.now() - started, tail: tail.split("\n").slice(-20).join("\n").trim() });
    });
  });
}
