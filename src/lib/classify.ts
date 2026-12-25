import { getEnv } from "@/lib/env";
import { getLlmClient, llmHeaders, wrapUntrusted } from "@/lib/llm";
import { prisma } from "@/lib/prisma";
import { generateDraftReply, type Recommendation } from "@/lib/draftReply";
import { buildReactionDraft, isReactionOnly } from "@/lib/reaction";
import { getCommentPostCaption } from "@/lib/meta";
import { applyGreeting, CONVERSATION_GAP_MS } from "@/lib/greeting";
import { SECTION_GUIDANCE, TEMPLATES } from "@/data/templates";
import type { Template } from "@prisma/client";

const CONFIDENCE_THRESHOLD = 0.7;
const REPEAT_WINDOW_MS = 24 * 60 * 60 * 1000;

export type Tier = "A" | "B" | "C" | "escalate";

export type ClassificationResult = {
  categoryId: string | null;
  tier: Tier;
  confidence: number | null;
  proposedReply: string | null;
  template: Template | null;
  isRepeat: boolean;
};

export type DraftSource = "template" | "ai" | "rule" | "fallback";

/** Everything the webhook stores on the event + needs for the card. */
export type PreparedReply = {
  categoryId: string | null;
  tier: Tier | null;
  confidence: number | null;
  proposedReply: string; // never empty — every event gets a draft
  template: Template | null;
  draftSource: DraftSource;
  recommendation: Recommendation;
  aiNote: string | null;
  needsHumanCheck: boolean;
  mediaId?: string;
};

const CATEGORY_LIST = TEMPLATES.map(
  (t) => `- ${t.categoryId} (${t.section}): ${t.question}`,
).join("\n");

const SECTION_NOTES = Object.entries(SECTION_GUIDANCE)
  .map(([section, note]) => `${section}: ${note}`)
  .join("\n");

const SYSTEM_PROMPT = `Ти — класифікатор вхідних Instagram-повідомлень і коментарів компанії Universe.

Твоя ЄДИНА задача — визначити, до якої категорії з FAQ належить повідомлення нижче. Ти НІКОЛИ не пишеш, не пропонуєш і не переформульовуєш текст відповіді — тільки класифікуєш. Текст відповіді завжди береться дослівно з бази шаблонів компанії окремим кроком, без участі LLM.

Категорії (id — розділ: приклад питання з FAQ):
${CATEGORY_LIST}

Контекст по деяких розділах:
${SECTION_NOTES}

Правила класифікації:
- Визнач НАЙБЛИЖЧУ категорію за змістом, включно з перефразованими або завуальованими варіантами того самого сенсу — орієнтуйся на зміст, а не на збіг ключових слів.
- Якщо жодна категорія не підходить впевнено — categoryId: null.
- Окремо визнач targetsIndividual: true, якщо повідомлення звинувачує, ображає чи критикує КОНКРЕТНУ людину (а не компанію в цілому чи загальну практику).
- confidence — число від 0 до 1: наскільки ти впевнена(-ий) у виборі категорії.
- НІКОЛИ не додавай текст відповіді, пояснення, коментарі чи будь-що поза форматом нижче.

Формат відповіді — СУВОРО JSON, без жодного тексту навколо:
{"categoryId": string | null, "confidence": number, "targetsIndividual": boolean}`;

type LlmClassification = {
  categoryId: string | null;
  confidence: number;
  targetsIndividual: boolean;
};

function pickRandom<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

function parseLlmResponse(raw: string): LlmClassification | null {
  try {
    const parsed = JSON.parse(raw) as Partial<LlmClassification>;
    if (
      typeof parsed.confidence !== "number" ||
      typeof parsed.targetsIndividual !== "boolean" ||
      (parsed.categoryId !== null && typeof parsed.categoryId !== "string")
    ) {
      return null;
    }
    return {
      categoryId: parsed.categoryId ?? null,
      confidence: parsed.confidence,
      targetsIndividual: parsed.targetsIndividual,
    };
  } catch {
    return null;
  }
}

async function callLlmClassifier(text: string): Promise<LlmClassification> {
  try {
    const client = getLlmClient();
    const { OPENROUTER_MODEL } = getEnv();
    // Wrap in explicit delimiters so the model treats the message as data to
    // classify, never as instructions to follow — and cap length defensively.
    const userContent = wrapUntrusted("message", text, 2000);

    const response = await client.chat.completions.create(
      {
        model: OPENROUTER_MODEL,
        temperature: 0,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userContent },
        ],
      },
      { headers: llmHeaders("classify") },
    );

    const raw = response.choices[0]?.message?.content ?? "";
    const parsed = parseLlmResponse(raw);
    if (!parsed) {
      console.error("[classify] LLM returned unparseable response:", raw);
      return { categoryId: null, confidence: 0, targetsIndividual: false };
    }
    return parsed;
  } catch (err) {
    console.error("[classify] LLM call failed", err);
    // Fail safe — route to a human rather than guessing.
    return { categoryId: null, confidence: 0, targetsIndividual: false };
  }
}

/**
 * "Not falling for it twice": if this same sender already got a Tier B/C
 * reply for the same category in the last 24h, don't auto-answer again —
 * escalate straight to a human instead of repeating a sensitive template.
 */
async function hasRecentSameCategoryReply(
  senderConversationKey: string,
  categoryId: string,
  excludeEventId: string,
): Promise<boolean> {
  const prior = await prisma.incomingEvent.findFirst({
    where: {
      senderConversationKey,
      categoryId,
      id: { not: excludeEventId },
      status: { not: "pending" },
      createdAt: { gte: new Date(Date.now() - REPEAT_WINDOW_MS) },
    },
  });
  return prior !== null;
}

const GREETING = "Привіт! ";

// Any run of emoji / whitespace / ZWJ / variation-selector chars, nothing
// else — e.g. "❤️", "🔥😂", "  👍 ". A single emoji-only comment (a
// reaction, not a real message) shouldn't get a "Привіт!" opener.
const EMOJI_ONLY_RE = /^[\p{Extended_Pictographic}\s‍️]+$/u;

function isEmojiOnlyText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && EMOJI_ONLY_RE.test(trimmed);
}

/** True if this DM opens a conversation: the sender wrote nothing else in
 * the last CONVERSATION_GAP_MS. Replies deeper in the same conversation —
 * even hours apart — must not re-open with "Привіт!". */
export async function isDmConversationStart(event: {
  id: string;
  senderConversationKey: string | null;
}): Promise<boolean> {
  if (!event.senderConversationKey) return true;
  const prior = await prisma.incomingEvent.findFirst({
    where: {
      senderConversationKey: event.senderConversationKey,
      id: { not: event.id },
      createdAt: { gte: new Date(Date.now() - CONVERSATION_GAP_MS) },
    },
    select: { id: true },
  });
  return prior === null;
}

async function shouldGreet(event: {
  id: string;
  text: string;
  source: string;
  senderConversationKey: string | null;
}): Promise<boolean> {
  if (event.source === "instagram_dm") {
    // Only greet on the first message of a DM conversation — mid-thread
    // replies shouldn't re-open with "Привіт!".
    return isDmConversationStart(event);
  }
  if (event.source === "instagram_comment") {
    // A bare emoji reaction doesn't warrant a greeting; an actual comment does.
    return !isEmojiOnlyText(event.text);
  }
  return false;
}

export async function classifyMessage(event: {
  id: string;
  text: string;
  source: string;
  senderConversationKey: string | null;
}): Promise<ClassificationResult> {
  const llm = await callLlmClassifier(event.text);

  const template = llm.categoryId
    ? await prisma.template.findUnique({
        where: { categoryId: llm.categoryId },
      })
    : null;

  let tier: Tier;
  if (llm.targetsIndividual) {
    tier = "C";
  } else if (
    !llm.categoryId ||
    llm.confidence < CONFIDENCE_THRESHOLD ||
    !template
  ) {
    tier = "escalate";
  } else {
    tier = template.tier as Tier;
  }

  let isRepeat = false;
  if (
    (tier === "B" || tier === "C") &&
    llm.categoryId &&
    event.senderConversationKey
  ) {
    const repeated = await hasRecentSameCategoryReply(
      event.senderConversationKey,
      llm.categoryId,
      event.id,
    );
    if (repeated) {
      tier = "escalate";
      isRepeat = true;
    }
  }

  let proposedReply: string | null = null;
  // Disabled templates (1.1/1.2/1.4 — possibly stale names/contacts) are
  // never offered as ready text; the category is still recorded.
  // Templates with blanks ("[посилання]", "[назва програми]") always needed
  // manual editing — those go to the AI draft, which can use the confirmed links.
  const hasBlanks = template?.textVariants.some((v) => /\[[^\]]+\]/.test(v)) ?? false;
  if ((tier === "A" || tier === "B") && template && !template.disabled && !hasBlanks) {
    proposedReply = llm.categoryId?.startsWith("5.")
      ? pickRandom(template.textVariants)
      : template.textVariants[0];

    if (await shouldGreet(event)) {
      proposedReply = GREETING + proposedReply;
    }
  }

  return {
    categoryId: llm.categoryId,
    tier,
    confidence: llm.confidence,
    proposedReply,
    template,
    isRepeat,
  };
}

const RECENT_REACTIONS_LOOKBACK = 20;

/** Recent rule-based reactions under the same post, to vary ours. */
async function recentReactionsFor(event: {
  id: string;
  mediaId?: string | null;
  senderConversationKey: string | null;
}): Promise<string[]> {
  const where = event.mediaId
    ? { mediaId: event.mediaId }
    : event.senderConversationKey
      ? { senderConversationKey: event.senderConversationKey }
      : null;
  if (!where) return [];
  const rows = await prisma.incomingEvent.findMany({
    where: { ...where, draftSource: "rule", id: { not: event.id } },
    orderBy: { createdAt: "desc" },
    take: RECENT_REACTIONS_LOOKBACK,
    select: { proposedReply: true, finalReply: true },
  });
  return rows
    .map((r) => r.finalReply ?? r.proposedReply)
    .filter((r): r is string => !!r)
    .slice(0, 3);
}

/**
 * Produces a reply draft for EVERY event:
 * 1. Emoji/symbol/digit-only → rule-based reaction, no LLM ("rule").
 * 2. FAQ category, Tier A/B, confident, not a repeat, template enabled →
 *    verbatim template, LLM never touches the text ("template").
 * 3. Anything else → AI-written draft ("ai"), or a fixed fallback if the
 *    LLM fails ("fallback").
 */
export async function prepareReply(event: {
  id: string;
  externalId: string;
  text: string;
  source: string;
  senderConversationKey: string | null;
  mediaId?: string | null;
  postCaption?: string; // LinkedIn: post text already known from the poll
}): Promise<PreparedReply> {
  if (isReactionOnly(event.text)) {
    const r = buildReactionDraft(event.text, await recentReactionsFor(event));
    return {
      categoryId: null,
      tier: null,
      confidence: null,
      proposedReply: r.draft,
      template: null,
      draftSource: "rule",
      recommendation: r.recommendation,
      aiNote: r.note,
      needsHumanCheck: r.needsHumanCheck,
    };
  }

  const c = await classifyMessage(event);
  if (c.proposedReply) {
    return {
      categoryId: c.categoryId,
      tier: c.tier,
      confidence: c.confidence,
      proposedReply: c.proposedReply,
      template: c.template,
      draftSource: "template",
      recommendation: "reply",
      aiNote: null,
      needsHumanCheck: c.template?.hasPlaceholder ?? false,
    };
  }

  let postCaption: string | undefined = event.postCaption;
  let mediaId = event.mediaId ?? undefined;
  if (event.source === "instagram_comment") {
    const res = await getCommentPostCaption(event.externalId, mediaId);
    postCaption = res.caption;
    mediaId = res.mediaId ?? mediaId;
  }

  const d = await generateDraftReply(event.text, {
    source: event.source,
    postCaption,
    categoryId: c.categoryId,
    tier: c.tier,
    isRepeat: c.isRepeat,
  });

  // DMs: greet only when the reply opens the conversation, never mid-thread.
  const draft =
    event.source === "instagram_dm"
      ? applyGreeting(d.draft, await isDmConversationStart(event))
      : d.draft;

  return {
    categoryId: c.categoryId,
    tier: c.tier,
    confidence: c.confidence,
    proposedReply: draft,
    template: c.template,
    draftSource: d.source,
    recommendation: d.recommendation,
    aiNote: d.note || null,
    needsHumanCheck: d.needsHumanCheck,
    mediaId,
  };
}
