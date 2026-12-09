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

function categoryLine(event: CardEvent): string {
  if (event.draftSource === "rule") return "Категорія: коротка реакція (без FAQ)";
  if (!event.categoryId) {
    return event.tier === "C"
      ? `Категорія: не визначено (${TIER_LABEL.C})`
      : "Категорія: не визначено";
  }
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
  const lines = [
    `${header} ${usernameLabel(event)}`,
    `"${escapeHtml(event.text)}"`,
    "",
    categoryLine(event),
  ];

  const isAiDraft = event.draftSource === "ai" || event.draftSource === "fallback";
  if (isAiDraft) lines.push("🤖 Чернетка від AI (шаблону в FAQ немає)");
  if (event.draftSource === "human") lines.push("✏️ Відредаговано вручну");

  lines.push(
    "",
    "Пропонована відповідь:",
    event.proposedReply
      ? `"${escapeHtml(event.proposedReply)}"`
      : "— (немає, натисни ✏️ Редагувати)",
  );

  if (event.draftSource !== "template" && event.recommendation) {
    const label = RECOMMENDATION_LABEL[event.recommendation] ?? event.recommendation;
    lines.push(
      "",
      `💡 Рекомендація: ${escapeHtml(label)}${event.aiNote ? ` — ${escapeHtml(event.aiNote)}` : ""}`,
    );
  }

  const placeholder = event.draftSource === "template" && template?.hasPlaceholder;
  if (event.needsHumanCheck || placeholder) {
    lines.push("⚠️ Перевір перед відправкою");
  }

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
