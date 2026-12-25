import { NextRequest, NextResponse } from "next/server";
import { getEnv } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import { adminOrganizations, exchangeCode, linkedInConfigured, tokenFields } from "@/lib/linkedin/api";
import { verifyState } from "@/lib/linkedin/state";
import { escapeHtml } from "@/lib/escapeHtml";
import { getChatIds, sendMessageToChats } from "@/lib/telegram";

function page(message: string, status = 200) {
  return new NextResponse(
    `<!DOCTYPE html><html lang="uk"><meta charset="utf-8"><title>UniReplies · LinkedIn</title>` +
      `<body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem">` +
      `<p>${escapeHtml(message)}</p></body></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

/** OAuth redirect target: stores the page connection after the admin consents. */
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  if (!linkedInConfigured()) return page("LinkedIn не налаштовано на сервері.", 503);
  if (!verifyState(params.get("state"))) {
    return page("Посилання недійсне або застаріло. Надішли боту /linkedin і спробуй ще раз.", 400);
  }
  const error = params.get("error");
  if (error) return page(`LinkedIn відхилив підключення: ${params.get("error_description") ?? error}`, 400);
  const code = params.get("code");
  if (!code) return page("Немає коду авторизації від LinkedIn.", 400);

  try {
    const token = await exchangeCode(code);
    const orgs = await adminOrganizations(token.access_token);
    const wanted = getEnv().LINKEDIN_ORG_ID;
    const org = wanted
      ? orgs.find((o) => o.urn === `urn:li:organization:${wanted}`)
      : orgs.length === 1
        ? orgs[0]
        : undefined;
    if (!org) {
      const list = orgs.map((o) => `${o.name ?? "?"} (${o.urn.split(":").pop()})`).join(", ");
      return page(
        orgs.length === 0
          ? "Цей акаунт не є адміном жодної LinkedIn-сторінки."
          : `Акаунт адмінить кілька сторінок: ${list}. Додай у Railway змінну LINKEDIN_ORG_ID з потрібним номером і підключи ще раз.`,
        400,
      );
    }

    const fields = tokenFields(token);
    await prisma.linkedInConnection.upsert({
      where: { id: "default" },
      create: { id: "default", ...fields, organizationUrn: org.urn, organizationName: org.name },
      update: {
        ...fields,
        organizationUrn: org.urn,
        organizationName: org.name,
        connectedAt: new Date(),
        lastPolledAt: null,
        lastExpiryWarningAt: null,
      },
    });

    const days = Math.round((fields.expiresAt.getTime() - Date.now()) / 86_400_000);
    await sendMessageToChats(
      getChatIds(),
      `✅ LinkedIn підключено: ${escapeHtml(org.name ?? org.urn)}. Нові коментарі під постами приходитимуть сюди.` +
        (fields.refreshToken ? "" : `\nДоступ діє ~${days} дн., бот нагадає заздалегідь.`),
    ).catch((err) => console.error("[linkedin] telegram notify failed", err));

    return page(`Готово! LinkedIn-сторінку «${org.name ?? org.urn}» підключено. Можна закрити це вікно.`);
  } catch (err) {
    console.error("[linkedin] callback failed", err);
    return page("Не вдалося підключити LinkedIn — деталі в логах сервера.", 500);
  }
}
