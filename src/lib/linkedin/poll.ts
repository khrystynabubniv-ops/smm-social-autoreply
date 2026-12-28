import { getEnv } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import { prepareReply, type PreparedReply } from "@/lib/classify";
import { FALLBACK_DRAFT } from "@/lib/draftReply";
import { notifyTelegram } from "@/lib/notify";
import { getChatIds, sendMessageToChats } from "@/lib/telegram";
import {
  getConnection,
  linkedInConfigured,
  listComments,
  recentOrgPosts,
} from "@/lib/linkedin/api";
import type { LinkedInComment } from "@/lib/linkedin/parse";

// Re-read a little before the last poll so a comment created mid-poll isn't
// missed; duplicates are dropped by the unique externalId.
const OVERLAP_MS = 10 * 60 * 1000;
const EXPIRY_WARN_MS = 7 * 24 * 60 * 60 * 1000;

// Reply counts seen per top-level comment — we only fetch a thread's
// replies when its count grew (saves API calls; resets on restart).
const seenReplyCounts = new Map<string, number>();

let running = false;

/** One polling pass: new comments on the page's recent posts → Telegram. */
export async function pollLinkedIn(): Promise<void> {
  if (running || !linkedInConfigured()) return;
  running = true;
  try {
    const conn = await getConnection();
    if (!conn) return;
    await warnIfExpiring(conn);
    if (conn.expiresAt <= new Date()) return;

    const startedAt = new Date();
    const since = Math.max(
      conn.connectedAt.getTime(),
      (conn.lastPolledAt?.getTime() ?? conn.connectedAt.getTime()) - OVERLAP_MS,
    );
    const { LINKEDIN_POSTS_TO_WATCH } = getEnv();
    const posts = await recentOrgPosts(conn.accessToken, conn.organizationUrn, LINKEDIN_POSTS_TO_WATCH);

    // One broken post / thread must not stop the rest of the pass.
    for (const post of posts) {
      let topLevel: LinkedInComment[];
      try {
        topLevel = await listComments(conn.accessToken, post.urn);
      } catch (err) {
        console.error(`[linkedin] comments of ${post.urn} failed`, err);
        continue;
      }
      const candidates: LinkedInComment[] = [...topLevel];
      for (const c of topLevel) {
        if (c.replyCount > (seenReplyCounts.get(c.urn) ?? 0)) {
          try {
            candidates.push(...(await listComments(conn.accessToken, c.urn)));
            seenReplyCounts.set(c.urn, c.replyCount);
          } catch (err) {
            console.error(`[linkedin] replies of ${c.urn} failed`, err);
          }
        }
      }
      for (const comment of candidates) {
        if (comment.createdAt < since) continue;
        try {
          await handleComment(comment, conn.organizationUrn, post.text);
        } catch (err) {
          console.error(`[linkedin] handling ${comment.urn} failed`, err);
        }
      }
    }

    await prisma.linkedInConnection.update({
      where: { id: "default" },
      data: { lastPolledAt: startedAt },
    });
  } catch (err) {
    console.error("[linkedin] poll failed", err);
  } finally {
    running = false;
  }
}

async function handleComment(comment: LinkedInComment, orgUrn: string, postText?: string) {
  // Our own comments (bot replies or manual ones from the page) never notify.
  if (comment.actor === orgUrn) return;
  const sentByBot = await prisma.incomingEvent.findFirst({
    where: { sentReplyExternalId: comment.urn },
    select: { id: true },
  });
  if (sentByBot) return;

  const exists = await prisma.incomingEvent.findUnique({
    where: { externalId: comment.urn },
    select: { id: true },
  });
  if (exists) return;

  const created = await prisma.incomingEvent.create({
    data: {
      source: "linkedin_comment",
      externalId: comment.urn,
      senderId: comment.actor,
      senderUsername: null,
      text: comment.text,
      senderConversationKey: `linkedin_comment:${comment.actor}`,
      mediaId: comment.object,
      parentExternalId: comment.parentComment ?? null,
      createdAt: new Date(comment.createdAt),
    },
  });

  let reply: PreparedReply;
  try {
    reply = await prepareReply({ ...created, postCaption: postText?.slice(0, 500) });
  } catch (err) {
    console.error(`[linkedin] reply preparation failed for ${comment.urn}`, err);
    reply = {
      categoryId: null, tier: null, confidence: null,
      proposedReply: FALLBACK_DRAFT.draft, template: null, draftSource: "fallback",
      recommendation: FALLBACK_DRAFT.recommendation, aiNote: FALLBACK_DRAFT.note,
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
    },
  });
  await notifyTelegram(updated, reply.template);
}

async function warnIfExpiring(conn: {
  expiresAt: Date;
  refreshToken: string | null;
  lastExpiryWarningAt: Date | null;
}) {
  const left = conn.expiresAt.getTime() - Date.now();
  if (left > EXPIRY_WARN_MS) return;
  const warnedRecently =
    conn.lastExpiryWarningAt && Date.now() - conn.lastExpiryWarningAt.getTime() < 24 * 60 * 60 * 1000;
  if (warnedRecently) return;
  const days = Math.max(0, Math.ceil(left / (24 * 60 * 60 * 1000)));
  await sendMessageToChats(
    getChatIds(),
    left > 0
      ? `⚠️ Доступ до LinkedIn спливає через ${days} дн. Надішли боту /linkedin і підключи сторінку заново.`
      : "⚠️ Доступ до LinkedIn сплив — нові коментарі не приходять. Надішли боту /linkedin і підключи сторінку заново.",
  );
  await prisma.linkedInConnection.update({
    where: { id: "default" },
    data: { lastExpiryWarningAt: new Date() },
  });
}

let timer: ReturnType<typeof setInterval> | undefined;

/** Starts the in-process poller (called once from instrumentation). */
export function startLinkedInPoller(): void {
  if (timer || !linkedInConfigured()) return;
  const minutes = getEnv().LINKEDIN_POLL_MINUTES;
  timer = setInterval(() => void pollLinkedIn(), minutes * 60 * 1000);
  setTimeout(() => void pollLinkedIn(), 30_000);
  console.info(`[linkedin] poller started, every ${minutes} min`);
}
