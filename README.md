# Голос → главное: бот, сайт и админка

Голосовое сообщение или аудиофайл превращается в **главное из сказанного** — короткий список ключевых мыслей. Есть три входа: **Telegram-бот**, **сайт** с загрузкой и записью с микрофона, и **админ-панель** с расходом лимитов и метриками Cloudflare. Работает на **Cloudflare Workers** и **Workers AI** (Whisper large-v3-turbo + Llama 3.1 8B). Без зависимостей, на чистом ESM.

```
Telegram / сайт
   │  voice / audio
   ▼
POST /webhook  или  POST /api/transcribe
   │
   ├─ Whisper: @cf/openai/whisper-large-v3-turbo  → расшифровка
   ├─ Llama 3.1 8B: выделение главного из текста
   └─ ответ в чат / JSON на сайт
```

Ответ Telegram отдаётся сразу, расшифровка и выделение главного выполняются в `ctx.waitUntil()`.

```
tg-voice-digest/
├─ worker/
│  ├─ src/index.js                    # вебхук, Telegram API, API сайта, роутинг
│  ├─ src/site.js                     # публичный сайт (HTML + JS)
│  ├─ src/admin.js                    # админка и GraphQL-аналитика Cloudflare
│  ├─ src/bot-code.generated.js       # исходник для страницы /code (генерируется)
│  ├─ scripts/sync-code.mjs           # пересборка исходника перед деплоем
│  ├─ test/smoke.mjs                  # тесты без сети (подмена fetch и AI)
│  ├─ wrangler.toml                   # binding AI, KV, переменные
│  ├─ setup-cf-analytics.ps1/.cmd     # подключение токена аналитики
│  ├─ package.json
│  └─ .dev.vars.example               # секреты для локальной разработки
├─ bot-code.js                        # код воркера одним файлом (для презентации)
├─ qr-code.png, qr-poster.png         # QR на страницу с кодом
├─ .gitignore
└─ README.md
```

---

## 1. Создать бота в BotFather

1. Откройте [@BotFather](https://t.me/BotFather) в Telegram.
2. Отправьте `/newbot`.
3. Придумайте **имя** (например, `Voice to Text`) и **username**, который заканчивается на `bot` (например, `my_voice_to_text_bot`).
4. BotFather пришлёт **токен** вида:

```
123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw
```

Токен — это полный доступ к боту. Не публикуйте его и не коммитьте в Git.

### Команды в меню бота

Меню регистрируется автоматически: при первом сообщении бот вызывает `setMyCommands`,
и у поля ввода появляется кнопка **Menu** (или «/») со списком всех команд.

Вручную обновить меню (например, после изменения списка команд):

```powershell
$secret = Get-Content .webhook-secret -Raw
Invoke-RestMethod -Method Post -Uri "https://tg-voice-digest.darkgold200.workers.dev/admin/menu" `
  -Headers @{ "X-Admin-Secret" = $secret.Trim() }
```

Через BotFather (`/setcommands`) это делать не нужно — бот перезапишет список своим.

### Группы (необязательно)

По умолчанию бот видит в группах только команды. Чтобы он получал все голосовые:

1. BotFather → `/setprivacy` → выберите бота → **Disable**.
2. Добавьте бота в группу (лучше администратором).

---

## 2. Подготовить проект

Нужен **Node.js 20+** ([nodejs.org](https://nodejs.org/)). Проверка:

```powershell
node -v
```

Установка зависимостей и тесты:

```powershell
cd C:\Projects\tg-voice-digest\worker
npm install
npm test
```

`npm test` не ходит в сеть: подменяет Telegram API и Workers AI.

---

## 3. Войти в Cloudflare

```powershell
npx wrangler login
```

Откроется браузер — подтвердите доступ.

---

## 4. Создать KV (рекомендуется)

KV хранит дедупликацию, кэш расшифровок, счётчики минут и выбранный язык.

```powershell
npx wrangler kv namespace create VOICE_KV
```

Wrangler выведет примерно:

```
[[kv_namespaces]]
binding = "VOICE_KV"
id = "a1b2c3d4e5f6..."
```

Откройте `worker/wrangler.toml`, раскомментируйте блок и вставьте `id`:

```toml
[[kv_namespaces]]
binding = "VOICE_KV"
id = "a1b2c3d4e5f6..."
```

> Без KV бот тоже работает, но не будет кэша, дедупликации, счётчиков и сохранения языка. `/stats` честно предупредит об этом.

---

## 5. Задать секреты

```powershell
cd C:\Projects\tg-voice-digest\worker

npx wrangler secret put TELEGRAM_BOT_TOKEN
# вставьте токен из BotFather

npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
# придумайте строку: A-Z a-z 0-9 _ - (1–256 символов)
```

> Если Wrangler пишет, что Worker не найден, сначала выполните `npm run deploy` (это создаст воркер), а затем повторите команды секретов. `wrangler secret put` сразу создаёт новую версию и деплоит её.

Секрет вебхука можно сгенерировать так:

```powershell
[guid]::NewGuid().ToString("N")
```

---

## 6. Задеплоить

```powershell
npm run deploy
```

Wrangler выведет адрес:

```
https://tg-voice-digest.<ваш-поддомен>.workers.dev
```

Проверка:

```powershell
Invoke-RestMethod "https://tg-voice-digest.<ваш-поддомен>.workers.dev/health"
```

Ожидаемый ответ:

```json
{ "ok": true, "bot": "tg-voice-digest", "ai": true, "kv": true }
```

---

## 7. Подключить вебхук

```powershell
$env:TELEGRAM_BOT_TOKEN = "токен из BotFather"
$env:WEBHOOK_SECRET     = "тот же секрет, что в TELEGRAM_WEBHOOK_SECRET"
$worker = "https://tg-voice-digest.<ваш-поддомен>.workers.dev"

$body = @{
  url                  = "$worker/webhook"
  secret_token         = $env:WEBHOOK_SECRET
  allowed_updates      = @("message")
  drop_pending_updates = $true
} | ConvertTo-Json

Invoke-RestMethod -Method Post `
  -Uri "https://api.telegram.org/bot$env:TELEGRAM_BOT_TOKEN/setWebhook" `
  -ContentType "application/json" `
  -Body $body
```

Проверить, что Telegram видит вебхук:

```powershell
Invoke-RestMethod "https://api.telegram.org/bot$env:TELEGRAM_BOT_TOKEN/getWebhookInfo"
```

В ответе должно быть `url` вашего воркера, `pending_update_count: 0` и пустой `last_error_message`.

Теперь отправьте боту голосовое сообщение.

### Быстрая настройка токена и вебхука (Windows)

Если воркер уже задеплоен, KV создан и `TELEGRAM_WEBHOOK_SECRET` задан, токен бота и вебхук можно настроить одним скриптом:

```powershell
cd C:\Projects\tg-voice-digest\worker
.\setup-telegram.cmd
```

Или просто дважды кликните `worker\setup-telegram.cmd` в Проводнике.

Скрипт:

- скрыто запрашивает токен из BotFather (ввод не отображается);
- проверяет токен через `getMe`;
- загружает `TELEGRAM_BOT_TOKEN` в Cloudflare;
- ставит вебхук с секретом из `worker\.webhook-secret`;
- показывает `getWebhookInfo` и ссылку на бота.

Токен не сохраняется на диск. Файл `.webhook-secret` уже добавлен в `.gitignore`.

---

## Страница с исходным кодом и QR

Worker отдаёт собственный исходник:

- `GET /code` — страница с подсветкой, кнопками «Скачать .js» и «Скопировать»;
- `GET /code.js` — сам файл как `text/plain`.

Страница обновляется автоматически перед деплоем: `npm run deploy` запускает `scripts/sync-code.mjs`, который пересобирает `src/bot-code.generated.js`.

QR-коды для презентации лежат в корне проекта:

| Файл | Что это |
| --- | --- |
| `qr-code.png` | квадратный QR для вставки на слайд |
| `qr-poster.png` | готовый слайд 1200×1500 с QR и подписью |
| `qr-code.svg` | векторный QR |
| `qr-poster.svg` | векторный слайд |

QR ведёт на `https://tg-voice-digest.darkgold200.workers.dev/code`.

---

## Сайт

Открыт всем: `https://tg-voice-digest.darkgold200.workers.dev`

- загрузка файла или запись с микрофона прямо в браузере;
- три формата ответа: главное, главное + текст, только текст;
- копирование и скачивание результата, счётчик оставшихся минут;
- аудио не сохраняется: обработали и забыли.

Лимит — `WEB_DAILY_MINUTES` минут в сутки на посетителя (cookie). Дополнительно действует общий лимит `GLOBAL_DAILY_MINUTES` — он общий для бота и сайта.

API сайта:

```http
POST /api/transcribe        multipart/form-data
  file      — аудио (до 20 МБ)
  mode      — summary | both | full
  duration  — длительность в секундах (необязательно)
  language  — ru | en | uk | auto (необязательно)

GET /api/me                 остаток лимита для текущего браузера
```

Ответ: `{ ok, text, summary, language, duration, remainingSec, cached }`.

---

## Админ-панель

`https://tg-voice-digest.darkgold200.workers.dev/admin`

Вход по паролю `ADMIN_PASSWORD` (секрет Cloudflare, хранится также в `worker/.admin-password`). Пароль сгенерирован случайно; сменить:

```powershell
cd worker
node node_modules\wrangler\bin\wrangler.js secret put ADMIN_PASSWORD
```

Что показывает:

| Блок | Данные |
| --- | --- |
| Общий лимит | сколько минут осталось на сегодня, сколько израсходовано |
| Worker 24 ч | запросы, ошибки, subrequests, CPU p50/p99 |
| Workers AI | нейроны за сегодня и за 7 дней, аудио-секунды, токены LLM |
| KV | чтения, записи, list |
| Пользователи | Telegram и посетители сайта: расход сегодня, остаток, всего, режим, язык, словарь |

### Подключить аналитику Cloudflare

Нужен токен только на чтение: **My Profile → API Tokens → Create Token → Custom token**, право `Account · Account Analytics · Read` (Account Resources — ваш аккаунт). Затем:

```powershell
worker\setup-cf-analytics.cmd
```

Скрипт проверит токен и сохранит его как секрет `CLOUDFLARE_API_TOKEN`. Без токена админка работает, но показывает только данные из KV.

Данные Cloudflare агрегируются с задержкой в несколько минут. Бесплатный тариф Workers AI — 10 000 нейронов в сутки; прогресс-бар в админке считается от этой цифры.

---

## Бот в MAX (план)

MAX ([max.ru](https://max.ru)) — российский мессенджер с собственным Bot API. Логика та же, что у Telegram, поэтому бот делается адаптером к существующему коду.

**Что понадобится**

1. Создать бота: [business.max.ru/self](https://business.max.ru/self) → **Чат-боты** → создать → **⋮ → Настройки** → скопировать токен. Либо мини-приложение «MAX для бизнеса» и команда **Получить токен**.
2. Сохранить токен как секрет воркера: `MAX_BOT_TOKEN`.
3. Подписаться на события (из сети Cloudflare, как `/admin/setup` для Telegram):

```http
POST https://platform-api2.max.ru/subscriptions
Authorization: <MAX_BOT_TOKEN>
Content-Type: application/json

{
  "url": "https://tg-voice-digest.darkgold200.workers.dev/max/webhook",
  "update_types": ["message_created", "message_callback", "bot_started"],
  "secret": "<MAX_WEBHOOK_SECRET>"
}
```

MAX присылает `POST` на `/max/webhook` с заголовком `X-Max-Bot-Api-Secret`. Отвечать нужно `200 OK` за 30 секунд, поэтому расшифровка тоже уходит в `waitUntil`.

**Что добавить в воркер**

| Часть | Детали |
| --- | --- |
| `POST /max/webhook` | проверка `X-Max-Bot-Api-Secret`, разбор `Update` (`update_type`, `message`) |
| Скачивание аудио | вложения сообщения типа `audio` содержат URL — скачать и передать в `transcribe()` |
| Ответ | `POST https://platform-api2.max.ru/messages?chat_id=…` с заголовком `Authorization` |
| Команды | `PATCH /me/commands` — та же логика, что `setMyCommands` в Telegram |
| Лимиты | переиспользовать `quota:<user_id>:<date>` и `budget:<date>` |
| Кнопки | `message_callback` + `POST /answers` вместо `answerCallbackQuery` |

**Подводные камни**

- MAX требует HTTPS на порту 443 и доверенный сертификат; самоподписанные не принимаются.
- В документации просят добавить сертификат Минцифры в доверенные — для Cloudflare это может стать проблемой: исходящий `fetch` к `platform-api2.max.ru` должен проходить TLS-проверку. Проверить это можно только после получения токена.
- Передача токена через query-параметры больше не поддерживается — только заголовок `Authorization`.
- Один webhook нельзя подключить к нескольким ботам.

Реализация начинается после того, как появится токен: структура кода уже готова — `transcribe()`, `summarizeText()`, квоты и KV не зависят от мессенджера.

---

## Команды бота

Все команды видны в меню: кнопка **Menu** или **«/»** слева от поля ввода.
Под справкой `/start` и `/help` есть кнопки с теми же командами.

| Команда | Что делает |
| --- | --- |
| `/start`, `/help` | справка |
| `/mode` | показать текущий формат ответа |
| `/mode summary` | только главное (по умолчанию) |
| `/mode both` | главное + полный текст |
| `/mode full` | только полный текст |
| `/lang` | показать язык распознавания |
| `/lang ru` | русский |
| `/lang en` | английский |
| `/lang uk` | украинский |
| `/lang auto` | автоопределение |
| `/terms` | показать словарь имён и терминов |
| `/terms Анна, CRM` | сохранить словарь (имена, названия, аббревиатуры) |
| `/terms clear` | очистить словарь |
| `/stats` | расход за сегодня и всего |
| `/id` | ваш `user_id` и `chat_id` |

Язык по умолчанию — русский (`DEFAULT_LANGUAGE`), формат ответа — только главное (`SUMMARY_MODE`).

---

## Настройки

### Переменные в `wrangler.toml`

| Переменная | По умолчанию | Значение |
| --- | --- | --- |
| `WHISPER_MODEL` | `@cf/openai/whisper-large-v3-turbo` | модель распознавания речи |
| `ASR_INITIAL_PROMPT` | русская подсказка | контекст для Whisper: пунктуация, имена, термины (только для `ru`) |
| `ASR_BEAM_SIZE` | `5` | beam search, 1–10: больше — точнее, но медленнее |
| `ASR_VAD_FILTER` | `1` | `1` — отсекать тишину, `0` — оставить всё (полезно для тихой речи) |
| `SUMMARY_MODEL` | `@cf/meta/llama-3.1-8b-instruct-fp8-fast` | модель, которая выделяет главное |
| `SUMMARY_MODE` | `summary` | формат по умолчанию: `summary`, `both` или `full` |
| `SUMMARY_MAX_POINTS` | `6` | сколько пунктов просить у модели (3–10) |
| `DEFAULT_LANGUAGE` | `ru` | язык по умолчанию |
| `MAX_DURATION_SEC` | `480` | максимальная длительность, секунды (8 мин) |
| `MAX_FILE_MB` | `20` | локальный лимит размера (Telegram всё равно даёт максимум 20 МБ) |
| `USER_DAILY_MINUTES` | `60` | лимит минут на пользователя в сутки (`0` — без лимита) |
| `GLOBAL_DAILY_MINUTES` | `200` | общий лимит бота в сутки |
| `SEND_ACK` | `1` | присылать «🎧 Слушаю и выделяю главное…» |
| `CACHE_TTL_SEC` | `604800` | сколько хранить кэш расшифровок и главного (7 дней) |
| `WEB_DAILY_MINUTES` | `15` | лимит сайта на посетителя в сутки (`0` — без лимита) |
| `CLOUDFLARE_ACCOUNT_ID` | — | аккаунт для аналитики в админке |
| `KV_NAMESPACE_ID` | — | namespace KV для метрик в админке |

После изменения переменных:

```powershell
npm run deploy
```

### Секреты

| Секрет | Где взять |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | BotFather |
| `TELEGRAM_WEBHOOK_SECRET` | придумать самому, передать в `setWebhook` |
| `ADMIN_PASSWORD` | пароль админки (сгенерирован, лежит в `worker/.admin-password`) |
| `CLOUDFLARE_API_TOKEN` | токен `Account Analytics: Read` для админки |

---

## Если бот плохо слышит слова

Порядок действий — от простого к сложному:

1. **Добавьте словарь.** Самый большой эффект дают имена, компании и термины:
   ```
   /terms Анна, CRM, Kubernetes, Сбер
   ```
   Словарь уходит в подсказку Whisper и в запрос к LLM.

2. **Проверьте язык.** Если речь русская, а стоит `auto` или `en`, точность падает:
   ```
   /lang ru
   ```

3. **Записывайте ближе к микрофону.** Telegram сжимает голосовые в Opus; фоновый шум и тихая речь — главные причины ошибок.

4. **Поднимите точность декодирования.** В `wrangler.toml`:
   ```toml
   ASR_BEAM_SIZE = "8"
   ```
   Затем `npm run deploy`. Это немного медленнее, но точнее.

5. **Тихая речь обрывается?** Отключите VAD:
   ```toml
   ASR_VAD_FILTER = "0"
   ```

6. **LLM уже правит очевидные ослышки** в режимах `summary` и `both`: если по контексту понятно, что слово распознано неверно, оно исправляется.

Чего сделать нельзя: вырезать шум или усилить громкость. В Worker нет ffmpeg и аудио-обработки — качество нужно обеспечивать на стороне записи.

---

## Цена и лимиты

- **Whisper large-v3-turbo**: $0.000513 за минуту аудио, то есть **46.63 нейрона в минуту**.
- **Llama 3.1 8B (главное)**: 4 119 нейронов за 1M входных токенов и 34 868 за 1M выходных. Для 3-минутного голосового это примерно **+15–25 нейронов** — около 10–15% стоимости расшифровки. В режиме `full` LLM не вызывается.
- **Free-план Workers AI**: 10 000 нейронов в сутки ≈ **200–210 минут аудио** вместе с выделением главного. Сброс в **00:00 UTC**.
- Сверх квоты Workers AI возвращает ошибку, без списаний. Бот покажет понятное сообщение.
- **Telegram Bot API**: бот может скачать файл только **до 20 МБ**. Это ограничение Telegram, а не Cloudflare.
- **Длительность**: по умолчанию 8 минут. Более длинные записи бот отклоняет до скачивания.
- **`waitUntil`**: у фоновой работы есть лимит около **30 секунд** после ответа Telegram. Короткие голосовые (до 1–3 минут) обычно укладываются. Если длинные записи обрываются, уменьшите `MAX_DURATION_SEC` до `300` или переходите на платный план с Queues.
- **CPU Free-плана**: 10 мс на запрос. Кодирование аудио в base64 для больших файлов может упереться в лимит; типичное голосовое (< 1 МБ) проходит нормально.
- **KV Free**: 1 000 записей в сутки. Одно аудио делает несколько записей (дедуп, квота, бюджет, статистика, кэш), поэтому практический потолок — порядка 150–200 файлов в сутки.

Полезные ссылки:

- [Модель Whisper large-v3-turbo](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/)
- [Модель Llama 3.1 8B Instruct](https://developers.cloudflare.com/workers-ai/models/)
- [Цены Workers AI](https://developers.cloudflare.com/workers-ai/platform/pricing/)
- [Telegram Bot API](https://core.telegram.org/bots/api)

---

## Почему видео и кружки не поддерживаются

Whisper принимает только аудио. Чтобы вытащить звук из видео, нужен ffmpeg, а в Worker его нет (нет бинарников и ~128 МБ RAM). Поэтому в v1 бот отвечает понятным отказом на `video`, `video_note` и `animation`.

Варианты на будущее:

- Cloudflare Containers с ffmpeg (CPU-only);
- внешний сервис извлечения аудио;
- отдельный Worker/сервис, который присылает уже готовый аудиофайл.

---

## Локальная разработка

```powershell
cd C:\Projects\tg-voice-digest\worker
Copy-Item .dev.vars.example .dev.vars
notepad .dev.vars          # впишите TELEGRAM_BOT_TOKEN и TELEGRAM_WEBHOOK_SECRET
npm run dev
```

`wrangler dev` поднимает воркер на `http://localhost:8787`. Telegram не сможет отправить туда вебхук без публичного HTTPS-туннеля, поэтому для локальной проверки удобнее:

1. отправить тестовый POST вручную;
2. или временно направить вебхук на туннель (`cloudflared tunnel --url http://localhost:8787`);
3. или проверять логику через `npm test`.

Пример ручного запроса:

```powershell
$body = @{
  update_id = 1
  message = @{
    message_id = 1
    from = @{ id = 42; is_bot = $false; first_name = "Тест" }
    chat = @{ id = 42; type = "private" }
    date = [int](Get-Date -UFormat %s)
    text = "/start"
  }
} | ConvertTo-Json -Depth 6

Invoke-RestMethod -Method Post `
  -Uri "http://localhost:8787/webhook" `
  -ContentType "application/json" `
  -Headers @{ "X-Telegram-Bot-Api-Secret-Token" = "ваш-секрет" } `
  -Body $body
```

---

## Частые проблемы

| Симптом | Причина и решение |
| --- | --- |
| `403 Forbidden` на `/webhook` | `secret_token` в `setWebhook` не совпадает с `TELEGRAM_WEBHOOK_SECRET` |
| Бот молчит | `getWebhookInfo` → смотрите `last_error_message`; `npm run tail` → логи воркера |
| `401 Unauthorized` от Telegram | неверный или отозванный токен; заново `wrangler secret put TELEGRAM_BOT_TOKEN` |
| «Workers AI не подключён» | в `wrangler.toml` нет блока `[ai] binding = "AI"` или не выполнен деплой |
| «Файл больше 20 МБ» | ограничение Telegram Bot API, файл нужно сократить |
| «Запись длиннее лимита» | уменьшите длительность или поднимите `MAX_DURATION_SEC` |
| «Дневной лимит исчерпан» | закончились нейроны Workers AI или сработал `USER_DAILY_MINUTES` / `GLOBAL_DAILY_MINUTES` |
| Пустая расшифровка | тишина, шум или музыка; попросите записать ближе к микрофону |
| Бот не видит голосовые в группе | BotFather → `/setprivacy` → Disable, либо сделайте бота админом |
| Длинная запись обрывается | лимит `waitUntil` ~30 с; уменьшите `MAX_DURATION_SEC` |
| `/stats` пишет «KV не подключён» | создайте KV и раскомментируйте `[[kv_namespaces]]` |

---

## Безопасность

- Вебхук принимает только `POST /webhook` и проверяет `X-Telegram-Bot-Api-Secret-Token`.
- Токен и секрет хранятся в секретах Cloudflare, а не в коде.
- `.dev.vars` и `node_modules` исключены из Git.
- Если токен утёк: BotFather → `/revoke` → выпустить новый и обновить секрет.
- Сменили секрет вебхука — обязательно вызовите `setWebhook` заново с новым `secret_token`.
