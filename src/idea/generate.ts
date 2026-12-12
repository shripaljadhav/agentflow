import Anthropic from "@anthropic-ai/sdk";
import { assertValidPlan, type PlanSpec, type StorySpec } from "../plan/schema.js";
import { WEB_PLATFORMS, type Platform } from "../proof/platforms.js";

/**
 * Turns a plain-language product idea into everything the rest of AgentFlow
 * needs: a product brief, an architecture doc, a few ADRs, and a validated
 * Epic → Feature → Story plan that `seedPlan` can turn into real tickets.
 *
 * One structured-output call to Claude produces all of it. The plan is then
 * checked with the same `assertValidPlan` that `agentflow plan seed` uses (plus
 * a dependency-cycle check); if it fails, the error goes back to Claude and it
 * gets another try, so a plan that reaches disk always seeds cleanly.
 *
 * Nothing here writes files or talks to a tracker — see ./write.ts and the
 * `idea` command in src/cli.ts.
 */

export const DEFAULT_IDEA_MODEL = "claude-opus-5-5";

export interface GeneratedAdr {
  title: string;
  slug: string;
  markdown: string;
}

export interface IdeaResult {
  productName: string;
  slug: string;
  productBrief: string;
  architecture: string;
  adrs: GeneratedAdr[];
  assumptions: string[];
  openQuestions: string[];
  /** Platforms the product supports, e.g. ["web-desktop", "web-mobile"]. */
  platforms: Platform[];
  plan: PlanSpec;
}

export interface GenerateOptions {
  model?: string;
  /** Short excerpts of an existing project (package.json, README) so the plan fits what's already there. */
  projectContext?: string;
  /** Called with a short status line while Claude works. */
  onProgress?: (message: string) => void;
}

const MAX_ATTEMPTS = 3;

const SYSTEM_PROMPT = `You are the planning step of AgentFlow, a tool where AI coding agents implement tickets unattended and every ticket must be proven in a real browser (Playwright) before it can be closed.

You receive a plain-language product idea, sometimes only one sentence. Turn it into a complete starting plan without asking questions: where the idea leaves something open, make a sensible, conventional choice and record it in "assumptions" so a human can review it. Put anything a human genuinely has to decide (pricing, legal, brand, a paid third-party provider) in "openQuestions".

Write:

1. productBrief (Markdown, no top-level title): sections "## What is this?", "## Who is it for?", "## Why does it need to exist?", "## What's explicitly out of scope (for now)?". Plain language. The out-of-scope list should be concrete.

2. architecture (Markdown, no top-level title): sections "## System shape" (moving parts and how they talk, in words), "## Tech stack", "## Data model" (main entities and relations), "## Non-functional constraints". Prefer a boring, widely used stack that one agent can run locally with a single command. If project context is given, fit the existing stack instead of replacing it. Do not link ADRs yourself; links are added for you.

3. adrs: 2 to 5 real architectural decisions (stack, data store, auth approach, hosting...). Each: title, slug (kebab-case), markdown with "## Context", "## Decision", "## Consequences".

4. plan: an Epic → Feature → Story breakdown.
   - Start small: enough to get the product's spine working end to end. Usually 2–5 epics and 8–25 stories in total. A first epic for project setup (repo, dev stack, CI) is fine when nothing exists yet.
   - ids: epics "E1", features "F1.1", stories "S1.1.1". Unique across the whole plan.
   - Every story is a thin vertical slice an agent can finish in one sitting, with a user-visible result where possible.
   - acceptanceCriteria: 2–5 lines, each "Given …, when …, then …", concrete and observable in a browser (what the user clicks, types and sees). For backend-only stories, observable through an API response or a test.
   - userStory: "As a …, I want …, so that …".
   - context: what already exists at that point and what this story adds.
   - dependsOn: only real ordering constraints, using ids from this plan. No cycles.
   - readyForAgent: true when the story is fully specified; false when it needs a human decision first (it should then relate to an open question).
   - platforms: leave empty when the story must work on every platform the product supports. List platforms only when the story really is platform-specific (e.g. ["web-mobile"] for a bottom navigation bar shown only on phones).
   - Use empty strings/arrays for fields that don't apply.

5. platforms: the platforms the product supports, from: web-desktop (laptop/desktop browser), web-mobile (phone browser), web-tablet (tablet browser), web-large (large or TV-sized screens). Every story is proven with a recorded browser run on each platform it affects before its ticket can be closed, so list what the product genuinely has to work on. For a consumer web app that is usually web-desktop and web-mobile; add web-tablet or web-large only when the idea calls for them. Native iOS/Android apps can't be proven yet: if the idea asks for one, plan a responsive web app, list web-mobile, and say so in assumptions.

Also give productName (human-readable) and slug (short kebab-case, used for file names).`;

const STRING = { type: "string" } as const;
const STRING_ARRAY = { type: "array", items: STRING } as const;
const PLATFORM_ARRAY = { type: "array", items: { type: "string", enum: [...WEB_PLATFORMS] } } as const;

function obj(properties: Record<string, unknown>) {
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

const STORY_SCHEMA = obj({
  id: STRING,
  title: STRING,
  context: STRING,
  userStory: STRING,
  requirements: STRING_ARRAY,
  businessRules: STRING_ARRAY,
  acceptanceCriteria: STRING_ARRAY,
  dependsOn: STRING_ARRAY,
  readyForAgent: { type: "boolean" },
  platforms: PLATFORM_ARRAY,
});

const FEATURE_SCHEMA = obj({ id: STRING, title: STRING, description: STRING, stories: { type: "array", items: STORY_SCHEMA } });
const EPIC_SCHEMA = obj({ id: STRING, title: STRING, description: STRING, features: { type: "array", items: FEATURE_SCHEMA } });

export const IDEA_OUTPUT_SCHEMA = obj({
  productName: STRING,
  slug: STRING,
  productBrief: STRING,
  architecture: STRING,
  adrs: { type: "array", items: obj({ title: STRING, slug: STRING, markdown: STRING }) },
  assumptions: STRING_ARRAY,
  openQuestions: STRING_ARRAY,
  platforms: PLATFORM_ARRAY,
  plan: obj({ product: STRING, summary: STRING, epics: { type: "array", items: EPIC_SCHEMA } }),
});

export async function generateFromIdea(idea: string, opts: GenerateOptions = {}): Promise<IdeaResult> {
  const client = new Anthropic();
  const model = opts.model ?? DEFAULT_IDEA_MODEL;

  let userText = `Product idea:\n\n${idea.trim()}`;
  if (opts.projectContext) {
    userText += `\n\nThis is going into an existing project. Excerpts:\n\n${opts.projectContext}`;
  }
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: userText }];

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const stream = client.beta.messages.stream({
      model,
      max_tokens: 64000,
      // If the model declines (a rare safety false positive on an ordinary
      // product idea), the API retries the same request on a fallback model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: {
        effort: "high",
        format: { type: "json_schema", schema: IDEA_OUTPUT_SCHEMA },
      },
      system: SYSTEM_PROMPT,
      messages,
    });
    let response: Anthropic.Beta.BetaMessage;
    try {
      response = await stream.finalMessage();
    } catch (err) {
      throw friendlyApiError(err);
    }

    if (response.stop_reason === "refusal") {
      const why = response.stop_details?.explanation ?? "no reason given";
      throw new Error(`Claude declined to plan this idea (${why}). Try rewording it.`);
    }
    if (response.stop_reason === "max_tokens") {
      throw new Error("The plan was too long to finish in one response. Try a narrower idea, or split it into two.");
    }

    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("");

    let problem: string;
    try {
      return normalize(JSON.parse(text));
    } catch (err) {
      problem = (err as Error).message;
    }

    if (attempt === MAX_ATTEMPTS) {
      throw new Error(`Claude's plan still failed validation after ${MAX_ATTEMPTS} tries: ${problem}`);
    }
    opts.onProgress?.(`Plan failed validation (${problem}); asking Claude to fix it…`);
    messages.push({ role: "assistant", content: response.content });
    messages.push({
      role: "user",
      content: `That plan failed validation: ${problem}\nReturn the whole corrected output.`,
    });
  }
  throw new Error("unreachable");
}

/** Validates the raw model output and cleans it into the shapes the rest of AgentFlow uses. */
export function normalize(raw: unknown): IdeaResult {
  const r = raw as IdeaResult;
  if (!r || typeof r !== "object" || !r.plan) throw new Error("Output is missing the plan.");

  // Drop empty optional fields so the plan YAML reads like a hand-written one.
  for (const epic of r.plan.epics ?? []) {
    if (!epic.description) delete epic.description;
    for (const feature of epic.features ?? []) {
      if (!feature.description) delete feature.description;
      feature.stories = (feature.stories ?? []).map(cleanStory);
    }
  }
  if (!r.plan.product) r.plan.product = r.productName;
  const platforms = [...new Set(r.platforms?.length ? r.platforms : (["web-desktop"] as Platform[]))];
  r.plan = { product: r.plan.product, ...(r.plan.summary ? { summary: r.plan.summary } : {}), platforms, epics: r.plan.epics };

  const plan = assertValidPlan(r.plan);
  assertNoDependencyCycles(plan);

  return {
    productName: r.productName || plan.product,
    slug: toSlug(r.slug || r.productName || plan.product),
    productBrief: r.productBrief ?? "",
    architecture: r.architecture ?? "",
    adrs: (r.adrs ?? []).map((a) => ({ ...a, slug: toSlug(a.slug || a.title) })),
    assumptions: r.assumptions ?? [],
    openQuestions: r.openQuestions ?? [],
    platforms,
    plan,
  };
}

function cleanStory(s: StorySpec): StorySpec {
  const out: StorySpec = { id: s.id, title: s.title, acceptanceCriteria: s.acceptanceCriteria };
  if (s.context) out.context = s.context;
  if (s.userStory) out.userStory = s.userStory;
  if (s.requirements?.length) out.requirements = s.requirements;
  if (s.businessRules?.length) out.businessRules = s.businessRules;
  if (s.dependsOn?.length) out.dependsOn = s.dependsOn;
  out.readyForAgent = s.readyForAgent !== false;
  // Key order: put acceptanceCriteria after the descriptive fields, like the example plan.
  const { acceptanceCriteria, dependsOn, readyForAgent, ...rest } = out;
  return {
    ...rest,
    acceptanceCriteria,
    ...(dependsOn ? { dependsOn } : {}),
    ...(s.platforms?.length ? { platforms: [...new Set(s.platforms)] } : {}),
    readyForAgent,
  };
}

export function assertNoDependencyCycles(plan: PlanSpec): void {
  const deps = new Map<string, string[]>();
  for (const e of plan.epics) for (const f of e.features) for (const s of f.stories) deps.set(s.id, s.dependsOn ?? []);

  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string, trail: string[]): void => {
    if (state.get(id) === "done") return;
    if (state.get(id) === "visiting") {
      throw new Error(`Dependency cycle: ${[...trail.slice(trail.indexOf(id)), id].join(" -> ")}`);
    }
    state.set(id, "visiting");
    for (const d of deps.get(id) ?? []) visit(d, [...trail, id]);
    state.set(id, "done");
  };
  for (const id of deps.keys()) visit(id, []);
}

const CREDENTIALS_HINT =
  'Sign in with "ant auth login", or set ANTHROPIC_API_KEY (get a key at https://console.anthropic.com).';

function friendlyApiError(err: unknown): Error {
  if (err instanceof Anthropic.AuthenticationError) {
    return new Error(`Anthropic rejected the credentials. ${CREDENTIALS_HINT}`);
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new Error("Anthropic rate limit hit. Wait a minute and run the same command again.");
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new Error("Couldn't reach the Anthropic API. Check your internet connection and try again.");
  }
  if (err instanceof Anthropic.APIError) {
    return new Error(`Anthropic API error ${err.status ?? ""}: ${err.message}`);
  }
  const msg = (err as Error)?.message ?? String(err);
  if (/api[_ ]?key|auth/i.test(msg)) return new Error(`No Anthropic credentials found. ${CREDENTIALS_HINT}`);
  return err as Error;
}

export function toSlug(s: string): string {
  const slug = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50)
    .replace(/-+$/g, "");
  return slug || "product";
}
