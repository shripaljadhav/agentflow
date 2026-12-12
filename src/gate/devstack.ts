import { spawn, type ChildProcess } from "node:child_process";
import { openSync, closeSync } from "node:fs";

export async function isReachable(url: string, timeoutMs = 3000): Promise<boolean> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    await fetch(url, { signal: ctrl.signal, redirect: "manual" });
    clearTimeout(timer);
    return true; // any HTTP answer means something is serving
  } catch {
    return false;
  }
}

export interface RunningStack {
  stop(): Promise<void>;
}

/**
 * Starts the project's dev stack in its own process group (so stopping it also
 * stops whatever it spawned) and waits until `url` answers.
 */
export async function bootDevStack(command: string, url: string, cwd: string, logFile: string, timeoutSeconds: number): Promise<RunningStack> {
  const fd = openSync(logFile, "a");
  const child: ChildProcess = spawn(command, { cwd, shell: true, detached: true, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  let exited: number | null = null;
  child.on("exit", (code) => (exited = code ?? -1));

  const stop = async () => {
    if (exited !== null || child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      return;
    }
    for (let i = 0; i < 50 && exited === null; i++) await new Promise((r) => setTimeout(r, 100));
    if (exited === null) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  };

  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    if (exited !== null) throw new Error(`The dev stack command exited (code ${exited}) before ${url} came up. See ${logFile}.`);
    if (await isReachable(url, 2000)) return { stop };
    await new Promise((r) => setTimeout(r, 500));
  }
  await stop();
  throw new Error(`${url} didn't come up within ${timeoutSeconds}s of running "${command}". See ${logFile}.`);
}
