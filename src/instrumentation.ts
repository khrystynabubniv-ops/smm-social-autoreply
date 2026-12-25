import { getOwnAccountId } from "@/lib/env";

/** Runs once on server start (Next.js instrumentation hook). */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    try {
      const { startLinkedInPoller } = await import("@/lib/linkedin/poll");
      startLinkedInPoller();
    } catch (err) {
      console.error("[startup] LinkedIn poller not started", err);
    }
  }

  if (!getOwnAccountId()) {
    console.warn(
      "[startup] ⚠️ INSTAGRAM_ACCOUNT_ID is NOT set — the own-account filter " +
        "falls back to entry[].id of each webhook only. Set INSTAGRAM_ACCOUNT_ID " +
        "to our Instagram Business account id (entry[].id of any real Meta " +
        "webhook; it is logged on every webhook while the variable is missing).",
    );
  }
}
