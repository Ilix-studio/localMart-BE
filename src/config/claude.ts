import Anthropic from "@anthropic-ai/sdk";

/** Claude writes banner drafts once ANTHROPIC_API_KEY is set; without it the route answers 503. */
export const claudeConfigured = (): boolean => Boolean(process.env.ANTHROPIC_API_KEY);

/** The model for banner drafts. ANTHROPIC_MODEL overrides it, e.g. with a cheaper one. */
export const claudeModel = (): string => process.env.ANTHROPIC_MODEL || "claude-opus-5-5";

/**
 * A client per call: it's cheap, and it picks up ANTHROPIC_BASE_URL, which
 * the tests point at a fake server. An admin is waiting on the answer, so one
 * retry and a 45-second timeout rather than the SDK's ten minutes.
 */
export const claudeClient = (): Anthropic =>
  new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: 45_000, maxRetries: 1 });
