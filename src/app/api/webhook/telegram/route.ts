import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { sendReply } from "@/lib/sendReply";
import { authorizeUrl, linkedInConfigured } from "@/lib/linkedin/api";
import { createState } from "@/lib/linkedin/state";
import { escapeHtml } from "@/lib/escapeHtml";
import {
  answerCallbackQuery,
  buildSendEditedKeyboard,
  editMessageInChats,
  getChatIds,
  sendMessage,
  type ChatMessageMap,
} from "@/lib/telegram";
import { buildCardText, getEventTemplate } from "@/lib/eventCard";
import { isValidTelegramSecret } from "@/lib/telegramSecret";
import type { IncomingEvent } from "@prisma/client";

type TelegramUpdate = {
  message?: {
    message_id: number;
    chat: { id: number };
    text?: string;
  };
  callback_query?: {
    id: string;
    data?: string;
    message?: { message_id: number; chat: { id: number } };
  };
};

export async function POST(request: NextRequest) {
  // Telegram has no HMAC-over-body mechanism; the secret_token header (set via
  // setWebhook) is the only proof a request actually came from Telegram.
  if (
    !isValidTelegramSecret(
      request.headers.get("x-telegram-bot-api-secret-token"),
    )
  ) {
    return new NextResponse("Unauthorized", { status: 401 });
  }

  const update = (await request.json()) as TelegramUpdate;

  // Defense in depth: only ever act on updates from a configured chat.
  const chatId =
    update.callback_query?.message?.chat.id ?? update.message?.chat.id;
  if (!chatId || !getChatIds().includes(String(chatId))) {
    return new NextResponse("OK", { status: 200 });
  }

  try {
    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query);
    } else if (update.message?.text) {
      await handleTextMessage(update.message);
    }
  } catch (err) {
    console.error("[webhook:telegram] failed to handle update", err);
  }

  // Telegram only cares that we respond 200; body content is ignored.
  return new NextResponse("OK", { status: 200 });
}

async function handleCallbackQuery(
  callbackQuery: NonNullable<TelegramUpdate["callback_query"]>,
) {
  const data = callbackQuery.data ?? "";
  const [action, eventId] = data.split(":");

  if (!eventId) {
    await answerCallbackQuery(callbackQuery.id);
    return;
  }

  switch (action) {
    case "send":
      await handleSend(callbackQuery, eventId, { edited: false });
      break;
    case "edit":
      await handleEditRequest(callbackQuery, eventId);
      break;
    case "send_edited":
      await handleSend(callbackQuery, eventId, { edited: true });
      break;
    case "skip":
      await handleSkip(callbackQuery, eventId);
      break;
    // Legacy Tier C cards sent before the 3-button format still carry this.
    case "mark_processed":
      await handleMarkProcessed(callbackQuery, eventId);
      break;
    default:
      await answerCallbackQuery(callbackQuery.id);
  }
}

const DONE_STATUSES = ["sent", "edited_sent", "skipped", "processed"];

function kyivTime(): string {
  return new Date().toLocaleTimeString("uk-UA", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Kyiv",
  });
}

function messageIdsOf(event: IncomingEvent): ChatMessageMap {
  const raw = event.telegramMessageIds;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return raw as ChatMessageMap;
}

/**
 * Edits every recipient's copy of the one Telegram message that represents
 * this event, in place — whichever chat an action was triggered from, every
 * other configured chat sees the same updated state.
 */
async function updateCard(
  event: IncomingEvent,
  extra?: string,
  options?: Parameters<typeof editMessageInChats>[2],
) {
  const messageIds = messageIdsOf(event);
  if (Object.keys(messageIds).length === 0) return;
  const template = await getEventTemplate(event);
  await editMessageInChats(
    messageIds,
    buildCardText(event, template, extra),
    options,
  );
}

async function handleSend(
  callbackQuery: NonNullable<TelegramUpdate["callback_query"]>,
  eventId: string,
  { edited }: { edited: boolean },
) {
  const event = await prisma.incomingEvent.findUnique({
    where: { id: eventId },
  });
  if (!event) {
    await answerCallbackQuery(callbackQuery.id, "Подію не знайдено");
    return;
  }

  if (DONE_STATUSES.includes(event.status)) {
    await answerCallbackQuery(callbackQuery.id, "Вже опрацьовано");
    return;
  }

  const replyText = (event.proposedReply ?? "").trim();
  if (!replyText) {
    await answerCallbackQuery(
      callbackQuery.id,
      "Немає тексту відповіді — натисни ✏️ Редагувати",
    );
    return;
  }

  let sentReplyExternalId: string | undefined;
  try {
    sentReplyExternalId = await sendReply(event, replyText);
  } catch (err) {
    console.error(
      `[webhook:telegram] failed to send reply for event ${eventId}`,
      err,
    );
    await answerCallbackQuery(
      callbackQuery.id,
      "❌ Помилка надсилання — див. логи",
    );
    return;
  }

  const updated = await prisma.incomingEvent.update({
    where: { id: eventId },
    data: {
      status: edited ? "edited_sent" : "sent",
      finalReply: replyText,
      awaitingEditReply: false,
      sentReplyExternalId: sentReplyExternalId ?? null,
    },
  });

  await answerCallbackQuery(callbackQuery.id, "Надіслано ✅");

  await updateCard(updated, `✅ Надіслано о ${kyivTime()}`, {
    inlineKeyboard: [],
  });
}

/** "🚫 Не відповідати" — nothing is sent to Meta. */
async function handleSkip(
  callbackQuery: NonNullable<TelegramUpdate["callback_query"]>,
  eventId: string,
) {
  const event = await prisma.incomingEvent.findUnique({
    where: { id: eventId },
  });
  if (!event) {
    await answerCallbackQuery(callbackQuery.id, "Подію не знайдено");
    return;
  }
  if (DONE_STATUSES.includes(event.status)) {
    await answerCallbackQuery(callbackQuery.id, "Вже опрацьовано");
    return;
  }

  const updated = await prisma.incomingEvent.update({
    where: { id: eventId },
    data: { status: "skipped", awaitingEditReply: false },
  });

  await answerCallbackQuery(callbackQuery.id, "Пропущено 🚫");

  await updateCard(updated, `🚫 Пропущено о ${kyivTime()}`, {
    inlineKeyboard: [],
  });
}

async function handleEditRequest(
  callbackQuery: NonNullable<TelegramUpdate["callback_query"]>,
  eventId: string,
) {
  const event = await prisma.incomingEvent.findUnique({
    where: { id: eventId },
  });
  if (!event) {
    await answerCallbackQuery(callbackQuery.id, "Подію не знайдено");
    return;
  }
  if (DONE_STATUSES.includes(event.status)) {
    await answerCallbackQuery(callbackQuery.id, "Вже опрацьовано");
    return;
  }

  const updated = await prisma.incomingEvent.update({
    where: { id: eventId },
    data: { awaitingEditReply: true },
  });

  await answerCallbackQuery(callbackQuery.id);

  // Edit every copy in place — buttons removed while we wait for the next
  // plain text message (from any configured chat) to be the correction.
  await updateCard(
    updated,
    "✏️ Напишіть новий варіант відповіді наступним повідомленням у цей чат.",
    { inlineKeyboard: [] },
  );
}

/** Legacy Tier C button — dismiss without sending anything to Meta. */
async function handleMarkProcessed(
  callbackQuery: NonNullable<TelegramUpdate["callback_query"]>,
  eventId: string,
) {
  const event = await prisma.incomingEvent.findUnique({
    where: { id: eventId },
  });
  if (!event) {
    await answerCallbackQuery(callbackQuery.id, "Подію не знайдено");
    return;
  }

  const updated = await prisma.incomingEvent.update({
    where: { id: eventId },
    data: { status: "processed" },
  });

  await answerCallbackQuery(callbackQuery.id, "Опрацьовано ✅");

  await updateCard(updated, "✅ Позначено як опрацьоване", {
    inlineKeyboard: [],
  });
}

async function handleTextMessage(
  message: NonNullable<TelegramUpdate["message"]>,
) {
  if (message.text?.trim().split("@")[0] === "/linkedin") {
    await handleLinkedInCommand(message.chat.id);
    return;
  }

  // Find the (single, by design) event currently waiting on an edit reply.
  const event = await prisma.incomingEvent.findFirst({
    where: { awaitingEditReply: true },
    orderBy: { updatedAt: "desc" },
  });

  if (!event) return; // not a reply we care about

  const draft = message.text ?? "";

  const updated = await prisma.incomingEvent.update({
    where: { id: event.id },
    data: {
      proposedReply: draft,
      awaitingEditReply: false,
      // The operator wrote this text — no longer an AI/template draft.
      draftSource: "human",
      needsHumanCheck: false,
    },
  });

  // Fold the correction back into every copy instead of sending a new
  // message — one Telegram message per Instagram interaction, always.
  await updateCard(updated, undefined, {
    inlineKeyboard: buildSendEditedKeyboard(updated.id),
  });
}

/** /linkedin — status + a one-time link for a page admin to (re)connect. */
async function handleLinkedInCommand(chatId: number) {
  if (!linkedInConfigured()) {
    await sendMessage(
      String(chatId),
      "LinkedIn ще не налаштовано: додай у Railway LINKEDIN_CLIENT_ID і LINKEDIN_CLIENT_SECRET.",
    );
    return;
  }
  const conn = await prisma.linkedInConnection.findUnique({ where: { id: "default" } });
  const status = conn
    ? `Зараз підключено: ${escapeHtml(conn.organizationName ?? conn.organizationUrn)}, доступ до ${conn.expiresAt.toLocaleDateString("uk-UA", { timeZone: "Europe/Kyiv" })}.`
    : "LinkedIn ще не підключено.";
  const url = authorizeUrl(createState());
  await sendMessage(
    String(chatId),
    `${status}\n\nЩоб підключити (або перепідключити) сторінку, адмін LinkedIn-сторінки відкриває це посилання протягом 30 хв:\n<a href="${escapeHtml(url).replace(/"/g, "&quot;")}">Підключити LinkedIn</a>`,
  );
}
