import type { IncomingEvent } from "@prisma/client";
import { sendReplyToMeta } from "@/lib/meta";
import { getConnection, replyToComment } from "@/lib/linkedin/api";

/** Publishes the approved reply on the event's platform; returns its id. */
export async function sendReply(
  event: IncomingEvent,
  replyText: string,
): Promise<string | undefined> {
  if (event.source === "linkedin_comment") {
    const conn = await getConnection();
    if (!conn) throw new Error("LinkedIn is not connected (send /linkedin to the bot)");
    if (!event.mediaId) throw new Error(`LinkedIn event ${event.id} has no post URN`);
    return replyToComment(
      conn.accessToken,
      conn.organizationUrn,
      { urn: event.externalId, object: event.mediaId, parentComment: event.parentExternalId },
      replyText,
    );
  }
  return sendReplyToMeta(event, replyText);
}
