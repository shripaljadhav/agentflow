import Anthropic from "@anthropic-ai/sdk";

export const DEFAULT_MODEL = "claude-opus-5-5";

export interface StructuredRequest<T> {
  system: string;
  user: string;
  /** JSON schema the answer must follow. */
  schema: Record<string, unknown>;
  /** Turns the parsed JSON into the result, throwing with a readable message if it's unusable. */
  validate: (raw: unknown) => T;
  /** What's being produced, for messages: "plan", "triage decision"... */
  noun: string;
  model?: string;
  maxTokens?: number;
  effort?: "low" | "medium" | "high";
  maxAttempts?: number;
  onProgress?: (message: string) => void;
  /** Message when the model declines. */
  refusalMessage?: (why: string) => string;
  /** Message when the answer runs out of room. */
  tooLongMessage?: string;
}

/**
 * One structured-output request to Claude, streamed, with the server-side
 * refusal fallback. If the answer fails `validate`, the problem goes back to
 * Claude and it gets another try, so whatever this returns has passed the same
 * checks the rest of AgentFlow applies.
 */
export async function askStructured<T>(req: StructuredRequest<T>): Promise<T> {
  const client = new Anthropic();
  const maxAttempts = req.maxAttempts ?? 3;
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: req.user }];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const stream = client.beta.messages.stream({
      model: req.model ?? DEFAULT_MODEL,
      max_tokens: req.maxTokens ?? 64000,
      // If the model declines (a rare false positive on ordinary work), the API
      // retries the same request on a fallback model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: req.effort ?? "high", format: { type: "json_schema", schema: req.schema } },
      system: req.system,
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
      throw new Error(req.refusalMessage?.(why) ?? `Claude declined to produce the ${req.noun} (${why}).`);
    }
    if (response.stop_reason === "max_tokens") {
      throw new Error(req.tooLongMessage ?? `The ${req.noun} was too long to finish in one response.`);
    }

    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("");

    let problem: string;
    try {
      return req.validate(JSON.parse(text));
    } catch (err) {
      problem = (err as Error).message;
    }

    if (attempt === maxAttempts) {
      throw new Error(`Claude's ${req.noun} still failed validation after ${maxAttempts} tries: ${problem}`);
    }
    req.onProgress?.(`${capitalize(req.noun)} failed validation (${problem}); asking Claude to fix it…`);
    messages.push({ role: "assistant", content: response.content });
    messages.push({ role: "user", content: `That ${req.noun} failed validation: ${problem}\nReturn the whole corrected output.` });
  }
  throw new Error("unreachable");
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const CREDENTIALS_HINT =
  'Sign in with "ant auth login", or set ANTHROPIC_API_KEY (get a key at https://console.anthropic.com).';

export function friendlyApiError(err: unknown): Error {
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
