// Публичный сайт: загрузка аудио → расшифровка → главное.
// Вся логика обработки — в index.js (/api/transcribe), здесь только интерфейс.

function fmtMinutes(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m === 0) return `${s} с`;
  if (s === 0) return `${m} мин`;
  return `${m} мин ${s} с`;
}

export function sitePage(env) {
  const limitMinutes = Math.max(0, Number(env.WEB_DAILY_MINUTES || 15));
  const maxMb = Math.min(20, Math.max(1, Number(env.MAX_FILE_MB || 20)));
  const maxMinutes = Math.max(1, Math.round(Math.max(30, Number(env.MAX_DURATION_SEC || 480)) / 60));

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Голос → главное</title>
<meta name="description" content="Расшифровка голосовых сообщений и выделение главного.">
<style>
:root {
  color-scheme: dark;
  --bg: #080b12;
  --panel: #101827;
  --panel-2: #0b1220;
  --line: #1f2b40;
  --text: #e9effc;
  --muted: #93a4c3;
  --accent: #6c8cff;
  --accent-2: #a855f7;
  --ok: #34d399;
  --warn: #fbbf24;
  --bad: #f87171;
}
* { box-sizing: border-box; }
html, body { margin: 0; }
body {
  min-height: 100vh;
  background:
    radial-gradient(900px 500px at 15% -10%, rgba(108,140,255,.20), transparent 60%),
    radial-gradient(700px 420px at 95% 0%, rgba(168,85,247,.16), transparent 55%),
    var(--bg);
  color: var(--text);
  font: 16px/1.55 -apple-system, "Segoe UI", Roboto, Inter, sans-serif;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
.wrap { max-width: 900px; margin: 0 auto; padding: 28px 20px 56px; }
header { display: flex; align-items: center; gap: 14px; margin-bottom: 26px; }
.logo {
  width: 46px; height: 46px; flex: 0 0 auto; border-radius: 14px;
  display: grid; place-items: center; font-size: 22px;
  background: linear-gradient(135deg, var(--accent), var(--accent-2));
  box-shadow: 0 8px 28px rgba(108,140,255,.35);
}
h1 { margin: 0; font-size: 22px; letter-spacing: -.02em; }
.sub { margin: 2px 0 0; color: var(--muted); font-size: 14px; }
.spacer { flex: 1; }
.chip {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 6px 11px; border: 1px solid var(--line); border-radius: 999px;
  color: var(--muted); font-size: 12.5px; white-space: nowrap;
}
.chip b { color: var(--text); font-weight: 600; }
.card {
  background: linear-gradient(180deg, rgba(20,29,46,.92), rgba(13,19,32,.92));
  border: 1px solid var(--line); border-radius: 20px; padding: 20px;
  box-shadow: 0 24px 60px rgba(0,0,0,.35);
}
.drop {
  border: 1.5px dashed #2c3d5c; border-radius: 16px; padding: 26px 18px;
  text-align: center; cursor: pointer; transition: .18s ease;
  background: rgba(8,12,20,.45);
}
.drop:hover, .drop.hot { border-color: var(--accent); background: rgba(108,140,255,.08); }
.drop .icon { font-size: 30px; line-height: 1; }
.drop .main { margin: 10px 0 4px; font-weight: 600; }
.drop .hint { color: var(--muted); font-size: 13px; }
.row { display: flex; gap: 12px; flex-wrap: wrap; align-items: center; margin-top: 16px; }
.segment { display: inline-flex; background: var(--panel-2); border: 1px solid var(--line); border-radius: 12px; padding: 4px; gap: 4px; }
.segment button {
  border: 0; background: transparent; color: var(--muted); font: inherit; font-size: 13.5px;
  padding: 8px 12px; border-radius: 9px; cursor: pointer;
}
.segment button.on { background: #1b2740; color: var(--text); box-shadow: inset 0 0 0 1px #2b3d5e; }
.btn {
  border: 0; border-radius: 12px; padding: 12px 20px; font: inherit; font-weight: 600;
  cursor: pointer; color: #fff; background: linear-gradient(135deg, var(--accent), var(--accent-2));
  box-shadow: 0 10px 26px rgba(108,140,255,.28);
}
.btn:disabled { opacity: .45; cursor: not-allowed; box-shadow: none; }
.btn.ghost {
  background: transparent; color: var(--text); border: 1px solid var(--line); box-shadow: none;
}
.btn.rec { background: #3b1620; border: 1px solid #6b2634; color: #ffb4c0; box-shadow: none; }
.btn.rec.on { background: #a11d33; border-color: #d33; color: #fff; animation: pulse 1.4s infinite; }
@keyframes pulse { 50% { box-shadow: 0 0 0 8px rgba(211,51,51,.12); } }
.fileline { margin-top: 12px; font-size: 13.5px; color: var(--muted); word-break: break-word; }
.fileline b { color: var(--text); }
.bar { height: 8px; border-radius: 999px; background: #172033; overflow: hidden; margin-top: 8px; }
.bar > i { display: block; height: 100%; width: 0; border-radius: 999px; background: linear-gradient(90deg, var(--accent), var(--accent-2)); transition: width .4s ease; }
.status { margin-top: 14px; font-size: 14px; color: var(--muted); min-height: 22px; }
.status.busy::after { content: ""; display: inline-block; width: 12px; height: 12px; margin-left: 8px; border: 2px solid var(--accent); border-right-color: transparent; border-radius: 50%; animation: spin .8s linear infinite; vertical-align: -2px; }
@keyframes spin { to { transform: rotate(360deg); } }
.error { margin-top: 14px; padding: 12px 14px; border-radius: 12px; border: 1px solid #5b2330; background: #2a1219; color: #ffc0c8; font-size: 14px; }
.result { margin-top: 22px; display: none; }
.result.show { display: block; }
.block { border: 1px solid var(--line); border-radius: 16px; background: var(--panel-2); padding: 16px 18px; }
.block + .block { margin-top: 12px; }
.block h2 { margin: 0 0 10px; font-size: 15px; letter-spacing: .02em; display: flex; align-items: center; gap: 8px; }
.block h2 span.tag { margin-left: auto; font-weight: 400; color: var(--muted); font-size: 12.5px; }
.summary { margin: 0; padding: 0; list-style: none; }
.summary li { padding: 7px 0 7px 24px; position: relative; border-bottom: 1px dashed #1a2437; }
.summary li:last-child { border-bottom: 0; }
.summary li::before { content: "◆"; position: absolute; left: 2px; top: 7px; color: var(--accent); font-size: 12px; }
details { margin-top: 2px; }
summary { cursor: pointer; color: var(--muted); font-size: 13.5px; }
pre.text { white-space: pre-wrap; word-break: break-word; font: inherit; color: #d8e2f6; margin: 12px 0 0; max-height: 320px; overflow: auto; }
.actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
.mini { border: 1px solid var(--line); background: #131c2e; color: var(--text); border-radius: 9px; padding: 7px 11px; font: inherit; font-size: 13px; cursor: pointer; }
.mini:hover { border-color: #35507a; }
.empty { color: var(--muted); font-size: 14px; }
footer { margin-top: 26px; color: #6f7f9d; font-size: 12.5px; display: flex; gap: 14px; flex-wrap: wrap; }
.kbd { border: 1px solid var(--line); border-bottom-width: 2px; border-radius: 6px; padding: 1px 6px; font-size: 12px; color: var(--muted); }
@media (max-width: 560px) {
  .wrap { padding: 20px 14px 42px; }
  header { margin-bottom: 18px; }
  h1 { font-size: 19px; }
  .card { padding: 16px; border-radius: 16px; }
  .btn { padding: 11px 15px; }
}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="logo">🎙</div>
    <div>
      <h1>Голос → главное</h1>
      <p class="sub">Расшифровка речи и краткое резюме. Без установки приложений.</p>
    </div>
    <div class="spacer"></div>
    <div class="chip" id="left">Лимит: <b>${limitMinutes} мин</b></div>
  </header>

  <main class="card">
    <div class="drop" id="drop" role="button" tabindex="0" aria-label="Выбрать аудиофайл">
      <div class="icon">📁</div>
      <div class="main">Перетащите аудио сюда или нажмите</div>
      <div class="hint">mp3, m4a, ogg, opus, wav, flac · до ${maxMb} МБ · до ${maxMinutes} мин</div>
      <input type="file" id="file" accept="audio/*,.mp3,.m4a,.ogg,.oga,.opus,.wav,.flac" hidden>
    </div>

    <div class="row">
      <div class="segment" id="modes" role="group" aria-label="Формат ответа">
        <button type="button" data-mode="summary" class="on">Главное</button>
        <button type="button" data-mode="both">Главное + текст</button>
        <button type="button" data-mode="full">Только текст</button>
      </div>
      <div class="spacer"></div>
      <button type="button" class="btn rec" id="rec">● Записать</button>
    </div>

    <div class="fileline" id="fileline" hidden></div>
    <div class="status" id="status"></div>
    <div class="error" id="error" hidden></div>

    <div class="result" id="result">
      <div class="block" id="summaryBlock" hidden>
        <h2>Главное <span class="tag" id="summaryMeta"></span></h2>
        <ul class="summary" id="summary"></ul>
      </div>
      <div class="block" id="textBlock">
        <h2>Расшифровка <span class="tag" id="textMeta"></span></h2>
        <details id="textDetails">
          <summary>Показать полный текст</summary>
          <pre class="text" id="text"></pre>
        </details>
        <div class="actions">
          <button type="button" class="mini" id="copySummary">Скопировать главное</button>
          <button type="button" class="mini" id="copyText">Скопировать текст</button>
          <button type="button" class="mini" id="download">Скачать .txt</button>
        </div>
      </div>
    </div>
  </main>

  <footer>
    <span>Работает на Cloudflare Workers AI · <a href="/code">код бота</a></span>
    <span>Файлы не хранятся: аудио обрабатывается и удаляется.</span>
  </footer>
</div>

<script>
(function () {
  var drop = document.getElementById('drop');
  var input = document.getElementById('file');
  var fileline = document.getElementById('fileline');
  var statusEl = document.getElementById('status');
  var errorEl = document.getElementById('error');
  var result = document.getElementById('result');
  var summaryBlock = document.getElementById('summaryBlock');
  var summaryEl = document.getElementById('summary');
  var summaryMeta = document.getElementById('summaryMeta');
  var textBlock = document.getElementById('textBlock');
  var textEl = document.getElementById('text');
  var textMeta = document.getElementById('textMeta');
  var textDetails = document.getElementById('textDetails');
  var leftEl = document.getElementById('left');
  var recBtn = document.getElementById('rec');
  var modes = document.getElementById('modes');

  var picked = null;
  var mode = 'summary';
  var recording = false;
  var recorder = null;
  var chunks = [];
  var timer = null;
  var startedAt = 0;
  var last = null;

  function setError(message) {
    if (!message) { errorEl.hidden = true; errorEl.textContent = ''; return; }
    errorEl.hidden = false;
    errorEl.textContent = message;
  }

  function setStatus(message, busy) {
    statusEl.textContent = message || '';
    statusEl.className = 'status' + (busy ? ' busy' : '');
  }

  function fmtSize(bytes) {
    if (!bytes) return '';
    if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + ' КБ';
    return (bytes / (1024 * 1024)).toFixed(1) + ' МБ';
  }

  function fmtTime(seconds) {
    var total = Math.max(0, Math.round(seconds || 0));
    var m = Math.floor(total / 60);
    var s = total % 60;
    if (!m) return s + ' с';
    return m + ' мин' + (s ? ' ' + s + ' с' : '');
  }

  function setRemaining(seconds) {
    if (typeof seconds !== 'number') return;
    leftEl.innerHTML = 'Осталось сегодня: <b>' + fmtTime(seconds) + '</b>';
  }

  function pick(file) {
    if (!file) return;
    var name = (file.name || 'audio').toLowerCase();
    var okType = (file.type || '').indexOf('audio/') === 0 || /\\.(mp3|m4a|ogg|oga|opus|wav|flac|aac|webm)$/.test(name);
    if (!okType) { setError('Нужен аудиофайл: mp3, m4a, ogg, wav, flac.'); return; }
    if (file.size > ${maxMb} * 1024 * 1024) { setError('Файл больше ${maxMb} МБ.'); return; }
    picked = file;
    setError('');
    fileline.hidden = false;
    fileline.innerHTML = 'Выбрано: <b>' + file.name.replace(/[<>&]/g, '') + '</b> · ' + fmtSize(file.size);
    result.classList.remove('show');
  }

  drop.addEventListener('click', function () { input.click(); });
  drop.addEventListener('keydown', function (event) {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); input.click(); }
  });
  input.addEventListener('change', function () { pick(input.files && input.files[0]); });
  ['dragenter', 'dragover'].forEach(function (name) {
    drop.addEventListener(name, function (event) { event.preventDefault(); drop.classList.add('hot'); });
  });
  ['dragleave', 'drop'].forEach(function (name) {
    drop.addEventListener(name, function (event) { event.preventDefault(); drop.classList.remove('hot'); });
  });
  drop.addEventListener('drop', function (event) {
    var file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    pick(file);
  });

  modes.addEventListener('click', function (event) {
    var button = event.target.closest('button[data-mode]');
    if (!button) return;
    mode = button.getAttribute('data-mode');
    Array.prototype.forEach.call(modes.querySelectorAll('button'), function (item) {
      item.classList.toggle('on', item === button);
    });
  });

  function stopRecording() {
    recording = false;
    recBtn.classList.remove('on');
    recBtn.textContent = '● Записать';
    if (timer) { clearInterval(timer); timer = null; }
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  }

  recBtn.addEventListener('click', function () {
    if (recording) { stopRecording(); return; }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
      setError('Браузер не поддерживает запись с микрофона. Загрузите файл.');
      return;
    }
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      var mime = '';
      ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].forEach(function (type) {
        if (!mime && window.MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(type)) mime = type;
      });
      recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      chunks = [];
      recorder.addEventListener('dataavailable', function (event) {
        if (event.data && event.data.size) chunks.push(event.data);
      });
      recorder.addEventListener('stop', function () {
        stream.getTracks().forEach(function (track) { track.stop(); });
        var type = (recorder.mimeType || 'audio/webm').split(';')[0];
        var ext = type.indexOf('mp4') >= 0 ? 'm4a' : 'webm';
        var blob = new Blob(chunks, { type: type });
        var seconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        var file = new File([blob], 'запись.' + ext, { type: type });
        pick(file);
        picked.seconds = seconds;
        fileline.innerHTML += ' · ' + fmtTime(seconds);
        setStatus('Запись готова. Нажмите «Разобрать».');
      });
      startedAt = Date.now();
      recorder.start();
      recording = true;
      recBtn.classList.add('on');
      recBtn.textContent = '■ Стоп';
      setError('');
      setStatus('Идёт запись…');
      timer = setInterval(function () {
        setStatus('Идёт запись… ' + fmtTime((Date.now() - startedAt) / 1000), true);
      }, 500);
    }).catch(function () {
      setError('Не удалось получить доступ к микрофону. Разрешите доступ или загрузите файл.');
    });
  });

  function render(data) {
    last = data;
    var list = String(data.summary || '').split(/\\n+/).map(function (line) {
      return line.replace(/^[•*\\-–—]\\s*/, '').trim();
    }).filter(Boolean);

    if (list.length) {
      summaryEl.innerHTML = '';
      list.forEach(function (line) {
        var li = document.createElement('li');
        li.textContent = line;
        summaryEl.appendChild(li);
      });
      summaryBlock.hidden = false;
    } else {
      summaryBlock.hidden = true;
    }

    textEl.textContent = data.text || '';
    textDetails.open = mode === 'full' || !list.length;
    textBlock.hidden = !data.text;

    var meta = [];
    if (data.duration) meta.push(fmtTime(data.duration));
    if (data.language) meta.push(String(data.language).toUpperCase());
    var words = String(data.text || '').trim().split(/\\s+/).filter(Boolean).length;
    if (words) meta.push(words + ' слов');
    textMeta.textContent = meta.join(' · ');
    summaryMeta.textContent = list.length ? (list.length + ' пунктов') : '';

    result.classList.add('show');
    setRemaining(data.remainingSec);
    setStatus(data.cached ? 'Готово (из кэша).' : 'Готово.');
  }

  function copy(value) {
    if (!value) return Promise.resolve();
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(value);
    var area = document.createElement('textarea');
    area.value = value;
    document.body.appendChild(area);
    area.select();
    try { document.execCommand('copy'); } finally { document.body.removeChild(area); }
    return Promise.resolve();
  }

  document.getElementById('copySummary').addEventListener('click', function () {
    copy(last ? last.summary : '');
  });
  document.getElementById('copyText').addEventListener('click', function () {
    copy(last ? last.text : '');
  });
  document.getElementById('download').addEventListener('click', function () {
    if (!last) return;
    var parts = [];
    if (last.summary) parts.push('ГЛАВНОЕ\\n' + last.summary);
    if (last.text) parts.push('РАСШИФРОВКА\\n' + last.text);
    var blob = new Blob([parts.join('\\n\\n')], { type: 'text/plain;charset=utf-8' });
    var link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'расшифровка.txt';
    link.click();
    setTimeout(function () { URL.revokeObjectURL(link.href); }, 2000);
  });

  function send() {
    if (!picked) { setError('Сначала выберите файл или запишите голос.'); return; }
    setError('');
    result.classList.remove('show');
    setStatus('Загружаю и расшифровываю…', true);
    var form = new FormData();
    form.append('file', picked, picked.name || 'audio');
    form.append('mode', mode);
    form.append('duration', String(picked.seconds || 0));

    fetch('/api/transcribe', { method: 'POST', body: form })
      .then(function (response) {
        return response.json().then(function (body) { return { status: response.status, body: body }; });
      })
      .then(function (res) {
        if (!res.body || !res.body.ok) {
          throw new Error((res.body && res.body.error) || 'Не удалось обработать запись.');
        }
        render(res.body);
      })
      .catch(function (error) {
        setStatus('');
        setError(error.message || 'Ошибка сети. Попробуйте ещё раз.');
      });
  }

  // Кнопка «Разобрать» появляется, когда выбран файл.
  var sendBtn = document.createElement('button');
  sendBtn.type = 'button';
  sendBtn.className = 'btn';
  sendBtn.textContent = 'Разобрать';
  sendBtn.disabled = true;
  sendBtn.addEventListener('click', send);
  document.querySelector('.row').insertBefore(sendBtn, recBtn);

  var observer = new MutationObserver(function () {
    sendBtn.disabled = !picked;
  });
  observer.observe(fileline, { attributes: true, childList: true, subtree: true });

  fetch('/api/me').then(function (r) { return r.json(); }).then(function (data) {
    if (data && data.ok) setRemaining(data.remainingSec);
  }).catch(function () {});
})();
</script>
</body>
</html>`;
}
