import { getEnv } from "@/lib/env";
import type { IncomingEvent } from "@prisma/client";

// This app uses "Instagram API with Instagram Login" (a standalone Instagram
// product, no Facebook Page in the middle) — tokens are IGAA-prefixed
// Instagram User Access Tokens, and calls go through graph.instagram.com,
// NOT graph.facebook.com (which is for the classic Page-linked Instagram
// Graph API and rejects these tokens).
const GRAPH_API_BASE = "https://graph.instagram.com/v21.0";

const CAPTION_TIMEOUT_MS = 5000;
const CAPTION_MAX_CHARS = 500;

/**
 * Sends the final reply back to Meta. Returns the id Meta assigned to the
 * reply we just created (comment id / DM message id), if it gave one — stored
 * as IncomingEvent.sentReplyExternalId so its webhook echo can be ignored.
 *
 * - instagram_comment: `/{comment-id}/replies` via `instagram_business_manage_comments`.
 * - instagram_dm: `/me/messages` via `instagram_business_manage_messages`.
 */
export async function sendReplyToMeta(
  event: IncomingEvent,
  replyText: string,
): Promise<string | undefined> {
  if (event.source === "instagram_comment") {
    return replyToComment(event.externalId, replyText);
  }

  if (event.source === "instagram_dm") {
    return sendDirectMessage(event.senderId, replyText);
  }

  console.warn(
    `[meta] Unknown event source "${event.source}" for event ${event.id}, skipping send.`,
  );
  return undefined;
}

/**
 * Best-effort caption of the post a comment was left under, trimmed to 500
 * chars — context for the AI draft. Never throws: on missing permission,
 * timeout or any error returns undefined and the draft goes without it.
 * If the webhook didn't include media.id, resolves it from the comment.
 */
export async function getCommentPostCaption(
  commentId: string,
  mediaId?: string,
): Promise<{ caption?: string; mediaId?: string }> {
  const { META_PAGE_ACCESS_TOKEN } = getEnv();
  const get = async <T>(path: string): Promise<T | undefined> => {
    const res = await fetch(
      `${GRAPH_API_BASE}/${path}&access_token=${META_PAGE_ACCESS_TOKEN}`,
      { signal: AbortSignal.timeout(CAPTION_TIMEOUT_MS) },
    );
    if (!res.ok) {
      console.warn(
        `[meta] caption lookup failed (${path.split("?")[0]}): ${res.status} ${(await res.text()).slice(0, 300)}`,
      );
      return undefined;
    }
    return (await res.json()) as T;
  };

  try {
    let resolvedMediaId = mediaId;
    if (!resolvedMediaId) {
      const comment = await get<{ media?: { id?: string } }>(
        `${encodeURIComponent(commentId)}?fields=media`,
      );
      resolvedMediaId = comment?.media?.id;
    }
    if (!resolvedMediaId) return {};

    const media = await get<{ caption?: string }>(
      `${encodeURIComponent(resolvedMediaId)}?fields=caption`,
    );
    const caption = media?.caption?.trim().slice(0, CAPTION_MAX_CHARS);
    return { caption: caption || undefined, mediaId: resolvedMediaId };
  } catch (err) {
    console.warn(`[meta] caption lookup failed for comment ${commentId}`, err);
    return { mediaId };
  }
}

/**
 * Resolves an Instagram username from the numeric IGSID (Instagram-scoped
 * user id) Meta gives us in DM webhook payloads. Unlike comments, DM
 * webhooks don't include the sender's username directly — only their id —
 * so we look it up separately for display in Telegram. Best-effort: returns
 * undefined (falling back to showing the raw id) if the lookup fails.
 */
export async function getInstagramUsername(
  igsid: string,
): Promise<string | undefined> {
  const { META_PAGE_ACCESS_TOKEN } = getEnv();

  try {
    const res = await fetch(
      `${GRAPH_API_BASE}/${igsid}?fields=username&access_token=${META_PAGE_ACCESS_TOKEN}`,
    );
    if (!res.ok) {
      console.warn(
        `[meta] failed to resolve username for ${igsid}: ${res.status} ${await res.text()}`,
      );
      return undefined;
    }
    const data = (await res.json()) as { username?: string };
    return data.username;
  } catch (err) {
    console.warn(`[meta] failed to resolve username for ${igsid}`, err);
    return undefined;
  }
}

async function replyToComment(
  commentId: string,
  message: string,
): Promise<string | undefined> {
  const { META_PAGE_ACCESS_TOKEN } = getEnv();

  const res = await fetch(`${GRAPH_API_BASE}/${commentId}/replies`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message,
      access_token: META_PAGE_ACCESS_TOKEN,
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(
      `Meta Graph API error replying to comment ${commentId}: ${res.status} ${body}`,
    );
  }

  const data = (await res.json().catch(() => ({}))) as { id?: string };
  return data.id;
}

async function sendDirectMessage(
  recipientId: string,
  message: string,
): Promise<string | undefined> {
  const { META_PAGE_ACCESS_TOKEN } = getEnv();

  const res = await fetch(`${GRAPH_API_BASE}/me/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      recipient: { id: recipientId },
      message: { text: message },
      access_token: META_PAGE_ACCESS_TOKEN,
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(
      `Meta Graph API error sending DM to ${recipientId}: ${res.status} ${body}`,
    );
  }

  const data = (await res.json().catch(() => ({}))) as { message_id?: string };
  return data.message_id;
}
