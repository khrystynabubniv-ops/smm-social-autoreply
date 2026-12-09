import type { ParsedMetaEvent } from "@/lib/metaPayload";

export type OwnEventConfig = {
  ownAccountId?: string;
  ownUsernames: string[]; // lower-cased, no "@"
};

/**
 * Returns why an incoming event was authored by OUR OWN Instagram account
 * (bot reply via API, or a manual reply from the Universe account), or null
 * if it came from someone else and must be processed.
 *
 * Only the AUTHOR is checked: a third-party comment replying to one of our
 * comments (a thread) has `from` = that third party, so it still passes.
 *
 * Pure (no DB) — the sentReplyExternalId check lives in the route.
 */
export function ownEventReason(
  event: ParsedMetaEvent,
  config: OwnEventConfig,
): string | null {
  const { ownAccountId, ownUsernames } = config;

  if (event.source === "instagram_dm" && event.isEcho) {
    return `dm is_echo (mid ${event.externalId})`;
  }

  if (ownAccountId && event.senderId === ownAccountId) {
    return `sender id ${event.senderId} == INSTAGRAM_ACCOUNT_ID (${event.source} ${event.externalId})`;
  }

  // entry[].id is the account the webhook is delivered FOR — i.e. us. An
  // event whose author is that same id is ours, even if the env var is
  // missing. ("0" is what Meta's dashboard "Test" button sends — skip it.)
  if (event.entryId && event.entryId !== "0" && event.senderId === event.entryId) {
    return `sender id ${event.senderId} == entry.id (${event.source} ${event.externalId})`;
  }

  if (
    event.senderUsername &&
    ownUsernames.includes(event.senderUsername.replace(/^@/, "").toLowerCase())
  ) {
    return `username @${event.senderUsername} in OWN_USERNAMES (${event.source} ${event.externalId})`;
  }

  return null;
}
