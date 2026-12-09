import { escapeHtml } from "@/lib/escapeHtml";
import { prisma } from "@/lib/prisma";
import type { Template } from "@prisma/client";

const HEADER: Record<string, string> = {
  instagram_dm: "💬 Нове повідомлення в директ від",
  instagram_comment: "💬 Новий коментар від",
};

const TIER_LABEL: Record<string, string> = {
  A: "Tier A — низький ризик",
  B: "Tier B — сенситив",
  C: "Tier C — токсичний / критичний",
  escalate: "повторне звернення / низька впевненість",
};

const RECOMMENDATION_LABEL: Record<string, string> = {
  reply: "відповісти",
  ignore: "ігнорувати",
  delete: "видалити",
  move_to_dm: "перенести в директ",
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
  return event.senderUsername
    ? `@${escapeHtml(event.senderUsername)}`
    : escapeHtml(event.senderId);
}

/** Only when a FAQ category was actually recognised — "не визначено" and
 * the reaction label are noise on the card. */
function categoryLine(event: CardEvent): string | null {
  if (!event.categoryId || event.draftSource === "rule") return null;
  const tier = event.tier ? TIER_LABEL[event.tier] : undefined;
  return `Категорія: ${escapeHtml(event.categoryId)}${tier ? ` (${tier})` : ""}`;
}

/**
 * Renders the single Telegram message representing one IncomingEvent.
 * The same card is edited in place through its whole lifecycle (new ->
 * editing -> sent / skipped) — one message per Instagram interaction.
 *
 * Every event has a proposed reply now (template, AI draft, rule-based
 * reaction or fallback) and the same three buttons; Tier C no longer has a
 * separate "no reply" format.
 */
export function buildCardText(
  event: CardEvent,
  template: Template | null,
  extra?: string,
): string {
  const header = HEADER[event.source] ?? `💬 ${escapeHtml(event.source)} від`;
  const lines = [`${header} ${usernameLabel(event)}`, `"${escapeHtml(event.text)}"`];

  const category = categoryLine(event);
  if (category) lines.push("", category);

  lines.push(
    "",
    "Пропонована відповідь:",
    event.proposedReply
      ? `"${escapeHtml(event.proposedReply)}"`
      : "— (немає, натисни ✏️ Редагувати)",
  );

  // Kept short: "відповісти" is implied by the draft itself, so only the
  // non-default recommendations (ignore / delete / move to DM) are shown.
  const extraLines: string[] = [];
  if (
    event.draftSource !== "template" &&
    event.recommendation &&
    event.recommendation !== "reply"
  ) {
    const label = RECOMMENDATION_LABEL[event.recommendation] ?? event.recommendation;
    extraLines.push(`💡 Рекомендація: ${escapeHtml(label)}`);
  }

  const placeholder = event.draftSource === "template" && template?.hasPlaceholder;
  if (event.needsHumanCheck || placeholder) {
    const note = event.needsHumanCheck && event.aiNote ? ` — ${escapeHtml(event.aiNote)}` : "";
    extraLines.push(`⚠️ Перевір перед відправкою${note}`);
  }
  if (extraLines.length > 0) lines.push("", ...extraLines);

  // Tier C reference answers from the FAQ, kept under the draft as one block.
  if (
    template?.tier === "C" &&
    event.draftSource !== "template" &&
    template.textVariants.length > 0
  ) {
    lines.push("", "Приклади з FAQ (для довідки):");
    template.textVariants.forEach((variant, i) => {
      lines.push(`${i + 1}. "${escapeHtml(variant)}"`);
    });
  }

  if (extra) lines.push("", extra);

  return lines.join("\n");
}
