import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getEnv } from "@/lib/env";

/**
 * Signed, short-lived OAuth `state` for the LinkedIn connect flow. The link
 * is only handed out by the Telegram bot to configured chats, and the
 * callback refuses any state it didn't sign — so nobody else can attach (or
 * overwrite) the page connection.
 */
const TTL_MS = 30 * 60 * 1000;

function sign(payload: string, secret: string): string {
  return createHmac("sha256", `linkedin-oauth:${secret}`).update(payload).digest("base64url");
}

export function createState(secret = getEnv().TELEGRAM_WEBHOOK_SECRET, now = Date.now()): string {
  const payload = Buffer.from(
    JSON.stringify({ exp: now + TTL_MS, n: randomBytes(8).toString("hex") }),
  ).toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

export function verifyState(
  state: string | null,
  secret = getEnv().TELEGRAM_WEBHOOK_SECRET,
  now = Date.now(),
): boolean {
  if (!state) return false;
  const [payload, sig] = state.split(".");
  if (!payload || !sig) return false;
  const expected = Buffer.from(sign(payload, secret));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(payload, "base64url").toString()) as { exp?: number };
    return typeof exp === "number" && exp > now;
  } catch {
    return false;
  }
}
