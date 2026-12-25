import { z } from "zod";

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  META_APP_SECRET: z.string().min(1, "META_APP_SECRET is required"),
  META_VERIFY_TOKEN: z.string().min(1, "META_VERIFY_TOKEN is required"),
  META_PAGE_ACCESS_TOKEN: z
    .string()
    .min(1, "META_PAGE_ACCESS_TOKEN is required"),
  // Our own Instagram Business account id (== entry[].id in webhooks). Used
  // to drop events authored by our own account. INSTAGRAM_ACCOUNT_ID is the
  // canonical name; META_IG_ACCOUNT_ID is the older name, still accepted.
  // Optional so a missing value doesn't take the service down — a loud
  // warning is logged on boot instead (see src/instrumentation.ts).
  INSTAGRAM_ACCOUNT_ID: z.string().optional(),
  META_IG_ACCOUNT_ID: z.string().optional(),
  // Comma-separated usernames of our own account(s), fallback for when an
  // event carries a username but no id, e.g. "universe.group".
  OWN_USERNAMES: z.string().optional(),
  TELEGRAM_BOT_TOKEN: z.string().min(1, "TELEGRAM_BOT_TOKEN is required"),
  // Comma-separated chat ids, e.g. "545781428,531942630" — every one of them
  // gets its own copy of every card and can act on it (send/edit/etc).
  TELEGRAM_CHAT_IDS: z.string().min(1, "TELEGRAM_CHAT_IDS is required"),
  TELEGRAM_WEBHOOK_SECRET: z
    .string()
    .min(1, "TELEGRAM_WEBHOOK_SECRET is required"),
  // LinkedIn (optional — the integration stays off until these are set and
  // a page admin has connected via the bot's /linkedin command).
  LINKEDIN_CLIENT_ID: z.string().optional(),
  LINKEDIN_CLIENT_SECRET: z.string().optional(),
  LINKEDIN_ORG_ID: z.string().optional(), // numeric page id, if the admin manages several pages
  LINKEDIN_API_VERSION: z.string().default("202611"), // LinkedIn-Version header, YYYYMM
  LINKEDIN_POLL_MINUTES: z.coerce.number().min(1).default(10),
  LINKEDIN_POSTS_TO_WATCH: z.coerce.number().min(1).max(50).default(5),
  OPENROUTER_API_KEY: z.string().min(1, "OPENROUTER_API_KEY is required"),
  OPENROUTER_MODEL: z.string().min(1).default("anthropic/claude-sonnet-4.6"),
});

export type Env = z.infer<typeof envSchema>;

let cachedEnv: Env | undefined;

/**
 * Validates and returns process.env against the required schema.
 * Throws with a readable message on boot / first use if anything is missing.
 */
export function getEnv(): Env {
  if (cachedEnv) return cachedEnv;

  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid environment variables:\n${issues}`);
  }

  cachedEnv = parsed.data;
  return cachedEnv;
}

/** Our own IG account id, or undefined if not configured. */
export function getOwnAccountId(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const id = (env.INSTAGRAM_ACCOUNT_ID || env.META_IG_ACCOUNT_ID || "").trim();
  return id || undefined;
}

/** Lower-cased, without leading "@". */
export function getOwnUsernames(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return (env.OWN_USERNAMES ?? "")
    .split(",")
    .map((u) => u.trim().replace(/^@/, "").toLowerCase())
    .filter(Boolean);
}
