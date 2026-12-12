/**
 * Telegram «голосовое → текст» — Cloudflare Worker.
 *
 * Telegram присылает update на POST /webhook, воркер скачивает голосовое
 * через Bot API, отправляет его в Whisper (Workers AI) и присылает
 * расшифровку в чат.
 *
 * Секреты (wrangler secret put):
 *   TELEGRAM_BOT_TOKEN       — токен бота из BotFather
 *   TELEGRAM_WEBHOOK_SECRET  — secret_token из setWebhook
 *
 * Переменные (vars, см. wrangler.toml):
 *   WHISPER_MODEL, DEFAULT_LANGUAGE, MAX_DURATION_SEC, MAX_FILE_MB,
 *   USER_DAILY_MINUTES, GLOBAL_DAILY_MINUTES, SEND_ACK, CACHE_TTL_SEC
 *
 * KV (binding VOICE_KV, необязательно, но рекомендовано):
 *   upd:<update_id>          — дедупликация повторных вебхуков
 *   tr:<file_unique_id>:<lang> — кэш расшифровок
 *   quota:<user_id>:<date>   — израсходованные секунды за UTC-день
 *   budget:<date>            — общий расход бота за UTC-день
 *   lang:<user_id>           — выбранный язык
 *   stats:<user_id>          — суммарная статистика пользователя
 */

import botCode from "./bot-code.generated.js";
import { sitePage } from "./site.js";
import { adminPage, loadAdminData, loginPage } from "./admin.js";

const TELEGRAM_API = "https://api.telegram.org";
const DEFAULT_WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo";
const DEFAULT_SUMMARY_MODEL = "@cf/meta/llama-3.1-8b-instruct-fp8-fast";
const SUMMARY_INPUT_LIMIT = 12000;
const TELEGRAM_TEXT_LIMIT = 4096;
const TRANSCRIPT_CHUNK = 3500;
const BOT_API_FILE_LIMIT = 20 * 1024 * 1024;
const DEFAULT_CACHE_TTL = 7 * 24 * 60 * 60;
const DEDUPE_TTL = 24 * 60 * 60;

// Меню бота: кнопка «/» и кнопка Menu возле поля ввода.
// Регистрируется через setMyCommands (см. ensureBotConfig).
const BOT_COMMANDS = [
  { command: "start", description: "Запустить бота и открыть меню" },
  { command: "help", description: "Все команды и справка" },
  { command: "mode", description: "Формат ответа: главное, текст или всё" },
  { command: "terms", description: "Словарь имён и терминов" },
  { command: "lang", description: "Язык распознавания" },
  { command: "stats", description: "Статистика за сегодня" },
  { command: "id", description: "Мой user_id и chat_id" },
];
const COMMANDS_VERSION = "v1";

const VISITOR_COOKIE = "vid";
const ADMIN_COOKIE = "adm";
const WEB_MAX_BYTES = 20 * 1024 * 1024;

// Защита от повторной настройки в одном изоляте.
let botConfigured = false;

const AUDIO_EXT_MIME = {
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/opus",
  ".mp3": "audio/mpeg",
  ".mpga": "audio/mpeg",
  ".mpeg": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".mp4": "audio/mp4",
  ".aac": "audio/aac",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".webm": "audio/webm",
  ".amr": "audio/amr",
};

const LANGUAGE_NAMES = {
  ru: "русский",
  en: "английский",
  uk: "украинский",
  kk: "казахский",
  de: "немецкий",
  fr: "французский",
  es: "испанский",
  tr: "турецкий",
  auto: "автоопределение",
};

const LANGUAGE_ALIASES = {
  "русский": "ru",
  "английский": "en",
  "украинский": "uk",
  "казахский": "kk",
  "немецкий": "de",
  "французский": "fr",
  "испанский": "es",
  "турецкий": "tr",
  "авто": "auto",
};

class BotError extends Error {}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function clip(value, limit) {
  const text = String(value ?? "");
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function hashText(value) {
  const text = String(value || "");
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

function safeEqual(left, right) {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

function getCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    if (trimmed.slice(0, eq) === name) return trimmed.slice(eq + 1);
  }
  return "";
}

function appendCookie(headers, name, value, options = {}) {
  const parts = [
    `${name}=${value}`,
    `Path=${options.path || "/"}`,
    "HttpOnly",
    "Secure",
    `SameSite=${options.sameSite || "Lax"}`,
  ];
  if (options.maxAge != null) parts.push(`Max-Age=${Math.max(0, Math.round(options.maxAge))}`);
  headers.append("Set-Cookie", parts.join("; "));
}

function randomHex(bytes = 16) {
  const buffer = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(buffer, (value) => value.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(signature), (value) => value.toString(16).padStart(2, "0")).join(
    "",
  );
}

function visitorFrom(request) {
  const value = getCookie(request, VISITOR_COOKIE);
  return /^[a-f0-9]{32}$/.test(value) ? value : "";
}

function extOf(name) {
  const value = String(name || "");
  const dot = value.lastIndexOf(".");
  return dot === -1 ? "" : value.slice(dot).toLowerCase();
}

function mimeFromName(name) {
  return AUDIO_EXT_MIME[extOf(name)] || "";
}

function formatSize(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024) return `${value} Б`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} КБ`;
  return `${(value / (1024 * 1024)).toFixed(1)} МБ`;
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${minutes}:${String(secs).padStart(2, "0")}`;
}

function formatMinutes(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total < 60) return `${total} сек`;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours > 0) return `${hours} ч ${String(minutes).padStart(2, "0")} мин`;
  return `${minutes} мин`;
}

function todayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function ttlUntilMidnight() {
  const now = new Date();
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(3600, Math.ceil((next - now.getTime()) / 1000) + 3600);
}

function languageLabel(code) {
  const name = LANGUAGE_NAMES[code];
  return name ? `${name} (${code})` : code;
}

function normalizeLanguage(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return null;
  if (LANGUAGE_ALIASES[raw]) return LANGUAGE_ALIASES[raw];
  if (raw === "auto" || raw === "автоопределение") return "auto";
  if (/^[a-z]{2,3}$/.test(raw)) return raw;
  return null;
}

const MODE_ALIASES = {
  summary: "summary",
  short: "summary",
  кратко: "summary",
  главное: "summary",
  full: "full",
  text: "full",
  текст: "full",
  полный: "full",
  both: "both",
  всё: "both",
  оба: "both",
};

function normalizeMode(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return null;
  return MODE_ALIASES[raw] || null;
}

function modeLabel(mode) {
  if (mode === "full") return "только полный текст";
  if (mode === "both") return "главное + полный текст";
  return "только главное";
}

async function getMode(env, userId) {
  const stored = await kvGet(env, `mode:${userId}`);
  return normalizeMode(stored) || normalizeMode(env.SUMMARY_MODE) || "summary";
}

async function getTerms(env, userId) {
  const stored = await kvGet(env, `terms:${userId}`);
  return String(stored || "").trim().slice(0, 300);
}

function buildInitialPrompt(env, language, terms) {
  const parts = [];
  const base = language === "ru" ? String(env.ASR_INITIAL_PROMPT ?? "").trim() : "";
  if (base) parts.push(base);
  if (terms) parts.push(`Имена и термины: ${terms}.`);
  return parts.join(" ").slice(0, 900);
}

function splitText(text, limit) {
  const value = String(text || "").trim();
  if (!value) return [""];
  const chunks = [];
  let rest = value;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit * 0.5) cut = limit;
    const part = rest.slice(0, cut).trim();
    if (part) chunks.push(part);
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks.length ? chunks : [value];
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x2000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function cleanTranscript(value) {
  return String(value || "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function replyExtra(message) {
  const messageId = message?.message_id;
  if (!messageId) return {};
  return {
    reply_parameters: {
      message_id: messageId,
      allow_sending_without_reply: true,
    },
  };
}

async function tgCall(env, method, payload) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new BotError("TELEGRAM_BOT_TOKEN не задан");
  const response = await fetch(`${TELEGRAM_API}/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const raw = await response.text();
  let data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = {};
  }
  if (!response.ok || data.ok === false) {
    throw new BotError(`Telegram ${method}: ${data.description || `HTTP ${response.status}`}`);
  }
  return data;
}

async function sendPlain(env, chatId, text, extra = {}) {
  return tgCall(env, "sendMessage", {
    chat_id: chatId,
    text: clip(text, TELEGRAM_TEXT_LIMIT),
    link_preview_options: { is_disabled: true },
    ...extra,
  });
}

async function sendHtml(env, chatId, text, extra = {}) {
  return tgCall(env, "sendMessage", {
    chat_id: chatId,
    text: clip(text, TELEGRAM_TEXT_LIMIT),
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...extra,
  });
}

async function tgGetFile(env, fileId) {
  const data = await tgCall(env, "getFile", { file_id: fileId });
  return data.result || {};
}

async function downloadTelegramFile(env, filePath) {
  const url = `${TELEGRAM_API}/file/bot${env.TELEGRAM_BOT_TOKEN}/${filePath}`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new BotError(`Не удалось скачать файл из Telegram: HTTP ${response.status}`);
  }
  return response.arrayBuffer();
}

async function kvGet(env, key) {
  if (!env.VOICE_KV) return null;
  try {
    return await env.VOICE_KV.get(key);
  } catch (error) {
    log("KV get:", error);
    return null;
  }
}

async function kvPut(env, key, value, options) {
  if (!env.VOICE_KV) return false;
  try {
    await env.VOICE_KV.put(key, String(value), options);
    return true;
  } catch (error) {
    log("KV put:", error);
    return false;
  }
}

async function kvGetJson(env, key) {
  const raw = await kvGet(env, key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function kvPutJson(env, key, value, ttl) {
  return kvPut(env, key, JSON.stringify(value), ttl ? { expirationTtl: ttl } : undefined);
}

async function alreadyProcessed(env, updateId) {
  if (!env.VOICE_KV || updateId === undefined || updateId === null) return false;
  const key = `upd:${updateId}`;
  if (await kvGet(env, key)) return true;
  await kvPut(env, key, "1", { expirationTtl: DEDUPE_TTL });
  return false;
}

async function getLanguage(env, userId) {
  const stored = await kvGet(env, `lang:${userId}`);
  const code = normalizeLanguage(stored) || normalizeLanguage(env.DEFAULT_LANGUAGE) || "ru";
  return code;
}

async function getUsedSeconds(env, userId, date) {
  const raw = await kvGet(env, `quota:${userId}:${date}`);
  return Math.max(0, Number(raw) || 0);
}

async function addUsedSeconds(env, userId, date, seconds) {
  const amount = Math.round(Number(seconds) || 0);
  if (!env.VOICE_KV || amount <= 0) return;
  const used = await getUsedSeconds(env, userId, date);
  await kvPut(env, `quota:${userId}:${date}`, String(used + amount), {
    expirationTtl: ttlUntilMidnight(),
  });
}

async function getGlobalSeconds(env, date) {
  const raw = await kvGet(env, `budget:${date}`);
  return Math.max(0, Number(raw) || 0);
}

async function addGlobalSeconds(env, date, seconds) {
  const amount = Math.round(Number(seconds) || 0);
  if (!env.VOICE_KV || amount <= 0) return;
  const used = await getGlobalSeconds(env, date);
  await kvPut(env, `budget:${date}`, String(used + amount), {
    expirationTtl: ttlUntilMidnight(),
  });
}

async function bumpStats(env, userId, seconds) {
  if (!env.VOICE_KV) return;
  const key = `stats:${userId}`;
  const current = (await kvGetJson(env, key)) || { seconds: 0, count: 0 };
  current.seconds = Math.max(0, Number(current.seconds) || 0) + Math.round(Number(seconds) || 0);
  current.count = Math.max(0, Number(current.count) || 0) + 1;
  current.last = new Date().toISOString();
  await kvPutJson(env, key, current);
}

function pickAudio(message) {
  const voice = message?.voice;
  if (voice?.file_id) {
    return {
      fileId: voice.file_id,
      uniqueId: voice.file_unique_id || voice.file_id,
      duration: Number(voice.duration) || 0,
      size: Number(voice.file_size) || 0,
      mime: voice.mime_type || "audio/ogg",
      kind: "voice",
    };
  }

  const audio = message?.audio;
  if (audio?.file_id) {
    return {
      fileId: audio.file_id,
      uniqueId: audio.file_unique_id || audio.file_id,
      duration: Number(audio.duration) || 0,
      size: Number(audio.file_size) || 0,
      mime: audio.mime_type || mimeFromName(audio.file_name) || "audio/mpeg",
      kind: "audio",
    };
  }

  const document = message?.document;
  if (document?.file_id) {
    const mime = document.mime_type || mimeFromName(document.file_name);
    if (mime && mime.startsWith("audio/")) {
      return {
        fileId: document.file_id,
        uniqueId: document.file_unique_id || document.file_id,
        duration: 0,
        size: Number(document.file_size) || 0,
        mime,
        kind: "document",
      };
    }
  }

  return null;
}

function unsupportedMedia(message) {
  if (message?.video) return "видео";
  if (message?.video_note) return "видеосообщение (кружок)";
  if (message?.animation) return "GIF";
  return null;
}

function estimateSeconds(audio) {
  if (audio.duration) return audio.duration;
  const size = Number(audio.size) || 0;
  if (!size) return 0;
  const bitrate = /ogg|opus/i.test(audio.mime || "") ? 32000 : 128000;
  return Math.round((size * 8) / bitrate);
}

function helpText(env) {
  const rawMinutes = Number(env.MAX_DURATION_SEC || 480);
  const minutes = Math.max(1, Math.round((Number.isFinite(rawMinutes) ? rawMinutes : 480) / 60));
  const rawMb = Number(env.MAX_FILE_MB || 20);
  const limitMb = Math.min(20, Number.isFinite(rawMb) && rawMb > 0 ? rawMb : 20);
  return [
    "👋 <b>Привет!</b>",
    "",
    "Пришлите голосовое сообщение или аудиофайл — выделю главное из речи.",
    "",
    "<b>Что умею</b>",
    "• голосовые сообщения Telegram",
    "• аудиофайлы: mp3, m4a, ogg, wav и другие",
    `• файлы до ${limitMb} МБ и до ${minutes} минут`,
    "",
    "<b>Команды</b>",
    "/mode — только главное, полный текст или всё вместе",
    "/terms — словарь имён и терминов",
    "/lang — язык распознавания",
    "/stats — расход за сегодня",
    "/id — ваш user_id и chat_id",
    "/help — эта справка",
    "",
    "Меню со всеми командами — кнопка <b>«/»</b> или <b>Menu</b> у поля ввода.",
  ].join("\n");
}

async function statsText(env, userId) {
  const date = todayKey();
  const used = await getUsedSeconds(env, userId, date);
  const stats = (await kvGetJson(env, `stats:${userId}`)) || { seconds: 0, count: 0 };
  const limitMinutes = Math.max(0, Number(env.USER_DAILY_MINUTES || 0));
  const language = await getLanguage(env, userId);
  const mode = await getMode(env, userId);
  const lines = ["📊 <b>Статистика</b>", ""];

  if (limitMinutes > 0) {
    lines.push(`Сегодня: <b>${formatMinutes(used)}</b> из ${limitMinutes} мин`);
  } else {
    lines.push(`Сегодня: <b>${formatMinutes(used)}</b>`);
  }
  lines.push(
    `Всего: ${formatMinutes(stats.seconds || 0)} · ${Math.max(0, Number(stats.count) || 0)} файлов`,
  );
  lines.push(`Язык: ${languageLabel(language)}`);
  lines.push(`Формат: ${modeLabel(mode)}`);

  if (!env.VOICE_KV) {
    lines.push("", "⚠️ KV не подключён — счётчики, кэш и дедупликация отключены.");
  }
  return lines.join("\n");
}

// Кнопки под справкой: дублируют команды, чтобы всё было видно сразу.
function menuKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "📝 Формат ответа", callback_data: "/mode" },
        { text: "🌍 Язык", callback_data: "/lang" },
      ],
      [
        { text: "🗣 Словарь", callback_data: "/terms" },
        { text: "📊 Статистика", callback_data: "/stats" },
      ],
      [
        { text: "🆔 Мой ID", callback_data: "/id" },
        { text: "❓ Справка", callback_data: "/help" },
      ],
    ],
  };
}

// Регистрирует меню команд и обновляет список типов обновлений вебхука.
// Вызывается лениво из вебхука, чтобы всё настроилось само после деплоя.
async function ensureBotConfig(env) {
  if (botConfigured) return;
  const key = `meta:config:${COMMANDS_VERSION}`;
  if (env.VOICE_KV && (await env.VOICE_KV.get(key))) {
    botConfigured = true;
    return;
  }
  try {
    await tgCall(env, "setMyCommands", { commands: BOT_COMMANDS });
    if (env.PUBLIC_ORIGIN && env.TELEGRAM_WEBHOOK_SECRET) {
      await tgCall(env, "setWebhook", {
        url: `${String(env.PUBLIC_ORIGIN).replace(/\/+$/, "")}/webhook`,
        secret_token: env.TELEGRAM_WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: false,
      });
    }
    if (env.VOICE_KV) {
      await env.VOICE_KV.put(key, "1", { expirationTtl: 30 * 24 * 60 * 60 });
    }
    botConfigured = true;
  } catch (error) {
    log("ensureBotConfig:", error);
  }
}

async function handleCommand(env, message, rawText) {
  const chatId = message.chat.id;
  const userId = message.from.id;
  const extra = replyExtra(message);
  const parts = rawText.split(/\s+/);
  const command = parts[0].replace(/@[\w_]+$/, "").toLowerCase();
  const args = parts.slice(1);

  if (command === "/start" || command === "/help") {
    await sendHtml(env, chatId, helpText(env), { ...extra, reply_markup: menuKeyboard() });
    return;
  }

  if (command === "/lang") {
    if (!args.length) {
      const current = await getLanguage(env, userId);
      await sendHtml(
        env,
        chatId,
        [
          `🌍 <b>Язык распознавания:</b> ${languageLabel(current)}`,
          "",
          "Сменить:",
          "<code>/lang ru</code> — русский",
          "<code>/lang en</code> — английский",
          "<code>/lang uk</code> — украинский",
          "<code>/lang auto</code> — определять автоматически",
        ].join("\n"),
        extra,
      );
      return;
    }

    const code = normalizeLanguage(args[0]);
    if (!code) {
      await sendHtml(
        env,
        chatId,
        "Не понял язык. Пример: <code>/lang ru</code> или <code>/lang auto</code>.",
        extra,
      );
      return;
    }

    const saved = await kvPut(env, `lang:${userId}`, code);
    if (!saved) {
      await sendHtml(
        env,
        chatId,
        "⚠️ Не удалось сохранить язык: не подключён KV. Настройка будет действовать только по умолчанию.",
        extra,
      );
      return;
    }
    await sendHtml(env, chatId, `✅ Язык распознавания: ${languageLabel(code)}`, extra);
    return;
  }

  if (command === "/mode" || command === "/summary") {
    if (!args.length) {
      const current = await getMode(env, userId);
      await sendHtml(
        env,
        chatId,
        [
          `📝 <b>Формат ответа:</b> ${modeLabel(current)}`,
          "",
          "Сменить:",
          "<code>/mode summary</code> — только главное",
          "<code>/mode both</code> — главное + полный текст",
          "<code>/mode full</code> — только полный текст",
        ].join("\n"),
        extra,
      );
      return;
    }

    const mode = normalizeMode(args[0]);
    if (!mode) {
      await sendHtml(
        env,
        chatId,
        "Не понял формат. Пример: <code>/mode summary</code>, <code>/mode both</code> или <code>/mode full</code>.",
        extra,
      );
      return;
    }

    const saved = await kvPut(env, `mode:${userId}`, mode);
    if (!saved) {
      await sendHtml(env, chatId, "⚠️ Не удалось сохранить формат: не подключён KV.", extra);
      return;
    }
    await sendHtml(env, chatId, `✅ Формат ответа: ${modeLabel(mode)}`, extra);
    return;
  }

  if (command === "/terms") {
    if (!args.length) {
      const current = await getTerms(env, userId);
      await sendHtml(
        env,
        chatId,
        [
          "🗣 <b>Словарь для распознавания</b>",
          "",
          current ? `Сейчас: <i>${escapeHtml(current)}</i>` : "Пока пусто.",
          "",
          "Добавьте имена, названия и термины, которые бот путает:",
          "<code>/terms Анна, CRM, Kubernetes</code>",
          "",
          "Очистить: <code>/terms clear</code>",
        ].join("\n"),
        extra,
      );
      return;
    }

    const first = String(args[0] || "").toLowerCase();
    if (first === "clear" || first === "очистить" || first === "сброс") {
      await kvPut(env, `terms:${userId}`, "");
      await sendHtml(env, chatId, "✅ Словарь очищен.", extra);
      return;
    }

    const value = args.join(" ").trim().slice(0, 300);
    const saved = await kvPut(env, `terms:${userId}`, value);
    if (!saved) {
      await sendHtml(env, chatId, "⚠️ Не удалось сохранить словарь: не подключён KV.", extra);
      return;
    }
    await sendHtml(env, chatId, `✅ Словарь сохранён: <i>${escapeHtml(value)}</i>`, extra);
    return;
  }

  if (command === "/stats") {
    await sendHtml(env, chatId, await statsText(env, userId), extra);
    return;
  }

  if (command === "/id") {
    await sendHtml(
      env,
      chatId,
      `🆔 user_id: <code>${userId}</code>\n💬 chat_id: <code>${chatId}</code>`,
      extra,
    );
    return;
  }

  if (message.chat?.type === "private") {
    await sendHtml(env, chatId, `Не знаю такую команду.\n\n${helpText(env)}`, extra);
  }
}

async function transcribe(env, buffer, mime, language, terms) {
  if (!env.AI) throw new BotError("Workers AI не подключён: добавьте binding AI в wrangler.toml");
  const model = env.WHISPER_MODEL || DEFAULT_WHISPER_MODEL;
  const input = {
    audio: toBase64(buffer),
    task: "transcribe",
    vad_filter: String(env.ASR_VAD_FILTER ?? "1") !== "0",
    condition_on_previous_text: false,
  };

  const rawBeam = Number(env.ASR_BEAM_SIZE || 5);
  if (Number.isFinite(rawBeam) && rawBeam >= 1) {
    input.beam_size = Math.min(10, Math.round(rawBeam));
  }

  if (language && language !== "auto") input.language = language;

  const prompt = buildInitialPrompt(env, language, terms);
  if (prompt) input.initial_prompt = prompt;

  const started = Date.now();
  const result = await env.AI.run(model, input);
  const text = typeof result === "string" ? result : result?.text;
  const info = result?.transcription_info || {};
  log(
    `Whisper ${model} ${mime} ${formatSize(buffer.byteLength)}` +
      `${prompt ? " +prompt" : ""} → ${Date.now() - started} мс`,
  );

  return {
    text: cleanTranscript(text),
    language: info.language || (language !== "auto" ? language : ""),
    duration: Number(info.duration) || 0,
    ms: Date.now() - started,
  };
}

function normalizeBullets(raw) {
  let lines = String(raw || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 1 && lines[0].length > 160) {
    lines = lines[0]
      .split(/(?<=[.!?])\s+/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  lines = lines
    .map((line) =>
      line
        .replace(/^[*\-–—•]\s*/, "")
        .replace(/^\d+[.)]\s*/, "")
        .trim(),
    )
    .filter(Boolean);

  if (lines.length > 1) {
    lines = lines.filter((line) => !/:$/.test(line));
  }

  return lines
    .slice(0, 12)
    .map((line) => `• ${line}`)
    .join("\n");
}

async function summarizeText(env, text, terms) {
  if (!env.AI) return null;
  const model = env.SUMMARY_MODEL || DEFAULT_SUMMARY_MODEL;
  const rawPoints = Number(env.SUMMARY_MAX_POINTS || 6);
  const count = Math.min(10, Math.max(3, Number.isFinite(rawPoints) ? Math.round(rawPoints) : 6));
  const input = String(text || "").slice(0, SUMMARY_INPUT_LIMIT).trim();
  if (!input) return null;
  const vocabulary = String(terms || "").trim();

  const started = Date.now();
  const result = await env.AI.run(model, {
    messages: [
      {
        role: "system",
        content:
          "Ты помощник, который выделяет главное из устной речи. Пиши только по-русски, кратко, только пунктами. Ничего не выдумывай.",
      },
      {
        role: "user",
        content: [
          "Расшифровка голосового сообщения:",
          '"""',
          input,
          '"""',
          "",
          `Выдели ${count} самых важных мыслей.`,
          "Правила:",
          "- каждый пункт с новой строки, начиная с «• »;",
          "- одна мысль — одна строка, не длиннее 20 слов;",
          "- сохраняй имена, числа, даты, задачи и решения;",
          "- исправляй очевидные ошибки распознавания, если смысл однозначен;",
          ...(vocabulary
            ? [`- эти имена и термины пиши именно так: ${vocabulary};`]
            : []),
          "- если в тексте мало смысла, верни меньше пунктов;",
          "- без вступления, заголовка и вывода.",
        ].join("\n"),
      },
    ],
    max_tokens: 512,
    temperature: 0.2,
  });

  const raw =
    typeof result === "string"
      ? result
      : result?.response || result?.result?.response || "";
  const points = normalizeBullets(raw);
  log(
    `Summary ${model} → ${Date.now() - started} мс, ${points ? points.split("\n").length : 0} пунктов`,
  );
  return points || null;
}

async function ensureSummary(env, data, terms) {
  const model = env.SUMMARY_MODEL || DEFAULT_SUMMARY_MODEL;
  if (data.summary && data.summaryModel === model) return data.summary;
  try {
    const points = await summarizeText(env, data.text, terms);
    if (points) {
      data.summary = points;
      data.summaryModel = model;
    }
    return points;
  } catch (error) {
    log("Не удалось выделить главное:", error);
    return null;
  }
}

async function sendFullTranscript(env, chatId, data, extra, metaLine, fallback) {
  const lines = [fallback ? "🎙 Полный текст (главное выделить не удалось)" : "🎙 Голосовое → текст"];
  if (metaLine) lines.push(metaLine);
  lines.push("────────────");
  const header = `${lines.join("\n")}\n`;

  const chunks = splitText(data.text, TRANSCRIPT_CHUNK);
  for (let index = 0; index < chunks.length; index += 1) {
    const prefix = index === 0 ? header : "📝 Продолжение\n\n";
    await sendPlain(env, chatId, prefix + chunks[index], index === 0 ? extra : {});
    if (index < chunks.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

async function sendResult(env, chatId, data, extra, fromCache, mode, terms) {
  const meta = [];
  if (data.duration) meta.push(formatDuration(data.duration));
  if (data.language) meta.push(data.language);
  if (fromCache) meta.push("из кэша");
  const metaLine = meta.join(" · ");

  let summary = null;
  if (mode !== "full") summary = await ensureSummary(env, data, terms);

  if (mode === "full" || !summary) {
    await sendFullTranscript(env, chatId, data, extra, metaLine, mode !== "full");
    return;
  }

  const header = ["🎙 Главное из голосового", metaLine, "────────────"]
    .filter(Boolean)
    .join("\n");
  const chunks = splitText(summary, TRANSCRIPT_CHUNK);
  for (let index = 0; index < chunks.length; index += 1) {
    const prefix = index === 0 ? `${header}\n` : "• Продолжение\n\n";
    await sendPlain(env, chatId, prefix + chunks[index], index === 0 ? extra : {});
    if (index < chunks.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  if (mode === "both") {
    await sendPlain(env, chatId, "📝 Полный текст\n────────────");
    const fullChunks = splitText(data.text, TRANSCRIPT_CHUNK);
    for (let index = 0; index < fullChunks.length; index += 1) {
      await sendPlain(env, chatId, fullChunks[index]);
      if (index < fullChunks.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }
}

function friendlyError(error) {
  const message = String(error?.message || error || "неизвестная ошибка");
  if (/quota|neuron|429|rate limit|too many requests/i.test(message)) {
    return "Похоже, дневной лимит Workers AI исчерпан. Попробуйте после 00:00 UTC.";
  }
  if (/too big|20 ?MB|file is too big|слишком больш/i.test(message)) {
    return "Файл слишком большой. Telegram отдаёт ботам файлы только до 20 МБ — пришлите запись короче.";
  }
  if (/Workers AI|binding AI/i.test(message)) {
    return "Workers AI не подключён на стороне воркера. Это ошибка настройки, а не вашего файла.";
  }
  return `Не получилось расшифровать: ${clip(message, 300)}`;
}

async function handleAudio(env, message, audio) {
  const chatId = message.chat.id;
  const userId = message.from.id;
  const extra = replyExtra(message);
  const language = await getLanguage(env, userId);
  const terms = await getTerms(env, userId);
  const maxDuration = Math.max(30, Number(env.MAX_DURATION_SEC || 480));
  const maxBytes = Math.max(1, Number(env.MAX_FILE_MB || 20)) * 1024 * 1024;

  if (audio.size && audio.size > BOT_API_FILE_LIMIT) {
    await sendPlain(
      env,
      chatId,
      `📦 Файл ${formatSize(audio.size)} — больше 20 МБ. Telegram не отдаёт такие файлы ботам, пришлите запись короче.`,
      extra,
    );
    return;
  }

  if (audio.duration && audio.duration > maxDuration) {
    await sendPlain(
      env,
      chatId,
      `⏱ Запись ${formatDuration(audio.duration)} — длиннее лимита ${Math.round(maxDuration / 60)} мин. Пришлите более короткий фрагмент.`,
      extra,
    );
    return;
  }

  const mode = await getMode(env, userId);
  const prompt = buildInitialPrompt(env, language, terms);
  const cacheTtl = Math.max(60, Number(env.CACHE_TTL_SEC || DEFAULT_CACHE_TTL));
  const cacheKey = `tr:${audio.uniqueId}:${language}:${hashText(prompt)}`;
  const cached = await kvGetJson(env, cacheKey);
  if (cached?.text) {
    await sendResult(env, chatId, cached, extra, true, mode, terms);
    if (cached.summary) await kvPutJson(env, cacheKey, cached, cacheTtl);
    return;
  }

  const date = todayKey();
  const estimate = audio.duration || estimateSeconds(audio);
  const userLimit = Math.max(0, Number(env.USER_DAILY_MINUTES || 0)) * 60;
  const globalLimit = Math.max(0, Number(env.GLOBAL_DAILY_MINUTES || 0)) * 60;

  if (userLimit > 0) {
    const used = await getUsedSeconds(env, userId, date);
    if (used + estimate > userLimit) {
      await sendPlain(
        env,
        chatId,
        `📊 На сегодня лимит исчерпан: ${formatMinutes(used)} из ${formatMinutes(userLimit)}. Сброс в 00:00 UTC.`,
        extra,
      );
      return;
    }
  }

  if (globalLimit > 0) {
    const used = await getGlobalSeconds(env, date);
    if (used + estimate > globalLimit) {
      await sendPlain(
        env,
        chatId,
        "🌐 Общий дневной лимит бота исчерпан. Попробуйте после 00:00 UTC.",
        extra,
      );
      return;
    }
  }

  let ackId = null;
  if (String(env.SEND_ACK ?? "1") !== "0") {
    try {
      const ackText = mode === "full" ? "🎧 Расшифровываю…" : "🎧 Слушаю и выделяю главное…";
      const ack = await sendPlain(env, chatId, ackText, extra);
      ackId = ack?.result?.message_id || null;
    } catch (error) {
      log("Не удалось отправить подтверждение:", error);
    }
  }

  try {
    const file = await tgGetFile(env, audio.fileId);
    const size = Number(file.file_size || audio.size || 0);
    if (size > BOT_API_FILE_LIMIT || size > maxBytes) {
      throw new BotError(
        `Файл ${formatSize(size)} больше лимита ${formatSize(Math.min(maxBytes, BOT_API_FILE_LIMIT))}.`,
      );
    }
    if (!file.file_path) throw new BotError("Telegram не вернул путь к файлу.");

    const buffer = await downloadTelegramFile(env, file.file_path);
    if (buffer.byteLength > maxBytes || buffer.byteLength > BOT_API_FILE_LIMIT) {
      throw new BotError(
        `Файл ${formatSize(buffer.byteLength)} больше лимита ${formatSize(Math.min(maxBytes, BOT_API_FILE_LIMIT))}.`,
      );
    }

    const result = await transcribe(env, buffer, audio.mime, language, terms);
    const seconds = Math.round(result.duration || audio.duration || estimate || 0);

    if (seconds > 0) {
      await addUsedSeconds(env, userId, date, seconds);
      await addGlobalSeconds(env, date, seconds);
      await bumpStats(env, userId, seconds);
    }

    if (!result.text) {
      await sendPlain(
        env,
        chatId,
        "🤷 Не разобрал речь: похоже, там тишина, шум или музыка. Попробуйте записать ещё раз.",
        extra,
      );
      return;
    }

    const data = {
      text: result.text,
      language: result.language || (language === "auto" ? "" : language),
      duration: seconds,
    };
    await sendResult(env, chatId, data, extra, false, mode, terms);
    await kvPutJson(env, cacheKey, data, cacheTtl);
  } catch (error) {
    log("Ошибка обработки аудио:", error);
    try {
      await sendPlain(env, chatId, `⚠️ ${friendlyError(error)}`, extra);
    } catch (sendError) {
      log("Не удалось сообщить об ошибке:", sendError);
    }
  } finally {
    if (ackId) {
      try {
        await tgCall(env, "deleteMessage", { chat_id: chatId, message_id: ackId });
      } catch (error) {
        log("Не удалось удалить подтверждение:", error);
      }
    }
  }
}

// ---------- Сайт и API ----------

function jsonResponse(body, status = 200, extra = new Headers()) {
  const headers = extra instanceof Headers ? extra : new Headers(extra);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  return new Response(JSON.stringify(body), { status, headers });
}

function htmlResponse(body, status = 200, extra = new Headers()) {
  const headers = extra instanceof Headers ? extra : new Headers(extra);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  return new Response(body, { status, headers });
}

async function webLimits(env, vid) {
  const date = todayKey();
  const used = Number(await kvGet(env, `web:quota:${vid}:${date}`)) || 0;
  const webLimit = Math.max(0, Number(env.WEB_DAILY_MINUTES || 15)) * 60;
  const globalLimit = Math.max(0, Number(env.GLOBAL_DAILY_MINUTES || 0)) * 60;
  const globalUsed = await getGlobalSeconds(env, date);
  let remaining = null;
  if (webLimit > 0) remaining = webLimit - used;
  if (globalLimit > 0) {
    const globalLeft = globalLimit - globalUsed;
    remaining = remaining == null ? globalLeft : Math.min(remaining, globalLeft);
  }
  return {
    used,
    webLimit,
    globalLimit,
    globalUsed,
    remaining: remaining == null ? null : Math.max(0, Math.round(remaining)),
  };
}

function handleSitePage(request, env) {
  const headers = new Headers();
  if (!visitorFrom(request)) {
    appendCookie(headers, VISITOR_COOKIE, randomHex(), { maxAge: 365 * 24 * 60 * 60 });
  }
  return htmlResponse(sitePage(env), 200, headers);
}

async function handleApiMe(request, env) {
  const headers = new Headers();
  let vid = visitorFrom(request);
  if (!vid) {
    vid = randomHex();
    appendCookie(headers, VISITOR_COOKIE, vid, { maxAge: 365 * 24 * 60 * 60 });
  }
  const limits = await webLimits(env, vid);
  return jsonResponse(
    {
      ok: true,
      remainingSec: limits.remaining,
      limitSec: limits.webLimit,
      usedSec: limits.used,
      unlimited: limits.remaining == null,
    },
    200,
    headers,
  );
}

async function handleTranscribe(request, env) {
  const headers = new Headers();
  let vid = visitorFrom(request);
  if (!vid) {
    vid = randomHex();
    appendCookie(headers, VISITOR_COOKIE, vid, { maxAge: 365 * 24 * 60 * 60 });
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return jsonResponse({ ok: false, error: "Не удалось прочитать файл." }, 400, headers);
  }

  const file = form.get("file");
  if (!file || typeof file === "string" || !file.size) {
    return jsonResponse({ ok: false, error: "Файл не выбран." }, 400, headers);
  }

  const mime = String(file.type || mimeFromName(file.name) || "audio/mpeg");
  if (!mime.startsWith("audio/") && !mimeFromName(file.name)) {
    return jsonResponse(
      { ok: false, error: "Нужен аудиофайл: mp3, m4a, ogg, wav, flac." },
      415,
      headers,
    );
  }
  if (file.size > WEB_MAX_BYTES) {
    return jsonResponse(
      { ok: false, error: `Файл больше ${Math.round(WEB_MAX_BYTES / 1024 / 1024)} МБ.` },
      413,
      headers,
    );
  }

  const maxDuration = Math.max(30, Number(env.MAX_DURATION_SEC || 480));
  const requested = Number(form.get("duration"));
  const estimate =
    Number.isFinite(requested) && requested > 0 && requested <= maxDuration * 2
      ? Math.round(requested)
      : estimateSeconds({ size: file.size, mime });
  if (estimate > maxDuration) {
    return jsonResponse(
      {
        ok: false,
        error: `Запись длиннее ${Math.round(maxDuration / 60)} мин. Пришлите более короткий фрагмент.`,
      },
      413,
      headers,
    );
  }

  const mode = normalizeMode(form.get("mode")) || "summary";
  const language = normalizeLanguage(form.get("language")) || normalizeLanguage(env.DEFAULT_LANGUAGE) || "ru";

  try {
    const buffer = await file.arrayBuffer();
    const prompt = buildInitialPrompt(env, language, "");
    const cacheTtl = Math.max(60, Number(env.CACHE_TTL_SEC || DEFAULT_CACHE_TTL));
    const cacheKey = `tr:web:${await sha256Hex(buffer)}:${language}:${hashText(prompt)}`;
    const cached = await kvGetJson(env, cacheKey);
    if (cached?.text && (mode === "full" || cached.summary)) {
      const limits = await webLimits(env, vid);
      return jsonResponse(
        {
          ok: true,
          text: cached.text,
          summary: cached.summary || "",
          language: cached.language || language,
          duration: cached.duration || estimate,
          remainingSec: limits.remaining,
          cached: true,
        },
        200,
        headers,
      );
    }

    const limits = await webLimits(env, vid);
    if (limits.webLimit > 0 && limits.used + estimate > limits.webLimit) {
      return jsonResponse(
        {
          ok: false,
          error: `На сегодня лимит исчерпан: ${formatMinutes(limits.used)} из ${formatMinutes(limits.webLimit)}. Сброс в 00:00 UTC.`,
          remainingSec: 0,
        },
        429,
        headers,
      );
    }
    if (limits.globalLimit > 0 && limits.globalUsed + estimate > limits.globalLimit) {
      return jsonResponse(
        {
          ok: false,
          error: "Общий дневной лимит сервиса исчерпан. Попробуйте после 00:00 UTC.",
          remainingSec: 0,
        },
        429,
        headers,
      );
    }

    const result = await transcribe(env, buffer, mime, language, "");
    const seconds = Math.round(result.duration || estimate || 0);
    if (!result.text) {
      return jsonResponse(
        {
          ok: false,
          error: "Не разобрал речь: похоже, там тишина, шум или музыка. Попробуйте ещё раз.",
        },
        422,
        headers,
      );
    }

    let summary = "";
    if (mode !== "full") {
      try {
        summary = (await summarizeText(env, result.text, "")) || "";
      } catch (error) {
        log("Сайт: не удалось выделить главное:", error);
      }
    }

    if (seconds > 0) {
      const date = todayKey();
      await kvPut(env, `web:quota:${vid}:${date}`, String(limits.used + seconds), {
        expirationTtl: ttlUntilMidnight(),
      });
      await addGlobalSeconds(env, date, seconds);
      const stats = (await kvGetJson(env, `web:stats:${vid}`)) || { seconds: 0, count: 0 };
      stats.seconds = (Number(stats.seconds) || 0) + seconds;
      stats.count = (Number(stats.count) || 0) + 1;
      stats.last = new Date().toISOString();
      await kvPutJson(env, `web:stats:${vid}`, stats);
    }

    await kvPutJson(
      env,
      cacheKey,
      {
        text: result.text,
        summary,
        language: result.language || language,
        duration: seconds,
      },
      cacheTtl,
    );

    const after = await webLimits(env, vid);
    return jsonResponse(
      {
        ok: true,
        text: result.text,
        summary,
        language: result.language || language,
        duration: seconds,
        remainingSec: after.remaining,
        cached: false,
      },
      200,
      headers,
    );
  } catch (error) {
    log("Сайт: ошибка обработки:", error);
    return jsonResponse({ ok: false, error: friendlyError(error) }, 500, headers);
  }
}

// ---------- Админка ----------

async function adminToken(env) {
  if (!env.ADMIN_PASSWORD) return "";
  return hmacHex(env.ADMIN_PASSWORD, "admin-v1");
}

async function isAdmin(request, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const value = getCookie(request, ADMIN_COOKIE);
  if (!value) return false;
  return safeEqual(value, await adminToken(env));
}

async function handleAdminLogin(request, env) {
  if (!env.ADMIN_PASSWORD) {
    return htmlResponse(loginPage(env, "Пароль админки не задан."), 403);
  }
  let password = "";
  try {
    const form = await request.formData();
    password = String(form.get("password") || "");
  } catch {
    password = "";
  }
  if (!safeEqual(password, String(env.ADMIN_PASSWORD))) {
    return htmlResponse(loginPage(env, "Неверный пароль."), 401);
  }
  const headers = new Headers({ Location: "/admin" });
  appendCookie(headers, ADMIN_COOKIE, await adminToken(env), {
    path: "/admin",
    sameSite: "Strict",
    maxAge: 7 * 24 * 60 * 60,
  });
  return new Response(null, { status: 303, headers });
}

function handleAdminLogout() {
  const headers = new Headers({ Location: "/admin" });
  appendCookie(headers, ADMIN_COOKIE, "", {
    path: "/admin",
    sameSite: "Strict",
    maxAge: 0,
  });
  return new Response(null, { status: 303, headers });
}

async function handleAdminPage(request, env) {
  if (!(await isAdmin(request, env))) {
    return htmlResponse(loginPage(env));
  }
  try {
    const data = await loadAdminData(env);
    return htmlResponse(adminPage(env, data));
  } catch (error) {
    log("Админка: ошибка:", error);
    return htmlResponse(loginPage(env, `Не удалось загрузить данные: ${friendlyError(error)}`), 500);
  }
}

// Нажатие кнопки в меню: выполняем ту же команду, что написана в callback_data.
async function handleCallbackQuery(env, callback) {
  const chat = callback.message?.chat;
  if (!chat?.id) return;

  await tgCall(env, "answerCallbackQuery", { callback_query_id: callback.id }).catch((error) =>
    log("answerCallbackQuery:", error),
  );

  const data = String(callback.data || "").trim();
  if (!data.startsWith("/")) return;

  await handleCommand(
    env,
    { chat, from: callback.from, message_id: callback.message?.message_id },
    data,
  );
}

async function processUpdate(env, update) {
  if (!update || typeof update !== "object") return;
  if (await alreadyProcessed(env, update.update_id)) return;

  // Меню и вебхук должны быть настроены до первого ответа пользователю.
  await ensureBotConfig(env);

  const callback = update.callback_query;
  if (callback) {
    await handleCallbackQuery(env, callback);
    return;
  }

  const message = update.message;
  if (!message) return;

  const from = message.from;
  if (!from || from.is_bot) return;
  if (!message.chat?.id) return;

  const text = typeof message.text === "string" ? message.text.trim() : "";
  if (text.startsWith("/")) {
    await handleCommand(env, message, text);
    return;
  }

  const unsupported = unsupportedMedia(message);
  if (unsupported) {
    await sendPlain(
      env,
      message.chat.id,
      `Пока не умею расшифровывать ${unsupported}. Пришлите голосовое сообщение или аудиофайл.`,
      replyExtra(message),
    );
    return;
  }

  const audio = pickAudio(message);
  if (!audio) {
    if (message.chat.type === "private") {
      if (message.document) {
        await sendPlain(
          env,
          message.chat.id,
          "Это не аудиофайл. Пришлите голосовое сообщение или файл в формате mp3, m4a, ogg, wav.",
          replyExtra(message),
        );
      } else {
        await sendHtml(env, message.chat.id, helpText(env), replyExtra(message));
      }
    }
    return;
  }

  await handleAudio(env, message, audio);
}

function codePage(source) {
  const text = String(source || "");
  const lines = text.split("\n").length;
  const kb = (new TextEncoder().encode(text).byteLength / 1024).toFixed(1);
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>tg-voice-digest — исходный код</title>
<style>
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; background: #0d1117; color: #e6edf3; font: 15px/1.5 -apple-system, "Segoe UI", Roboto, sans-serif; }
header { padding: 28px 24px 18px; border-bottom: 1px solid #21262d; background: linear-gradient(180deg, #161b22, #0d1117); }
h1 { margin: 0 0 6px; font-size: 22px; }
p { margin: 0; color: #8b949e; }
nav { margin-top: 16px; display: flex; gap: 10px; flex-wrap: wrap; }
a, button { display: inline-block; padding: 8px 14px; border: 0; border-radius: 8px; text-decoration: none; font: inherit; font-weight: 600; font-size: 14px; cursor: pointer; }
a.primary { background: #238636; color: #fff; }
button.ghost { background: #21262d; color: #e6edf3; }
main { padding: 20px 24px 60px; }
pre { margin: 0; padding: 18px; background: #0b0f14; border: 1px solid #21262d; border-radius: 12px; overflow-x: auto; }
code { font: 13px/1.55 ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; white-space: pre; }
</style>
</head>
<body>
<header>
  <h1>Голос → главное · код воркера</h1>
  <p>Исходный код воркера · ${lines} строк · ${kb} КБ · Cloudflare Workers</p>
  <nav>
    <a class="primary" href="/code.js" download="tg-voice-digest.js">Скачать .js</a>
    <button class="ghost" id="copy" type="button">Скопировать</button>
    <a class="ghost" href="https://github.com/darkgold200/bot" target="_blank" rel="noopener">GitHub</a>
  </nav>
  <p style="margin-top:12px;font-size:12.5px">Сайт и админка — в <code>src/site.js</code> и <code>src/admin.js</code> репозитория.</p>
</header>
<main><pre><code>${escapeHtml(text)}</code></pre></main>
<script>
document.getElementById("copy").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  try {
    await navigator.clipboard.writeText(document.querySelector("code").textContent);
    button.textContent = "Скопировано";
    setTimeout(() => { button.textContent = "Скопировать"; }, 1500);
  } catch (error) {
    button.textContent = "Не удалось";
    setTimeout(() => { button.textContent = "Скопировать"; }, 1500);
  }
});
</script>
</body>
</html>`;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return new Response(
        JSON.stringify({
          ok: true,
          bot: "tg-voice-digest",
          site: true,
          admin: Boolean(env.ADMIN_PASSWORD),
          ai: Boolean(env.AI),
          kv: Boolean(env.VOICE_KV),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (request.method === "GET" && url.pathname === "/") {
      return handleSitePage(request, env);
    }

    if (request.method === "GET" && url.pathname === "/api/me") {
      return handleApiMe(request, env);
    }

    if (request.method === "POST" && url.pathname === "/api/transcribe") {
      return handleTranscribe(request, env);
    }

    if (url.pathname === "/admin") {
      if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
      return handleAdminPage(request, env);
    }

    if (url.pathname === "/admin/login" && request.method === "POST") {
      return handleAdminLogin(request, env);
    }

    if (url.pathname === "/admin/logout") {
      return handleAdminLogout();
    }

    if (request.method === "GET" && url.pathname === "/code") {
      return new Response(codePage(botCode), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    if (request.method === "GET" && url.pathname === "/code.js") {
      return new Response(botCode, {
        status: 200,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "content-disposition": 'inline; filename="tg-voice-digest.js"',
        },
      });
    }

    // Служебный эндпоинт: только регистрирует меню команд (без переустановки вебхука).
    if (url.pathname === "/admin/menu") {
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405 });
      }
      const adminSecret = request.headers.get("X-Admin-Secret") || "";
      if (!env.TELEGRAM_WEBHOOK_SECRET || !safeEqual(adminSecret, env.TELEGRAM_WEBHOOK_SECRET)) {
        return new Response("Forbidden", { status: 403 });
      }
      try {
        await tgCall(env, "setMyCommands", { commands: BOT_COMMANDS });
        const info = await tgCall(env, "getMyCommands", {});
        botConfigured = true;
        return new Response(
          JSON.stringify({ ok: true, commands: info.result || BOT_COMMANDS }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      } catch (error) {
        return new Response(
          JSON.stringify({ ok: false, error: String(error?.message || error) }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }
    }

    // Служебный эндпоинт: вызывает getMe и setWebhook из сети Cloudflare.
    // Нужен, когда с машины разработчика api.telegram.org недоступен.
    // Защищён тем же секретом, что и вебхук.
    if (url.pathname === "/admin/setup") {
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405 });
      }
      const adminSecret = request.headers.get("X-Admin-Secret") || "";
      if (!env.TELEGRAM_WEBHOOK_SECRET || !safeEqual(adminSecret, env.TELEGRAM_WEBHOOK_SECRET)) {
        return new Response("Forbidden", { status: 403 });
      }
      try {
        const me = await tgCall(env, "getMe", {});
        await tgCall(env, "setWebhook", {
          url: `${url.origin}/webhook`,
          secret_token: env.TELEGRAM_WEBHOOK_SECRET,
          allowed_updates: ["message", "callback_query"],
          drop_pending_updates: true,
        });
        await tgCall(env, "setMyCommands", { commands: BOT_COMMANDS });
        botConfigured = true;
        const info = await tgCall(env, "getWebhookInfo", {});
        const bot = me.result || {};
        return new Response(
          JSON.stringify({
            ok: true,
            bot: { id: bot.id, username: bot.username, name: bot.first_name },
            webhook: info.result || null,
            commands: BOT_COMMANDS,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      } catch (error) {
        return new Response(
          JSON.stringify({ ok: false, error: String(error?.message || error) }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }
    }

    if (url.pathname !== "/webhook") {
      return new Response("Not found", { status: 404 });
    }
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    if (env.TELEGRAM_WEBHOOK_SECRET) {
      const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
      if (!safeEqual(secret, env.TELEGRAM_WEBHOOK_SECRET)) {
        return new Response("Forbidden", { status: 403 });
      }
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Bad request", { status: 400 });
    }

    // Telegram ждёт ответ быстро. Расшифровка идёт в фоне.
    // У waitUntil есть лимит ~30 секунд после ответа — см. README.
    ctx.waitUntil(processUpdate(env, update).catch((error) => log("processUpdate:", error)));
    return new Response("ok", { status: 200 });
  },
};
