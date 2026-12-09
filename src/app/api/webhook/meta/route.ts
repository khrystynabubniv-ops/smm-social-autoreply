import { NextRequest, NextResponse } from "next/server";
import { getEnv, getOwnAccountId, getOwnUsernames } from "@/lib/env";
import { isValidMetaSignature } from "@/lib/metaSignature";
import {
  parseMetaPayload,
  type MetaWebhookPayload,
  type ParsedMetaEvent,
} from "@/lib/metaPayload";
import { prepareReply, type PreparedReply } from "@/lib/classify";
import { FALLBACK_DRAFT } from "@/lib/draftReply";
import { ownEventReason } from "@/lib/ownEvents";
import { getInstagramUsername } from "@/lib/meta";
import { prisma } from "@/lib/prisma";
import { notifyTelegram } from "@/lib/notify";

// Meta's subscription verification handshake.
// https://developers.facebook.com/docs/graph-api/webhooks/getting-started#verification-requests
export async function GET(request: NextRequest) {
  const { META_VERIFY_TOKEN } = getEnv();
  const params = request.nextUrl.searchParams;

  const mode = params.get("hub.mode");
  const verifyToken = params.get("hub.verify_token");
  const challenge = params.get("hub.challenge");

  if (mode === "subscribe" && verifyToken === META_VERIFY_TOKEN && challenge) {
    return new NextResponse(challenge, { status: 200 });
  }

  return new NextResponse("Forbidden", { status: 403 });
}

export async function POST(request: NextRequest) {
  const rawBody = await request.text();
  const signature = request.headers.get("x-hub-signature-256");

  if (!isValidMetaSignature(rawBody, signature)) {
    return new NextResponse("Invalid signature", { status: 401 });
  }

  // Always ack 200 fast — Meta expects a response within ~20s and will retry
  // (potentially duplicating events) if we're slow or non-2xx.
  processPayload(rawBody).catch((err) => {
    console.error("[webhook:meta] failed to process payload", err);
  });

  return new NextResponse("EVENT_RECEIVED", { status: 200 });
}

async function processPayload(rawBody: string): Promise<void> {
  let payload: MetaWebhookPayload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    console.error("[webhook:meta] received non-JSON body, ignoring");
    return;
  }

  const rawEvents = parseMetaPayload(payload);

  if (rawEvents.length === 0) {
    // Nothing matched our parser's expected shape — log the raw payload so we
    // can see exactly what this Instagram product actually sends and fix the
    // parser, instead of silently dropping it.
    console.log("[webhook:meta] payload matched 0 events, raw body:", rawBody);
    return;
  }

  const ownAccountId = getOwnAccountId();
  if (!ownAccountId) {
    const entryIds = [...new Set(rawEvents.map((e) => e.entryId).filter(Boolean))];
    console.warn(
      `[webhook:meta] INSTAGRAM_ACCOUNT_ID is not set — entry[].id in this payload: ${entryIds.join(", ") || "(none)"}`,
    );
  }

  // Drop everything authored by our own account (bot replies, manual
  // replies from the Universe account) BEFORE any DB write or Telegram card.
  const events: ParsedMetaEvent[] = [];
  for (const event of rawEvents) {
    const reason = await ownEventReasonWithDb(event, {
      ownAccountId,
      ownUsernames: getOwnUsernames(),
    });
    if (reason) {
      console.info(`[webhook:meta] ignored own event: ${reason}`);
      continue;
    }
    events.push(event);
  }

  for (const parsed of events) {
    try {
      // DM webhooks only give us the sender's numeric id, not their
      // username (comments already include it) — resolve it for display.
      const senderUsername =
        parsed.senderUsername ??
        (parsed.source === "instagram_dm"
          ? await getInstagramUsername(parsed.senderId)
          : undefined);

      const created = await prisma.incomingEvent.create({
        data: {
          source: parsed.source,
          externalId: parsed.externalId,
          senderId: parsed.senderId,
          senderUsername,
          text: parsed.text,
          senderConversationKey: `${parsed.source}:${parsed.senderId}`,
          mediaId: parsed.mediaId,
        },
      });

      // The event is stored; from here on it must reach Telegram WITH a
      // draft no matter what fails (LLM, DB lookup, caption fetch...).
      let reply: PreparedReply;
      try {
        reply = await prepareReply(created);
      } catch (err) {
        console.error(
          `[webhook:meta] reply preparation failed for ${parsed.externalId}, using fallback draft`,
          err,
        );
        reply = {
          categoryId: null,
          tier: null,
          confidence: null,
          proposedReply: FALLBACK_DRAFT.draft,
          template: null,
          draftSource: "fallback",
          recommendation: FALLBACK_DRAFT.recommendation,
          aiNote: FALLBACK_DRAFT.note,
          needsHumanCheck: true,
        };
      }

      const updated = await prisma.incomingEvent.update({
        where: { id: created.id },
        data: {
          categoryId: reply.categoryId,
          tier: reply.tier,
          confidence: reply.confidence,
          proposedReply: reply.proposedReply,
          draftSource: reply.draftSource,
          recommendation: reply.recommendation,
          aiNote: reply.aiNote,
          needsHumanCheck: reply.needsHumanCheck,
          mediaId: reply.mediaId ?? parsed.mediaId,
        },
      });

      await notifyTelegram(updated, reply.template);
    } catch (err: unknown) {
      // Unique constraint violation on externalId = duplicate delivery from Meta, ignore.
      if (isUniqueConstraintError(err)) {
        console.log(
          `[webhook:meta] duplicate event ignored: ${parsed.externalId}`,
        );
        continue;
      }
      console.error(
        `[webhook:meta] failed to handle event ${parsed.externalId}`,
        err,
      );
    }
  }
}

/**
 * ownEventReason + safety net for bot replies: an incoming event whose id
 * matches a reply we published via the API (sentReplyExternalId) is ours.
 */
async function ownEventReasonWithDb(
  event: ParsedMetaEvent,
  config: Parameters<typeof ownEventReason>[1],
): Promise<string | null> {
  const reason = ownEventReason(event, config);
  if (reason) return reason;

  const sentByBot = await prisma.incomingEvent.findFirst({
    where: { sentReplyExternalId: event.externalId },
    select: { id: true },
  });
  return sentByBot
    ? `externalId ${event.externalId} is our bot's sent reply (event ${sentByBot.id})`
    : null;
}

function isUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "P2002"
  );
}
