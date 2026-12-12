import { devices } from "playwright";

/**
 * The platforms a web product can be proven on today. Each one is a browser
 * shape Playwright can reproduce: a screen size, touch input, a mobile user
 * agent, and a browser engine. Native apps (iOS/Android/TV) need a different
 * runner and aren't listed here yet.
 */
export const WEB_PLATFORMS = ["web-desktop", "web-mobile", "web-tablet", "web-large"] as const;
export type Platform = (typeof WEB_PLATFORMS)[number];

export type BrowserName = "chromium" | "webkit" | "firefox";

/** One place a proof run happens: a platform, plus how to emulate it. */
export interface ProofTarget {
  /** Shown in the verdict and used as the evidence sub-folder. Defaults to platform + device/size. */
  name?: string;
  /** Which platform this target proves. Inferred from the device or viewport when left out. */
  platform?: Platform;
  /** A Playwright device name, e.g. "iPhone 15", "Pixel 7", "iPad Pro 11". */
  device?: string;
  /** Browser engine. Defaults to chromium; webkit is closest to Safari (install it with `npx playwright install webkit`). */
  browser?: BrowserName;
  /** [width, height] in CSS pixels. Overrides the device's own size. */
  viewport?: [number, number];
}

/** A target with every field filled in, ready to launch. */
export interface ResolvedTarget {
  name: string;
  platform: Platform;
  device?: string;
  browser: BrowserName;
  viewport: { width: number; height: number };
}

/** What runs for a platform when the spec doesn't list targets of its own. */
export const DEFAULT_TARGETS: Record<Platform, ProofTarget> = {
  "web-desktop": { platform: "web-desktop", viewport: [1440, 900] },
  "web-mobile": { platform: "web-mobile", device: "Pixel 7" },
  "web-tablet": { platform: "web-tablet", device: "iPad Pro 11" },
  "web-large": { platform: "web-large", viewport: [2560, 1440] },
};

export function isPlatform(p: unknown): p is Platform {
  return typeof p === "string" && (WEB_PLATFORMS as readonly string[]).includes(p);
}

export function assertPlatforms(list: unknown, where: string): Platform[] {
  if (!Array.isArray(list)) throw new Error(`${where} must be a list of platforms.`);
  for (const p of list) {
    if (!isPlatform(p)) {
      throw new Error(
        `${where}: unknown platform "${p}". Supported: ${WEB_PLATFORMS.join(", ")}. ` +
          `(Native iOS/Android/TV apps need a separate runner that isn't built yet.)`,
      );
    }
  }
  return list as Platform[];
}

/** Classifies a screen by its width, for targets that don't say which platform they are. */
function platformForWidth(width: number, isMobile: boolean): Platform {
  if (width < 600) return "web-mobile";
  if (width < 1024 || isMobile) return "web-tablet";
  if (width >= 2000) return "web-large";
  return "web-desktop";
}

export function resolveTarget(t: ProofTarget): ResolvedTarget {
  let width = 1280;
  let height = 720;
  let isMobile = false;
  if (t.device) {
    const d = devices[t.device];
    if (!d) {
      const close = Object.keys(devices)
        .filter((n) => !n.endsWith("landscape") && n.toLowerCase().includes(t.device!.toLowerCase().split(" ")[0]))
        .slice(-6)
        .reverse(); // newest devices are listed last
      throw new Error(`Unknown device "${t.device}".${close.length ? ` Did you mean: ${close.join(", ")}?` : ""}`);
    }
    ({ width, height } = d.viewport);
    isMobile = !!d.isMobile;
  }
  if (t.viewport) [width, height] = t.viewport;

  if (t.platform !== undefined && !isPlatform(t.platform)) assertPlatforms([t.platform], "target.platform");
  const platform = t.platform ?? platformForWidth(width, isMobile);
  const browser = t.browser ?? "chromium";
  const name = t.name ?? [platform, t.device ?? `${width}x${height}`, browser === "chromium" ? "" : browser].filter(Boolean).join(" ");
  return { name, platform, device: t.device, browser, viewport: { width, height } };
}

/**
 * Which targets a proof run covers:
 *   1. the spec's own `targets`, if it lists any;
 *   2. otherwise one default target per platform the project supports;
 *   3. otherwise (no platforms configured) a single desktop run, as before.
 */
export function targetsFor(specTargets: ProofTarget[] | undefined, projectPlatforms: Platform[] | undefined): ResolvedTarget[] {
  const raw = specTargets?.length
    ? specTargets
    : projectPlatforms?.length
      ? projectPlatforms.map((p) => DEFAULT_TARGETS[p])
      : [{ platform: "web-desktop" as const }];
  const resolved = raw.map(resolveTarget);
  const seen = new Set<string>();
  for (const t of resolved) {
    if (seen.has(t.name)) throw new Error(`Two targets are both named "${t.name}". Give one a distinct "name".`);
    seen.add(t.name);
  }
  return resolved;
}

/** Reads the platforms a ticket must be proven on from its body (the line `agentflow plan seed` writes). */
export function platformsFromTicketBody(body: string): Platform[] | undefined {
  // Trackers that store HTML (Azure DevOps, or a body edited in a rich-text UI) wrap
  // lines in tags; strip them and markdown emphasis so the line still matches.
  const text = body
    .replace(/<br\s*\/?>|<\/(p|div|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/[*_]{1,2}(Prove on:)[*_]{1,2}/gi, "$1");
  const m = /^\s*Prove on:\s*(.+)$/im.exec(text);
  if (!m) return undefined;
  const list = m[1].split(/[,\s]+/).map((s) => s.trim().replace(/`/g, "")).filter(Boolean);
  return assertPlatforms(list, "The ticket's \"Prove on\" line");
}

/**
 * Which platforms a ticket must be proven on before it can be resolved: its own
 * "Prove on:" line, else every platform the project supports, else (none
 * configured) no requirement, so any one verified session is enough.
 */
export function requiredPlatforms(ticketBody: string, projectPlatforms: Platform[] | undefined): { platforms: Platform[]; source: string } {
  const fromTicket = platformsFromTicketBody(ticketBody);
  if (fromTicket) return { platforms: fromTicket, source: 'the ticket\'s "Prove on" line' };
  if (projectPlatforms?.length) return { platforms: projectPlatforms, source: '"platforms" in agentflow.config.json' };
  return { platforms: [], source: "no platforms configured" };
}
