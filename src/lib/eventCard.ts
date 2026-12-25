import { escapeHtml } from "@/lib/escapeHtml";
import { prisma } from "@/lib/prisma";
import type { Template } from "@prisma/client";
import { postUrl } from "@/lib/linkedin/parse";

const HEADER: Record<string, string> = {
  instagram_dm: "💬 Нове повідомлення в директ",
  instagram_comment: "💬 Новий коментар",
  linkedin_comment: "💼 Новий коментар у LinkedIn",
};

export type CardEvent = {
  source: string;
  senderUsername: string | null;
  senderId: string;
  text: string;
  proposedReply: string | null;
  categoryId: string | null;
  tier: string | null;
  confidence: number | null;
  draftSource?: string | null;
  recommendation?: string | null;
  aiNote?: string | null;
  needsHumanCheck?: boolean;
  createdAt?: Date;
  mediaId?: string | null;
};

/** Looks up the Template row for an event's category, if any — used for
 * hasPlaceholder and the "Приклади з FAQ" block when rendering a card. */
export async function getEventTemplate(event: {
  categoryId: string | null;
}): Promise<Template | null> {
  if (!event.categoryId) return null;
  return prisma.template.findUnique({
    where: { categoryId: event.categoryId },
  });
}

function usernameLabel(event: CardEvent): string {
  // LinkedIn doesn't let us read commenters' names — link to the post instead.
  if (event.source === "linkedin_comment") {
    return event.mediaId
      ? `<a href="${escapeHtml(postUrl(event.mediaId)).replace(/"/g, "&quot;")}">автор у LinkedIn (відкрити пост)</a>`
      : "автор у LinkedIn";
  }
  return event.senderUsername
    ? `@${escapeHtml(event.senderUsername)}`
    : escapeHtml(event.senderId);
}

function formatWhen(date: Date): string {
  const tz = { timeZone: "Europe/Kyiv" } as const;
  const day = date.toLocaleDateString("uk-UA", { ...tz, day: "numeric", month: "long" });
  const time = date.toLocaleTimeString("uk-UA", { ...tz, hour: "2-digit", minute: "2-digit" });
  return `${day}, ${time}`;
}

/**
 * Renders the single Telegram message representing one IncomingEvent,
 * edited in place through its lifecycle (new -> editing -> sent / skipped).
 * Deliberately minimal: who, what, when, the proposed reply, and the status
 * line (`extra`) after an action. No categories / recommendations / flags.
 */
export function buildCardText(
  event: CardEvent,
  _template?: Template | null,
  extra?: string,
): string {
  const header = HEADER[event.source] ?? "💬 Нове повідомлення";
  const who = usernameLabel(event);
  const when = event.createdAt ? ` · ${formatWhen(event.createdAt)}` : "";

  const lines = [
    `<b>${header}</b>`,
    `${who}${when}`,
    escapeHtml(event.text),
    "",
    "<b>Запропонована відповідь</b>",
    event.proposedReply
      ? escapeHtml(event.proposedReply)
      : "— (немає, натисни ✏️ Редагувати)",
  ];

  if (extra) lines.push("", extra);

  return lines.join("\n");
}
