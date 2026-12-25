# smm-social-autoreply

**Production:** https://smm-social-autoreply-production.up.railway.app

**Railway:** https://railway.com/project/e7a237ef-4c5a-4214-8586-260711e966b3/service/57fa1880-d6f7-40e3-914e-4148a2726a1c?environmentId=3fe93c72-876d-4705-9a3a-67ff58fc89f5

**Railway workspace:** khrystynabubniv-ops's Projects

MVP-прототип: приймає вхідні Instagram DM та коментарі через Meta webhook,
надсилає в Telegram-чат картку з пропонованою відповіддю та кнопками
підтвердження (`✅ Надіслати` / `✏️ Редагувати`), і за підтвердженням
відправляє відповідь назад у Meta.

Кожне повідомлення отримує чернетку відповіді (`draftSource`):
- `template` — Tier A/B, впевнено, не повтор, шаблон не `disabled`: текст
  дослівно з `Template`, LLM його не чіпає;
- `ai` — усе інше: `generateDraftReply()` (`src/lib/draftReply.ts`) пише
  коротку загальну чернетку без фактів про компанію + рекомендацію;
- `rule` — коментар лише зі смайликів/цифр/символів: коротка реакція без LLM
  (`src/lib/reaction.ts`);
- `fallback` — LLM упав або повернув невалідний JSON: стандартна чернетка з ⚠️;
- `human` — SMM-ниця переписала текст через ✏️.

Нічого не відправляється без натискання кнопки людиною.

## Стек

- Next.js (App Router) + TypeScript
- PostgreSQL + Prisma
- OpenRouter (`openai` SDK, OpenAI-сумісний API) — лише для класифікації
- Прямі HTTP-виклики до Telegram Bot API (без сторонніх бібліотек)
- Railway (деплой, окремий сервіс)

## Локальний запуск

```bash
npm install
cp .env.example .env
# заповнити .env.local реальними значеннями (див. нижче)
npm run prisma:migrate
npm run dev
```

Health check: `curl http://localhost:3000/api/health`

## Env variables

| Variable                  | Опис                                                                                                                                                                                                                                         |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`            | Postgres connection string                                                                                                                                                                                                                   |
| `META_APP_SECRET`         | **Instagram app secret** з App Dashboard → Products → Instagram → API setup with Instagram login (окремий App ID/secret, не головного застосунку). Перевірка `X-Hub-Signature-256`.                                                          |
| `META_VERIFY_TOKEN`       | Довільний рядок, вписуєш у Instagram → API setup with Instagram login → Configure webhooks → Verify Token.                                                                                                                                   |
| `META_PAGE_ACCESS_TOKEN`  | Instagram User Access Token (`IGAA...`) з кроку "2. Generate access tokens" на тому ж екрані. Дозволи `instagram_business_basic` + `instagram_business_manage_comments`. Виклики йдуть через `graph.instagram.com`, не `graph.facebook.com`. |
| `INSTAGRAM_ACCOUNT_ID`    | ID нашого Instagram Business акаунта (= `entry[].id` у webhook; поки не задано, він логується на кожному webhook). Події, автор яких — наш акаунт, ігноруються до запису в БД. Старе ім'я `META_IG_ACCOUNT_ID` теж приймається. Якщо не задано — попередження на старті. |
| `OWN_USERNAMES`           | Опційно: юзернейми нашого акаунта через кому — запасний фільтр власних подій.                                                                                                                                                                |
| `TELEGRAM_BOT_TOKEN`      | Токен бота від `@BotFather`.                                                                                                                                                                                                                 |
| `TELEGRAM_CHAT_IDS`       | Chat id через кому — усі, кому слати картки й хто може на них тиснути (наприклад, з `@userinfobot`): `545781428,531942630`.                                                                                                                  |
| `TELEGRAM_WEBHOOK_SECRET` | Довільний секрет (`openssl rand -hex 32`), реєструється як `secret_token` у `setWebhook`.                                                                                                                                                    |
| `OPENROUTER_API_KEY`      | Ключ з openrouter.ai/keys. Використовується лише для класифікації.                                                                                                                                                                           |
| `OPENROUTER_MODEL`        | Слаг моделі з openrouter.ai/models, за замовчуванням `anthropic/claude-sonnet-4.6`.                                                                                                                                                          |

## Флоу

Власні події (коментар/DM від нашого акаунта, DM `is_echo`, id відповіді,
яку опублікував бот — `sentReplyExternalId`) відкидаються на самому початку
з логом `ignored own event: <причина>`.

Картка в Telegram — один формат для всіх: категорія, мітка
`🤖 Чернетка від AI`, пропонована відповідь, `💡 Рекомендація`, `⚠️ Перевір`,
для Tier C — блок "Приклади з FAQ". Кнопки завжди `✅ Надіслати` /
`✏️ Редагувати` / `🚫 Не відповідати` (статус `skipped`). Опис нижче — історичний.

1. Meta шле подію (DM або коментар) на `POST /api/webhook/meta`.
2. Підпис перевіряється (`X-Hub-Signature-256` + `META_APP_SECRET`), подія
   парситься, зберігається в `IncomingEvent` (дедуплікація за `externalId`,
   фільтр власних відповідей акаунта через `META_IG_ACCOUNT_ID`).
3. `classifyMessage()` — LLM (OpenRouter) визначає **тільки категорію** з FAQ
   (`categoryId`, `confidence`, чи звинувачення спрямоване на конкретну
   людину). Сам текст відповіді береться дослівно з `Template.textVariants`
   (для 5.x — випадковий з набору взаємозамінних варіантів). Repeat-detection:
   якщо тому самому відправнику вже надсилали Tier B/C відповідь на ту саму
   категорію за 24 год — форсується `tier = "escalate"` (не ведемось на
   повторну провокацію).
4. Картка в Telegram — формат залежить від tier:
   - **Tier A/B**: `✅ Надіслати` / `✏️ Редагувати`, показує категорію і
     пропоновану відповідь (+ `⚠️ Перевір дані`, якщо `hasPlaceholder`).
   - **escalate** (низька впевненість / нема категорії / повтор): без
     готової відповіді, тільки `✏️ Написати відповідь`.
   - **Tier C** (токсичні/критичні): інший формат, приклади відповідей з FAQ
     для довідки, тільки `✅ Позначити як опрацьовано` — жодної автоматичної
     відповіді і жодного "Надіслати".
5. `✅ Надіслати` → відповідь реально йде в Meta (коментарі через
   `instagram_business_manage_comments`, DM через `instagram_business_manage_messages`),
   статус → `sent`.
6. `✏️ Редагувати` / `✏️ Написати відповідь` → наступне повідомлення в чаті
   береться як текст відповіді, картка оновлюється на місці з кнопкою
   `✅ Надіслати цей варіант` (`send_edited`), яка зберігає фінальний текст і
   ставить статус → `edited_sent`.

## Налаштування Meta webhook

1. Публічний URL сервісу: `https://smm-social-autoreply-production.up.railway.app`
2. App Dashboard → Products → Instagram → **API setup with Instagram login** →
   "3. Configure webhooks" → **Callback URL**:
   `https://smm-social-autoreply-production.up.railway.app/api/webhook/meta`
3. **Verify Token**: значення з `META_VERIFY_TOKEN`.
4. Підписатись на поля `messages` (DM) та `comments`.

## Налаштування Telegram webhook

Обов'язково передавай `secret_token` (значення `TELEGRAM_WEBHOOK_SECRET`) — без нього
вебхук приймає запити лише з валідним заголовком і поверне 401 будь-кому іншому:

```bash
curl -F "url=https://smm-social-autoreply-production.up.railway.app/api/webhook/telegram" \
  -F "secret_token=<TELEGRAM_WEBHOOK_SECRET>" \
  "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook"
```

## LinkedIn (коментарі під постами сторінки)

LinkedIn не надсилає вебхуків для коментарів, тому сервіс сам опитує API кожні
`LINKEDIN_POLL_MINUTES` хв (за замовчуванням 10): останні `LINKEDIN_POSTS_TO_WATCH`
постів сторінки (5) → їхні коментарі та відповіді в гілках. Нові коментарі
проходять той самий флоу (чернетка → картка «💼 Новий коментар у LinkedIn» → кнопки).
Відповідь публікується від імені сторінки в ту саму гілку коментаря.

Налаштування:
1. LinkedIn Developer app з продуктом **Community Management API**; у вкладці Auth →
   Authorized redirect URLs: `https://smm-social-autoreply-production.up.railway.app/api/linkedin/callback`.
2. Railway: `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` (опц. `LINKEDIN_ORG_ID`,
   якщо адмін керує кількома сторінками; `LINKEDIN_API_VERSION`, формат `YYYYMM`).
3. Надіслати боту `/linkedin` → адмін сторінки відкриває посилання (діє 30 хв) і
   погоджується. Токен зберігається в таблиці `LinkedInConnection`; оновлюється
   автоматично, якщо LinkedIn видав refresh token, інакше бот нагадає за 7 днів
   до завершення (~60 днів) — тоді знову `/linkedin`.

Обмеження: API не віддає імена авторів коментарів, тому в картці замість @нікнейму —
посилання на пост. Приватні повідомлення сторінці через API недоступні.

## Оновлення бази шаблонів

Тексти живуть у `src/data/templates.ts` (дослівна копія Notion "FAQ SMM") і
заливаються в таблицю `Template` через `prisma/seed.ts` — ідемпотентно,
запускається автоматично на кожному деплої (`preDeployCommand`:
`prisma migrate deploy && prisma db seed`). Щоб оновити тексти — онови
`templates.ts` і задеплой, вручну нічого запускати не треба.

## Що НЕ реалізовано на цьому етапі

- Автоматична відправка без підтвердження людини (навіть для Tier A з
  високим confidence) — Фаза 2, зараз усе йде через Telegram-кнопки
- Адмінка для шаблонів (редагування лише через код + деплой)
- Locking між кількома отримувачами — кожен у `TELEGRAM_CHAT_IDS` бачить і
  може діяти на кожну картку; хто перший натиснув кнопку, той і виконав дію
