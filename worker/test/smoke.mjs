/**
 * Смоук-тест воркера без сети: подменяет fetch, Telegram Bot API и Workers AI.
 * Проверяет путь «вебхук Telegram → getFile → скачивание → Whisper → LLM → ответ».
 *
 * Запуск: node test/smoke.mjs
 */

import assert from "node:assert/strict";
import worker from "../src/index.js";

class FakeKV {
  constructor() {
    this.map = new Map();
  }

  async get(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }

  async put(key, value, options = {}) {
    this.map.set(key, String(value));
    if (options.expirationTtl) this.ttl = options.expirationTtl;
  }

  async delete(key) {
    this.map.delete(key);
  }
}

const sent = [];
const deleted = [];
const aiCalls = [];
const summaryCalls = [];
const commandCalls = [];
const callbacksAnswered = [];
let messageId = 100;

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);

  if (url.includes("/getFile")) {
    const body = JSON.parse(init.body);
    return jsonResponse({
      ok: true,
      result: {
        file_id: body.file_id,
        file_unique_id: `uniq-${body.file_id}`,
        file_size: 4,
        file_path: `voice/${body.file_id}.oga`,
      },
    });
  }

  if (url.includes("/file/bot")) {
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { "content-type": "audio/ogg" },
    });
  }

  if (url.includes("/sendMessage")) {
    const body = JSON.parse(init.body);
    sent.push(body);
    return jsonResponse({ ok: true, result: { message_id: (messageId += 1) } });
  }

  if (url.includes("/deleteMessage")) {
    deleted.push(JSON.parse(init.body));
    return jsonResponse({ ok: true, result: true });
  }

  if (url.includes("/setMyCommands")) {
    commandCalls.push(JSON.parse(init.body));
    return jsonResponse({ ok: true, result: true });
  }

  if (url.includes("/getMyCommands")) {
    const last = commandCalls[commandCalls.length - 1];
    return jsonResponse({ ok: true, result: last ? last.commands : [] });
  }

  if (url.includes("/answerCallbackQuery")) {
    callbacksAnswered.push(JSON.parse(init.body));
    return jsonResponse({ ok: true, result: true });
  }

  throw new Error(`Неожиданный fetch: ${url}`);
};

const env = {
  TELEGRAM_BOT_TOKEN: "test-token",
  TELEGRAM_WEBHOOK_SECRET: "",
  WHISPER_MODEL: "@cf/openai/whisper-large-v3-turbo",
  ASR_INITIAL_PROMPT:
    "Это русская речь. Расставляй знаки препинания и заглавные буквы. Имена, названия и термины записывай правильно.",
  ASR_BEAM_SIZE: "5",
  ASR_VAD_FILTER: "1",
  SUMMARY_MODEL: "@cf/meta/llama-3.1-8b-instruct-fp8-fast",
  SUMMARY_MODE: "summary",
  SUMMARY_MAX_POINTS: "6",
  DEFAULT_LANGUAGE: "ru",
  MAX_DURATION_SEC: "480",
  MAX_FILE_MB: "20",
  USER_DAILY_MINUTES: "60",
  GLOBAL_DAILY_MINUTES: "200",
  SEND_ACK: "1",
  CACHE_TTL_SEC: "604800",
  WEB_DAILY_MINUTES: "15",
  ADMIN_PASSWORD: "test-admin",
  VOICE_KV: new FakeKV(),
  AI: {
    async run(model, input) {
      if (String(model).includes("whisper")) {
        aiCalls.push({ model, input });
        return {
          text: "Привет! Это тестовая расшифровка голосового сообщения.",
          transcription_info: { language: input.language || "ru", duration: 12 },
        };
      }
      summaryCalls.push({ model, input });
      return {
        response: "• Приветствие и тема разговора\n• Тестовая расшифровка голосового",
      };
    },
  },
};

let updateId = 1000;
let messageCounter = 0;

function makeUpdate(message = {}) {
  updateId += 1;
  messageCounter += 1;
  return {
    update_id: updateId,
    message: {
      message_id: messageCounter,
      from: { id: 42, is_bot: false, first_name: "Тест" },
      chat: { id: 42, type: "private" },
      date: Math.floor(Date.now() / 1000),
      voice: {
        file_id: "file-1",
        file_unique_id: "uniq-1",
        duration: 12,
        mime_type: "audio/ogg",
        file_size: 1024,
      },
      ...message,
    },
  };
}

function makeCallback(data) {
  updateId += 1;
  return {
    update_id: updateId,
    callback_query: {
      id: `cq-${updateId}`,
      from: { id: 42, is_bot: false, first_name: "Тест" },
      message: {
        message_id: 500,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 42, type: "private" },
        text: "Меню",
      },
      chat_instance: "test-instance",
      data,
    },
  };
}

async function deliver(payload, environment = env, headers = {}) {
  let pending = Promise.resolve();
  const ctx = { waitUntil: (promise) => (pending = promise) };
  const request = new Request("https://bot.example/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(payload),
  });
  const response = await worker.fetch(request, environment, ctx);
  await pending;
  return response;
}

// 1. Health-check
{
  const response = await worker.fetch(new Request("https://bot.example/health"), env, {
    waitUntil() {},
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.ai, true);
  assert.equal(body.kv, true);
  console.log("[ok] /health");
}

// 2. Голосовое → Whisper → главное через LLM
{
  sent.length = 0;
  deleted.length = 0;
  aiCalls.length = 0;
  summaryCalls.length = 0;

  const response = await deliver(makeUpdate());
  assert.equal(response.status, 200);
  assert.equal(aiCalls.length, 1);
  assert.equal(aiCalls[0].model, "@cf/openai/whisper-large-v3-turbo");
  assert.equal(aiCalls[0].input.language, "ru");
  assert.equal(aiCalls[0].input.vad_filter, true);
  assert.equal(aiCalls[0].input.condition_on_previous_text, false);
  assert.equal(aiCalls[0].input.task, "transcribe");
  assert.equal(aiCalls[0].input.beam_size, 5);
  assert.equal(aiCalls[0].input.vad_filter, true);
  assert.ok(
    aiCalls[0].input.initial_prompt.includes("русская речь"),
    "для русского должна передаваться подсказка",
  );
  assert.ok(aiCalls[0].input.audio.length > 0);
  assert.equal(Buffer.from(aiCalls[0].input.audio, "base64").length, 4);

  assert.equal(summaryCalls.length, 1, "LLM должна вызваться один раз");
  assert.equal(summaryCalls[0].model, "@cf/meta/llama-3.1-8b-instruct-fp8-fast");
  assert.ok(
    JSON.stringify(summaryCalls[0].input.messages).includes("тестовая расшифровка"),
    "в LLM должна уйти расшифровка",
  );

  assert.equal(sent.length, 2, `ожидалось 2 сообщения, получено ${sent.length}`);
  assert.ok(sent[0].text.includes("выделяю главное"));
  assert.ok(sent[1].text.includes("Главное из голосового"));
  assert.ok(sent[1].text.includes("• Приветствие и тема разговора"));
  assert.ok(!sent[1].text.includes("Голосовое → текст"), "полный текст в режиме summary не нужен");
  assert.equal(deleted.length, 1, "подтверждение должно удаляться");
  console.log("[ok] голосовое → главное (Whisper + LLM), подтверждение удалено");
}

// 3. Повторный тот же файл берётся из кэша, Whisper и LLM не вызываются
{
  sent.length = 0;
  aiCalls.length = 0;
  summaryCalls.length = 0;

  await deliver(makeUpdate());
  assert.equal(aiCalls.length, 0, "кэш должен исключить вызов Whisper");
  assert.equal(summaryCalls.length, 0, "готовое главное тоже должно браться из кэша");
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes("из кэша"));
  console.log("[ok] повторный файл → кэш текста и главного");
}

// 4. Обычный текст в личном чате — справка
{
  sent.length = 0;
  await deliver(makeUpdate({ voice: undefined, text: "привет" }));
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes("Пришлите голосовое"));
  assert.equal(sent[0].parse_mode, "HTML");
  console.log("[ok] текст → справка");
}

// 5. Сообщение от бота игнорируется
{
  sent.length = 0;
  await deliver(makeUpdate({ from: { id: 7, is_bot: true } }));
  assert.equal(sent.length, 0);
  console.log("[ok] сообщения ботов игнорируются");
}

// 6. Видео и кружки не поддерживаются
{
  sent.length = 0;
  aiCalls.length = 0;
  await deliver(makeUpdate({ voice: undefined, video: { file_id: "v", duration: 5 } }));
  assert.equal(aiCalls.length, 0);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes("видео"));
  console.log("[ok] видео → понятный отказ");
}

// 7. Слишком длинное аудио отклоняется до скачивания
{
  sent.length = 0;
  aiCalls.length = 0;
  await deliver(
    makeUpdate({
      voice: {
        file_id: "long",
        file_unique_id: "uniq-long",
        duration: 1000,
        mime_type: "audio/ogg",
        file_size: 1000,
      },
    }),
  );
  assert.equal(aiCalls.length, 0);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes("длиннее"));
  console.log("[ok] длинное аудио → отказ");
}

// 8. Неверный секрет вебхука
{
  const response = await deliver(
    makeUpdate(),
    { ...env, TELEGRAM_WEBHOOK_SECRET: "s3cret" },
    { "X-Telegram-Bot-Api-Secret-Token": "wrong" },
  );
  assert.equal(response.status, 403);
  console.log("[ok] неверный секрет → 403");
}

// 9. Смена языка
{
  sent.length = 0;
  await deliver(makeUpdate({ voice: undefined, text: "/lang en" }));
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes("английский"));
  assert.equal(await env.VOICE_KV.get("lang:42"), "en");
  console.log("[ok] /lang en сохраняет язык");
}

// 10. Следующее голосовое уходит в Whisper с language=en
{
  sent.length = 0;
  aiCalls.length = 0;
  await deliver(
    makeUpdate({
      voice: {
        file_id: "file-2",
        file_unique_id: "uniq-2",
        duration: 30,
        mime_type: "audio/ogg",
        file_size: 2048,
      },
    }),
  );
  assert.equal(aiCalls.length, 1);
  assert.equal(aiCalls[0].input.language, "en");
  assert.equal(aiCalls[0].input.initial_prompt, undefined, "русская подсказка не должна мешать другому языку");
  console.log("[ok] выбранный язык применяется");
}

// 11. /stats показывает расход
{
  sent.length = 0;
  await deliver(makeUpdate({ voice: undefined, text: "/stats" }));
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes("Статистика"));
  assert.ok(sent[0].text.includes("Сегодня"));
  console.log("[ok] /stats");
}

// 12. Повторный update_id не обрабатывается дважды
{
  const update = makeUpdate({ voice: undefined, text: "привет" });
  sent.length = 0;
  await deliver(update);
  const afterFirst = sent.length;
  assert.equal(afterFirst, 1);
  await deliver(update);
  assert.equal(sent.length, afterFirst, "повторный update_id должен игнорироваться");
  console.log("[ok] дедупликация по update_id");
}

// 12b. /terms сохраняет словарь и передаёт его в Whisper и LLM
{
  sent.length = 0;
  await deliver(makeUpdate({ voice: undefined, text: "/terms Анна, CRM, Kubernetes" }));
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes("Словарь сохранён"));
  assert.equal(await env.VOICE_KV.get("terms:42"), "Анна, CRM, Kubernetes");

  aiCalls.length = 0;
  summaryCalls.length = 0;
  await deliver(
    makeUpdate({
      voice: {
        file_id: "file-terms",
        file_unique_id: "uniq-terms",
        duration: 15,
        mime_type: "audio/ogg",
        file_size: 1024,
      },
    }),
  );
  assert.equal(aiCalls.length, 1);
  assert.ok(
    aiCalls[0].input.initial_prompt.includes("Анна, CRM, Kubernetes"),
    "словарь должен попасть в подсказку Whisper",
  );
  assert.ok(
    JSON.stringify(summaryCalls[0].input.messages).includes("Анна, CRM, Kubernetes"),
    "словарь должен попасть и в запрос к LLM",
  );
  console.log("[ok] /terms → подсказка Whisper и LLM");
}

// 13. /mode full сохраняет режим
{
  sent.length = 0;
  await deliver(makeUpdate({ voice: undefined, text: "/mode full" }));
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes("полный текст"));
  assert.equal(await env.VOICE_KV.get("mode:42"), "full");
  console.log("[ok] /mode full сохраняет режим");
}

// 14. В режиме full LLM не вызывается, приходит полный текст
{
  sent.length = 0;
  aiCalls.length = 0;
  summaryCalls.length = 0;
  await deliver(
    makeUpdate({
      voice: {
        file_id: "file-3",
        file_unique_id: "uniq-3",
        duration: 20,
        mime_type: "audio/ogg",
        file_size: 1024,
      },
    }),
  );
  assert.equal(aiCalls.length, 1);
  assert.equal(summaryCalls.length, 0, "в режиме full LLM не нужна");
  assert.ok(sent.some((item) => item.text.includes("Голосовое → текст")));
  assert.ok(sent.some((item) => item.text.includes("Привет! Это тестовая расшифровка")));
  console.log("[ok] режим full → полный текст без LLM");
}

// 15. Режим both: главное и полный текст
{
  sent.length = 0;
  await deliver(makeUpdate({ voice: undefined, text: "/mode both" }));
  assert.equal(await env.VOICE_KV.get("mode:42"), "both");

  sent.length = 0;
  summaryCalls.length = 0;
  await deliver(
    makeUpdate({
      voice: {
        file_id: "file-4",
        file_unique_id: "uniq-4",
        duration: 20,
        mime_type: "audio/ogg",
        file_size: 1024,
      },
    }),
  );
  assert.equal(summaryCalls.length, 1);
  assert.ok(sent.some((item) => item.text.includes("Главное из голосового")));
  assert.ok(sent.some((item) => item.text.includes("Полный текст")));
  assert.ok(sent.some((item) => item.text.includes("Привет! Это тестовая расшифровка")));
  console.log("[ok] режим both → главное + полный текст");
}

// 16. Длинная расшифровка режется на сообщения в пределах лимита Telegram
{
  // Проверяем нарезку полного текста, поэтому временно включаем режим full.
  await deliver(makeUpdate({ voice: undefined, text: "/mode full" }));
  const originalRun = env.AI.run;
  env.AI.run = async (model) => {
    if (String(model).includes("whisper")) {
      return {
        text: "слово ".repeat(1200),
        transcription_info: { language: "ru", duration: 60 },
      };
    }
    return { response: "• коротко" };
  };
  sent.length = 0;
  await deliver(
    makeUpdate({
      voice: {
        file_id: "file-long-text",
        file_unique_id: "uniq-long-text",
        duration: 60,
        mime_type: "audio/ogg",
        file_size: 4096,
      },
    }),
  );
  assert.ok(sent.length >= 2, `ожидалось несколько сообщений, получено ${sent.length}`);
  assert.ok(
    sent.every((item) => item.text.length <= 4096),
    "каждое сообщение должно быть не длиннее 4096 символов",
  );
  env.AI.run = originalRun;
  console.log("[ok] длинный текст режется на части");
}

// 17. Меню команд зарегистрировано в Telegram, /start показывает кнопки
{
  assert.ok(commandCalls.length >= 1, "setMyCommands не вызывался");
  const names = (commandCalls[commandCalls.length - 1].commands || []).map((item) => item.command);
  for (const expected of ["start", "help", "mode", "terms", "lang", "stats", "id"]) {
    assert.ok(names.includes(expected), `в меню нет команды /${expected}`);
  }

  sent.length = 0;
  await deliver(makeUpdate({ voice: undefined, text: "/start" }));
  const menu = sent[sent.length - 1];
  assert.ok(menu.reply_markup?.inline_keyboard?.length, "под справкой нет кнопок меню");
  const data = menu.reply_markup.inline_keyboard.flat().map((button) => button.callback_data);
  for (const expected of ["/mode", "/terms", "/lang", "/stats", "/id"]) {
    assert.ok(data.includes(expected), `нет кнопки ${expected}`);
  }
  console.log("[ok] меню команд и кнопки /start");
}

// 18. Нажатие кнопки меню выполняет команду
{
  callbacksAnswered.length = 0;
  sent.length = 0;
  await deliver(makeCallback("/stats"));

  assert.equal(callbacksAnswered.length, 1, "answerCallbackQuery не вызван");
  assert.ok(callbacksAnswered[0].callback_query_id, "нет callback_query_id");
  assert.ok(
    sent.some((item) => item.text.includes("Статистика")),
    "кнопка /stats не показала статистику",
  );
  console.log("[ok] кнопки меню выполняют команды");
}

// 19. /admin/menu защищён секретом и обновляет меню
{
  const guarded = { ...env, TELEGRAM_WEBHOOK_SECRET: "test-secret" };
  const denied = await worker.fetch(
    new Request("https://bot.example/admin/menu", { method: "POST" }),
    guarded,
    { waitUntil() {} },
  );
  assert.equal(denied.status, 403);

  const ok = await worker.fetch(
    new Request("https://bot.example/admin/menu", {
      method: "POST",
      headers: { "X-Admin-Secret": "test-secret" },
    }),
    guarded,
    { waitUntil() {} },
  );
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.ok, true);
  assert.ok(body.commands.some((item) => item.command === "mode"));
  console.log("[ok] /admin/menu защищён и обновляет меню");
}

// 20. Сайт: страница, cookie посетителя и лимит
{
  const page = await worker.fetch(new Request("https://bot.example/"), env, { waitUntil() {} });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes("Голос → главное"), "нет заголовка сайта");
  assert.ok(html.includes("/api/transcribe"), "нет обращения к API");

  const cookie = page.headers.get("set-cookie") || "";
  assert.match(cookie, /vid=[a-f0-9]{32}/, "нет cookie посетителя");
  console.log("[ok] сайт отдаёт страницу и cookie");
}

// 21. Сайт: расшифровка через API и расход лимита
{
  const vid = "a".repeat(32);
  const form = new FormData();
  form.append("file", new File([new Uint8Array([7, 7, 7, 7])], "voice.ogg", { type: "audio/ogg" }));
  form.append("mode", "both");
  form.append("duration", "12");

  const response = await worker.fetch(
    new Request("https://bot.example/api/transcribe", {
      method: "POST",
      headers: { Cookie: `vid=${vid}` },
      body: form,
    }),
    env,
    { waitUntil() {} },
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.ok(body.text.includes("Привет"), "нет расшифровки");
  assert.ok(body.summary.includes("•"), "нет главного");
  assert.equal(body.duration, 12);
  assert.equal(body.remainingSec, 15 * 60 - 12);
  assert.equal(await env.VOICE_KV.get(`web:quota:${vid}:${new Date().toISOString().slice(0, 10)}`), "12");
  console.log("[ok] сайт: расшифровка и расход лимита");
}

// 22. Сайт: исчерпанный лимит → 429
{
  const vid = "b".repeat(32);
  const date = new Date().toISOString().slice(0, 10);
  await env.VOICE_KV.put(`web:quota:${vid}:${date}`, String(15 * 60));

  const form = new FormData();
  form.append("file", new File([new Uint8Array([1, 2, 3])], "voice.mp3", { type: "audio/mpeg" }));
  form.append("duration", "30");

  const response = await worker.fetch(
    new Request("https://bot.example/api/transcribe", {
      method: "POST",
      headers: { Cookie: `vid=${vid}` },
      body: form,
    }),
    env,
    { waitUntil() {} },
  );
  assert.equal(response.status, 429);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.remainingSec, 0);
  console.log("[ok] сайт: лимит исчерпан → 429");
}

// 23. Админка: пароль, cookie и панель
{
  const login = await worker.fetch(new Request("https://bot.example/admin"), env, {
    waitUntil() {},
  });
  assert.equal(login.status, 200);
  assert.ok((await login.text()).includes("Пароль"), "нет формы входа");

  const bad = await worker.fetch(
    new Request("https://bot.example/admin/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=wrong",
    }),
    env,
    { waitUntil() {} },
  );
  assert.equal(bad.status, 401);

  const good = await worker.fetch(
    new Request("https://bot.example/admin/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=test-admin",
    }),
    env,
    { waitUntil() {} },
  );
  assert.equal(good.status, 303);
  const setCookie = good.headers.get("set-cookie") || "";
  const match = setCookie.match(/adm=([a-f0-9]+)/);
  assert.ok(match, "нет cookie админа");

  const panel = await worker.fetch(
    new Request("https://bot.example/admin", { headers: { Cookie: `adm=${match[1]}` } }),
    env,
    { waitUntil() {} },
  );
  assert.equal(panel.status, 200);
  const html = await panel.text();
  assert.ok(html.includes("Пользователи"), "нет таблицы пользователей");
  assert.ok(html.includes("Общий лимит сегодня"), "нет общего лимита");
  console.log("[ok] админка: вход и панель");
}

console.log("\nВсе проверки воркера пройдены.");
