// Админ-панель: использование бота, сайта и аккаунта Cloudflare.
// Данные Cloudflare берутся через GraphQL Analytics API (нужен токен).

const FREE_NEURONS_PER_DAY = 10000;

function esc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function todayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function formatMinutes(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.round((total % 3600) / 60);
  if (h > 0) return `${h} ч ${m} мин`;
  if (m > 0) return `${m} мин`;
  return `${total} с`;
}

function formatNumber(value) {
  return new Intl.NumberFormat("ru-RU").format(Math.round(Number(value) || 0));
}

function percent(used, limit) {
  if (!limit || limit <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((used / limit) * 100)));
}

async function kvListAll(env, prefix, max = 5000) {
  if (!env.VOICE_KV) return [];
  const names = [];
  let cursor;
  try {
    do {
      const page = await env.VOICE_KV.list({ prefix, cursor, limit: 1000 });
      for (const key of page.keys || []) names.push(key.name);
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor && names.length < max);
  } catch {
    return names;
  }
  return names;
}

async function kvJson(env, key) {
  if (!env.VOICE_KV) return null;
  const raw = await env.VOICE_KV.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function kvText(env, key) {
  if (!env.VOICE_KV) return null;
  return env.VOICE_KV.get(key);
}

async function cfGraphql(env, query, variables) {
  const token = env.CLOUDFLARE_API_TOKEN;
  if (!token) throw new Error("CLOUDFLARE_API_TOKEN не задан");
  const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(9000),
  });
  const body = await response.json().catch(() => ({}));
  if (body.errors && body.errors.length) {
    throw new Error(body.errors[0].message || "ошибка GraphQL");
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const accounts = body.data?.viewer?.accounts;
  return accounts && accounts[0] ? accounts[0] : {};
}

function sumRows(rows, field) {
  return (rows || []).reduce((total, row) => total + (Number(row.sum?.[field]) || 0), 0);
}

async function loadCloudflare(env) {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const scriptName = env.WORKER_NAME || "tg-voice-digest";
  if (!env.CLOUDFLARE_API_TOKEN || !accountId) {
    return { configured: false, error: "" };
  }

  const now = Date.now();
  const start24 = new Date(now - 24 * 3600 * 1000).toISOString();
  const start7 = new Date(now - 7 * 24 * 3600 * 1000).toISOString();
  const startToday = `${todayKey()}T00:00:00.000Z`;
  const end = new Date(now).toISOString();
  const accountTag = accountId;

  const workersQuery = `query($accountTag:String!,$start:Time,$end:Time,$script:String!){
    viewer{ accounts(filter:{accountTag:$accountTag}){
      workersInvocationsAdaptive(limit:10000, filter:{datetime_geq:$start, datetime_leq:$end, scriptName:$script}){
        sum{ requests errors subrequests cpuTimeUs }
        quantiles{ cpuTimeP50 cpuTimeP99 }
      }
    }}
  }`;

  const aiQuery = `query($accountTag:String!,$start:Time,$end:Time){
    viewer{ accounts(filter:{accountTag:$accountTag}){
      aiInferenceAdaptive(limit:2000, filter:{datetime_geq:$start, datetime_leq:$end}){
        modelId neurons audioSeconds inputTokens outputTokens
      }
    }}
  }`;

  const kvQuery = `query($accountTag:String!,$start:Time,$end:Time,$ns:String!){
    viewer{ accounts(filter:{accountTag:$accountTag}){
      kvOperationsAdaptiveGroups(limit:1000, filter:{datetime_geq:$start, datetime_leq:$end, namespaceId:$ns}){
        sum{ requests }
        dimensions{ actionType }
      }
    }}
  }`;

  const [w24, w7, aiToday, ai7, kv24] = await Promise.allSettled([
    cfGraphql(env, workersQuery, { accountTag, start: start24, end, script: scriptName }),
    cfGraphql(env, workersQuery, { accountTag, start: start7, end, script: scriptName }),
    cfGraphql(env, aiQuery, { accountTag, start: startToday, end }),
    cfGraphql(env, aiQuery, { accountTag, start: start7, end }),
    env.KV_NAMESPACE_ID
      ? cfGraphql(env, kvQuery, { accountTag, start: start24, end, ns: env.KV_NAMESPACE_ID })
      : Promise.resolve({}),
  ]);

  const unwrap = (result, field) => (result.status === "fulfilled" ? result.value[field] || [] : []);
  const errors = [];
  for (const [name, result] of [
    ["Worker (24 ч)", w24],
    ["Worker (7 дн)", w7],
    ["AI (сегодня)", aiToday],
    ["AI (7 дн)", ai7],
    ["KV (24 ч)", kv24],
  ]) {
    if (result.status === "rejected") errors.push(`${name}: ${result.reason?.message || result.reason}`);
  }

  const workerStats = (rows) => {
    let requests = 0;
    let errorsCount = 0;
    let subrequests = 0;
    let cpuTimeUs = 0;
    let p50 = 0;
    let p99 = 0;
    for (const row of rows || []) {
      requests += Number(row.sum?.requests) || 0;
      errorsCount += Number(row.sum?.errors) || 0;
      subrequests += Number(row.sum?.subrequests) || 0;
      cpuTimeUs += Number(row.sum?.cpuTimeUs) || 0;
      p50 = Math.max(p50, Number(row.quantiles?.cpuTimeP50) || 0);
      p99 = Math.max(p99, Number(row.quantiles?.cpuTimeP99) || 0);
    }
    return { requests, errors: errorsCount, subrequests, cpuTimeMs: cpuTimeUs / 1000, p50, p99 };
  };

  const aiStats = (rows) => {
    const byModel = new Map();
    let neurons = 0;
    let audioSeconds = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    for (const row of rows || []) {
      const model = row.modelId || "другая";
      const item = byModel.get(model) || { calls: 0, neurons: 0, audioSeconds: 0 };
      item.calls += 1;
      item.neurons += Number(row.neurons) || 0;
      item.audioSeconds += Number(row.audioSeconds) || 0;
      byModel.set(model, item);
      neurons += Number(row.neurons) || 0;
      audioSeconds += Number(row.audioSeconds) || 0;
      inputTokens += Number(row.inputTokens) || 0;
      outputTokens += Number(row.outputTokens) || 0;
    }
    return {
      neurons,
      audioSeconds,
      inputTokens,
      outputTokens,
      models: [...byModel.entries()].map(([model, item]) => ({ model, ...item })),
    };
  };

  const kvStats = (rows) => {
    const byAction = {};
    for (const row of rows || []) {
      const action = row.dimensions?.actionType || "other";
      byAction[action] = (byAction[action] || 0) + (Number(row.sum?.requests) || 0);
    }
    return byAction;
  };

  return {
    configured: true,
    error: errors.join("; "),
    workers24: workerStats(unwrap(w24, "workersInvocationsAdaptive")),
    workers7: workerStats(unwrap(w7, "workersInvocationsAdaptive")),
    aiToday: aiStats(unwrap(aiToday, "aiInferenceAdaptive")),
    ai7: aiStats(unwrap(ai7, "aiInferenceAdaptive")),
    kv24: kvStats(unwrap(kv24, "kvOperationsAdaptiveGroups")),
  };
}

async function loadUsers(env) {
  const today = todayKey();
  const [tgQuota, webQuota, tgStats, webStats, modes, langs, terms] = await Promise.all([
    kvListAll(env, "quota:"),
    kvListAll(env, "web:quota:"),
    kvListAll(env, "stats:"),
    kvListAll(env, "web:stats:"),
    kvListAll(env, "mode:"),
    kvListAll(env, "lang:"),
    kvListAll(env, "terms:"),
  ]);

  const users = new Map();
  const ensure = (kind, id) => {
    const key = `${kind}:${id}`;
    if (!users.has(key)) {
      users.set(key, { kind, id, todaySec: 0, totalSec: 0, count: 0, mode: "", lang: "", terms: "" });
    }
    return users.get(key);
  };

  for (const key of tgQuota) {
    const [, id, date] = key.split(":");
    if (date !== today || !id) continue;
    ensure("tg", id);
  }
  for (const key of webQuota) {
    const [, , id, date] = key.split(":");
    if (date !== today || !id) continue;
    ensure("web", id);
  }
  for (const key of tgStats) {
    const id = key.slice("stats:".length);
    if (!id || id.includes(":")) continue;
    ensure("tg", id);
  }
  for (const key of webStats) {
    const id = key.slice("web:stats:".length);
    if (!id) continue;
    ensure("web", id);
  }

  const keysToday = new Map();
  const kvRead = async (key) => env.VOICE_KV && env.VOICE_KV.get(key);
  const values = await Promise.all([
    ...tgQuota.map((key) => kvRead(key)),
    ...webQuota.map((key) => kvRead(key)),
    ...tgStats.map((key) => kvJson(env, key)),
    ...webStats.map((key) => kvJson(env, key)),
    ...modes.map((key) => kvText(env, key)),
    ...langs.map((key) => kvText(env, key)),
    ...terms.map((key) => kvText(env, key)),
  ]);

  let index = 0;
  for (const key of tgQuota) {
    const [, id, date] = key.split(":");
    const value = Number(values[index++]) || 0;
    if (date === today && id) ensure("tg", id).todaySec = value;
  }
  for (const key of webQuota) {
    const [, , id, date] = key.split(":");
    const value = Number(values[index++]) || 0;
    if (date === today && id) ensure("web", id).todaySec = value;
  }
  for (const key of tgStats) {
    const id = key.slice("stats:".length);
    const value = values[index++] || {};
    if (id && !id.includes(":")) {
      const user = ensure("tg", id);
      user.totalSec = Number(value.seconds) || 0;
      user.count = Number(value.count) || 0;
    }
  }
  for (const key of webStats) {
    const id = key.slice("web:stats:".length);
    const value = values[index++] || {};
    if (id) {
      const user = ensure("web", id);
      user.totalSec = Number(value.seconds) || 0;
      user.count = Number(value.count) || 0;
    }
  }
  for (const key of modes) {
    const value = values[index++];
    const id = key.slice("mode:".length);
    if (id && !id.includes(":") && value) ensure("tg", id).mode = value;
  }
  for (const key of langs) {
    const value = values[index++];
    const id = key.slice("lang:".length);
    if (id && !id.includes(":") && value) ensure("tg", id).lang = value;
  }
  for (const key of terms) {
    const value = values[index++];
    const id = key.slice("terms:".length);
    if (id && !id.includes(":") && value) ensure("tg", id).terms = value;
  }

  return [...users.values()].sort((a, b) => b.todaySec - a.todaySec || b.totalSec - a.totalSec);
}

export async function loadAdminData(env) {
  const today = todayKey();
  const globalLimitSec = Math.max(0, Number(env.GLOBAL_DAILY_MINUTES || 0)) * 60;
  const globalUsedSec = Number(await kvText(env, `budget:${today}`)) || 0;
  const webLimitSec = Math.max(0, Number(env.WEB_DAILY_MINUTES || 15)) * 60;
  const users = await loadUsers(env);
  const allKeys = await kvListAll(env, "");
  const cf = await loadCloudflare(env);

  return {
    today,
    global: {
      limitSec: globalLimitSec,
      usedSec: globalUsedSec,
      leftSec: globalLimitSec > 0 ? Math.max(0, globalLimitSec - globalUsedSec) : 0,
    },
    webLimitSec,
    users,
    visitorsToday: users.filter((user) => user.kind === "web" && user.todaySec > 0).length,
    tgToday: users.filter((user) => user.kind === "tg" && user.todaySec > 0).length,
    keysTotal: allKeys.length,
    keysCapped: allKeys.length >= 5000,
    cf,
  };
}

function statusRows(env) {
  const items = [
    ["Workers AI", Boolean(env.AI)],
    ["KV VOICE_KV", Boolean(env.VOICE_KV)],
    ["Токен Telegram", Boolean(env.TELEGRAM_BOT_TOKEN)],
    ["Секрет вебхука", Boolean(env.TELEGRAM_WEBHOOK_SECRET)],
    ["Пароль админки", Boolean(env.ADMIN_PASSWORD)],
    ["Токен аналитики", Boolean(env.CLOUDFLARE_API_TOKEN)],
  ];
  return items
    .map(
      ([name, ok]) =>
        `<span class="pill ${ok ? "ok" : "bad"}">${ok ? "✓" : "×"} ${esc(name)}</span>`,
    )
    .join("");
}

export function loginPage(env, error = "") {
  const configured = Boolean(env.ADMIN_PASSWORD);
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Админка · Голос → главное</title>
<style>
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px;
  background: radial-gradient(700px 400px at 20% 0%, rgba(108,140,255,.18), transparent 60%), #080b12;
  color: #e9effc; font: 16px/1.5 -apple-system, "Segoe UI", Roboto, sans-serif; }
.card { width: 100%; max-width: 380px; background: #101827; border: 1px solid #1f2b40; border-radius: 18px; padding: 26px; box-shadow: 0 24px 60px rgba(0,0,0,.45); }
h1 { margin: 0 0 4px; font-size: 20px; }
p { margin: 0 0 18px; color: #93a4c3; font-size: 14px; }
label { display: block; font-size: 13px; color: #93a4c3; margin-bottom: 6px; }
input { width: 100%; padding: 12px 14px; border-radius: 11px; border: 1px solid #26354f; background: #0b1220; color: #e9effc; font: inherit; }
input:focus { outline: none; border-color: #6c8cff; }
button { width: 100%; margin-top: 16px; padding: 12px; border: 0; border-radius: 11px; font: inherit; font-weight: 600; color: #fff; cursor: pointer;
  background: linear-gradient(135deg, #6c8cff, #a855f7); }
.error { margin: 0 0 14px; padding: 10px 12px; border-radius: 10px; background: #2a1219; border: 1px solid #5b2330; color: #ffc0c8; font-size: 13.5px; }
.hint { margin-top: 16px; font-size: 12.5px; color: #6f7f9d; }
a { color: #6c8cff; }
</style>
</head>
<body>
<form class="card" method="post" action="/admin/login">
  <h1>Админка</h1>
  <p>Использование бота, сайта и Cloudflare.</p>
  ${error ? `<div class="error">${esc(error)}</div>` : ""}
  ${
    configured
      ? `<label for="password">Пароль</label>
  <input id="password" name="password" type="password" autocomplete="current-password" autofocus required>
  <button type="submit">Войти</button>`
      : `<div class="error">Пароль не задан. Выполните: <code>wrangler secret put ADMIN_PASSWORD</code></div>`
  }
  <p class="hint"><a href="/">← на сайт</a></p>
</form>
</body>
</html>`;
}

export function adminPage(env, data) {
  const cf = data.cf || {};
  const workers24 = cf.workers24 || {};
  const workers7 = cf.workers7 || {};
  const aiToday = cf.aiToday || { neurons: 0, models: [] };
  const ai7 = cf.ai7 || { neurons: 0, models: [] };
  const kv = cf.kv24 || {};

  const globalBar = percent(data.global.usedSec, data.global.limitSec);
  const neuronBar = percent(aiToday.neurons || 0, FREE_NEURONS_PER_DAY);

  const userRows = data.users.length
    ? data.users
        .slice(0, 200)
        .map((user) => {
          const who =
            user.kind === "tg"
              ? `<span class="badge tg">TG</span> <code>${esc(user.id)}</code>`
              : `<span class="badge web">WEB</span> <code>${esc(String(user.id).slice(0, 10))}…</code>`;
          const left =
            data.webLimitSec > 0
              ? formatMinutes(Math.max(0, data.webLimitSec - user.todaySec))
              : "∞";
          return `<tr>
            <td>${who}</td>
            <td class="num">${user.todaySec ? formatMinutes(user.todaySec) : "—"}</td>
            <td class="num">${user.kind === "web" ? left : "—"}</td>
            <td class="num">${user.totalSec ? formatMinutes(user.totalSec) : "—"}</td>
            <td class="num">${user.count || "—"}</td>
            <td>${esc(user.mode || "—")}</td>
            <td>${esc(user.lang || "—")}</td>
            <td class="terms">${esc((user.terms || "").slice(0, 40)) || "—"}</td>
          </tr>`;
        })
        .join("")
    : `<tr><td colspan="8" class="empty">Пока нет данных. Отправьте боту голосовое или загрузите файл на сайте.</td></tr>`;

  const modelRows = (ai7.models || [])
    .map(
      (item) => `<tr>
        <td><code>${esc(item.model)}</code></td>
        <td class="num">${formatNumber(item.calls)}</td>
        <td class="num">${formatNumber(item.neurons)}</td>
        <td class="num">${formatMinutes(item.audioSeconds)}</td>
      </tr>`,
    )
    .join("");

  const tokenHint = cf.configured
    ? ""
    : `<div class="callout">
        <b>Аналитика Cloudflare не подключена.</b>
        <p>Создайте токен только на чтение и сохраните его как секрет — после этого здесь появятся
        запросы, ошибки, CPU, нейроны Workers AI и операции KV.</p>
        <ol>
          <li><a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener">Cloudflare → My Profile → API Tokens</a> → <b>Create Token</b> → <b>Custom token</b>.</li>
          <li>Permissions: <code>Account · Account Analytics · Read</code>.</li>
          <li>Account Resources: ваш аккаунт. Создать и скопировать токен.</li>
          <li>Запустить на ПК: <code>worker\\setup-cf-analytics.cmd</code> (вставит токен и сохранит секрет).</li>
        </ol>
      </div>`;

  const cfError = cf.error
    ? `<div class="callout warn"><b>Часть метрик недоступна.</b><p>${esc(cf.error)}</p></div>`
    : "";

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Админка · Голос → главное</title>
<style>
:root { color-scheme: dark; --bg:#080b12; --panel:#101827; --panel2:#0b1220; --line:#1f2b40; --text:#e9effc; --muted:#93a4c3; --accent:#6c8cff; --ok:#34d399; --bad:#f87171; --warn:#fbbf24; }
* { box-sizing: border-box; }
body { margin:0; background: radial-gradient(900px 500px at 10% -10%, rgba(108,140,255,.16), transparent 60%), var(--bg); color:var(--text); font:15px/1.55 -apple-system,"Segoe UI",Roboto,sans-serif; }
.wrap { max-width: 1100px; margin: 0 auto; padding: 26px 20px 60px; }
header { display:flex; align-items:center; gap:14px; margin-bottom:22px; flex-wrap:wrap; }
h1 { margin:0; font-size:21px; }
.sub { margin:2px 0 0; color:var(--muted); font-size:13px; }
.spacer { flex:1; }
a { color:var(--accent); text-decoration:none; }
a:hover { text-decoration:underline; }
.btn { border:1px solid var(--line); background:#131c2e; color:var(--text); border-radius:10px; padding:9px 14px; font:inherit; font-size:13.5px; cursor:pointer; }
.btn:hover { border-color:#35507a; }
.grid { display:grid; grid-template-columns: repeat(4, 1fr); gap:12px; }
.kpi { background:var(--panel); border:1px solid var(--line); border-radius:15px; padding:16px; }
.kpi .label { color:var(--muted); font-size:12.5px; }
.kpi .value { margin-top:6px; font-size:23px; font-weight:650; letter-spacing:-.02em; }
.kpi .note { margin-top:4px; color:var(--muted); font-size:12px; }
.bar { height:7px; border-radius:999px; background:#172033; overflow:hidden; margin-top:10px; }
.bar > i { display:block; height:100%; background:linear-gradient(90deg,var(--accent),#a855f7); }
.section { margin-top:22px; background:var(--panel); border:1px solid var(--line); border-radius:16px; padding:18px; }
.section h2 { margin:0 0 14px; font-size:15.5px; display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
.section h2 .tag { font-weight:400; color:var(--muted); font-size:12.5px; }
table { width:100%; border-collapse:collapse; font-size:13.5px; }
th, td { text-align:left; padding:9px 8px; border-bottom:1px solid #182234; vertical-align:top; }
th { color:var(--muted); font-weight:500; font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
tr:last-child td { border-bottom:0; }
td.num { white-space:nowrap; font-variant-numeric: tabular-nums; }
td.terms { color:var(--muted); max-width:220px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
code { font-family:ui-monospace,Consolas,monospace; font-size:12.5px; color:#c9d6ee; }
.badge { display:inline-block; font-size:10.5px; font-weight:700; border-radius:6px; padding:2px 6px; margin-right:5px; vertical-align:1px; }
.badge.tg { background:#173b52; color:#7dd3fc; }
.badge.web { background:#2a2140; color:#c4b5fd; }
.empty { color:var(--muted); text-align:center; padding:18px 8px; }
.pill { display:inline-flex; gap:6px; align-items:center; border:1px solid var(--line); border-radius:999px; padding:5px 10px; font-size:12.5px; color:var(--muted); margin:0 6px 6px 0; }
.pill.ok { color:#a7f3d0; border-color:#1d4d3d; background:#0f2a22; }
.pill.bad { color:#fecaca; border-color:#5b2330; background:#2a1219; }
.callout { margin-top:14px; background:var(--panel2); border:1px solid var(--line); border-radius:13px; padding:14px 16px; font-size:13.5px; }
.callout.warn { border-color:#5b4a1d; background:#241d0f; color:#fde68a; }
.callout p { margin:8px 0; color:var(--muted); }
.callout ol { margin:10px 0 0 18px; padding:0; color:var(--muted); }
.callout li { margin:5px 0; }
.hint { color:var(--muted); font-size:12.5px; margin-top:10px; }
@media (max-width: 860px) { .grid { grid-template-columns: repeat(2, 1fr); } }
@media (max-width: 520px) { .grid { grid-template-columns: 1fr; } td.terms { display:none; } th:nth-child(8) { display:none; } }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>Админка</h1>
      <p class="sub">${esc(data.today)} · обновлено ${esc(new Date().toISOString().slice(11, 19))} UTC</p>
    </div>
    <div class="spacer"></div>
    <button class="btn" onclick="location.reload()">Обновить</button>
    <a class="btn" href="/">На сайт</a>
    <a class="btn" href="/admin/logout">Выйти</a>
  </header>

  <div class="grid">
    <div class="kpi">
      <div class="label">Общий лимит сегодня</div>
      <div class="value">${data.global.limitSec > 0 ? formatMinutes(data.global.leftSec) : "∞"}</div>
      <div class="note">осталось · использовано ${formatMinutes(data.global.usedSec)} из ${data.global.limitSec > 0 ? formatMinutes(data.global.limitSec) : "∞"}</div>
      <div class="bar"><i style="width:${globalBar}%"></i></div>
    </div>
    <div class="kpi">
      <div class="label">Запросы к Worker · 24 ч</div>
      <div class="value">${cf.configured ? formatNumber(workers24.requests) : "—"}</div>
      <div class="note">${cf.configured ? `ошибок ${formatNumber(workers24.errors)} · subrequests ${formatNumber(workers24.subrequests)}` : "нужен токен аналитики"}</div>
    </div>
    <div class="kpi">
      <div class="label">Нейроны Workers AI · сегодня</div>
      <div class="value">${cf.configured ? formatNumber(aiToday.neurons) : "—"}</div>
      <div class="note">${cf.configured ? `из ${formatNumber(FREE_NEURONS_PER_DAY)} бесплатных` : "нужен токен аналитики"}</div>
      <div class="bar"><i style="width:${neuronBar}%"></i></div>
    </div>
    <div class="kpi">
      <div class="label">Пользователи сегодня</div>
      <div class="value">${data.visitorsToday + data.tgToday}</div>
      <div class="note">сайт ${data.visitorsToday} · телеграм ${data.tgToday}</div>
    </div>
  </div>

  ${tokenHint}
  ${cfError}

  <div class="section">
    <h2>Cloudflare <span class="tag">запросы, ошибки и расход</span></h2>
    ${
      cf.configured
        ? `<table>
      <thead><tr><th>Метрика</th><th>24 часа</th><th>7 дней</th></tr></thead>
      <tbody>
        <tr><td>Запросы Worker</td><td class="num">${formatNumber(workers24.requests)}</td><td class="num">${formatNumber(workers7.requests)}</td></tr>
        <tr><td>Ошибки</td><td class="num">${formatNumber(workers24.errors)}</td><td class="num">${formatNumber(workers7.errors)}</td></tr>
        <tr><td>Subrequests</td><td class="num">${formatNumber(workers24.subrequests)}</td><td class="num">${formatNumber(workers7.subrequests)}</td></tr>
        <tr><td>CPU p50 / p99</td><td class="num">${workers24.p50 ? (workers24.p50 / 1000).toFixed(1) + " / " + (workers24.p99 / 1000).toFixed(1) + " мс" : "—"}</td><td class="num">${workers7.p50 ? (workers7.p50 / 1000).toFixed(1) + " / " + (workers7.p99 / 1000).toFixed(1) + " мс" : "—"}</td></tr>
        <tr><td>Нейроны AI</td><td class="num">${formatNumber(aiToday.neurons)}</td><td class="num">${formatNumber(ai7.neurons)}</td></tr>
        <tr><td>Аудио распознано</td><td class="num">${formatMinutes(aiToday.audioSeconds)}</td><td class="num">${formatMinutes(ai7.audioSeconds)}</td></tr>
        <tr><td>Токены LLM (вход / выход)</td><td class="num">—</td><td class="num">${formatNumber(ai7.inputTokens)} / ${formatNumber(ai7.outputTokens)}</td></tr>
        <tr><td>KV: чтения / записи / list</td><td class="num">${formatNumber(kv.read)} / ${formatNumber(kv.write)} / ${formatNumber(kv.list)}</td><td class="num">—</td></tr>
      </tbody>
    </table>
    <p class="hint">Данные Cloudflare GraphQL (адаптивная выборка). Обновляются раз в несколько минут.</p>`
        : `<p class="empty">Подключите токен аналитики, чтобы видеть запросы и расход Cloudflare.</p>`
    }
  </div>

  <div class="section">
    <h2>Модели Workers AI <span class="tag">7 дней</span></h2>
    ${
      modelRows
        ? `<table>
      <thead><tr><th>Модель</th><th>Вызовов</th><th>Нейроны</th><th>Аудио</th></tr></thead>
      <tbody>${modelRows}</tbody>
    </table>`
        : `<p class="empty">${cf.configured ? "Пока не было вызовов AI." : "Нужен токен аналитики."}</p>`
    }
  </div>

  <div class="section">
    <h2>Пользователи <span class="tag">${data.users.length} · лимит сайта ${formatMinutes(data.webLimitSec)} в сутки</span></h2>
    <table>
      <thead><tr><th>Кто</th><th>Сегодня</th><th>Осталось</th><th>Всего</th><th>Файлов</th><th>Режим</th><th>Язык</th><th>Словарь</th></tr></thead>
      <tbody>${userRows}</tbody>
    </table>
  </div>

  <div class="section">
    <h2>Состояние</h2>
    <div>${statusRows(env)}</div>
    <p class="hint">Ключей в KV: ${data.keysCapped ? formatNumber(data.keysTotal) + "+" : formatNumber(data.keysTotal)}. Лимит сайта меняется переменной <code>WEB_DAILY_MINUTES</code>.</p>
  </div>
</div>
</body>
</html>`;
}
