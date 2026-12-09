import OpenAI from "openai";
import { getEnv } from "@/lib/env";

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export function getLlmClient(): OpenAI {
  const { OPENROUTER_API_KEY } = getEnv();
  return new OpenAI({
    baseURL: OPENROUTER_BASE_URL,
    apiKey: OPENROUTER_API_KEY,
    // A webhook-triggered pipeline must not hang: fail fast into the fallback.
    timeout: 25_000,
    maxRetries: 1,
  });
}

/** Per-request headers: OpenRouter attribution + LiteLLM-style usage tags. */
export function llmHeaders(feature: string): Record<string, string> {
  return {
    "HTTP-Referer": "https://smm-social-autoreply-production.up.railway.app",
    "X-Title": "smm-social-autoreply",
    "x-litellm-tags": `service:smm-social-autoreply,feature:${feature}`,
  };
}

/**
 * Wraps untrusted text in a tag the model is told to treat as data only.
 * Strips any copy of the tag from inside the text so it can't "close" the
 * wrapper early and smuggle instructions outside it.
 */
export function wrapUntrusted(tag: string, text: string, maxChars: number): string {
  const tagRe = new RegExp(`<\\s*/?\\s*${tag}\\s*>`, "gi");
  const clean = text.replace(tagRe, " ").slice(0, maxChars);
  return `<${tag}>${clean}</${tag}>`;
}
