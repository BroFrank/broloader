#!/usr/bin/env node
// Локальный стенд для визуальной проверки контролов без загрузки расширения.
// Поднимает HTTP-сервер с макетом ytd-watch-metadata и подключает dist/chrome/content.js
// с заглушкой chrome.*, которая имитирует прогресс задачи.

import { execSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = path.join(ROOT, 'dist', 'chrome');
const PORT = 8923;

try {
  execSync('node build.mjs', { cwd: ROOT, stdio: 'inherit' });
} catch {
  console.error('[preview] сборка не удалась — проверьте npm run build');
  process.exit(1);
}

const ruMessages = JSON.parse(await readFile(path.join(ROOT, '_locales', 'ru', 'messages.json'), 'utf8'));

// Заглушка chrome.* отдельным скриптом: её подключают и страница превью,
// и popup на этом же стенде.
const stubScript = `
  const MESSAGES = ${JSON.stringify(ruMessages)};
  const listeners = [];
  // jobId -> { interval, kind, label, bytes, progress }. Один слот и FIFO-очередь,
  // как в фоне (T11.1): у выполняющей задачи interval не null, у ожидающей — null.
  const jobs = new Map();
  let activeJobId = null;
  const queue = []; // jobIds ожидающих задач, первый — самый старый

  // Запускает задачу в единственный слот: прогресс каждые 500 мс, терминал —
  // 100 %; после терминала слот освобождает и поднимает следующую из очереди.
  function startActive(jobId) {
    activeJobId = jobId;
    const meta = jobs.get(jobId);
    let progress = meta?.progress ?? 0;
    const interval = setInterval(() => {
      progress = Math.min(100, progress + 7);
      if (meta) meta.progress = progress;
      saveJobs();
      for (const listener of listeners) {
        listener({
          type: 'job_progress',
          payload: { jobId, kind: meta?.kind, progress, state: progress >= 100 ? 'done' : 'downloading' },
        });
      }
      if (progress >= 100) {
        clearInterval(interval);
        jobs.delete(jobId);
        activeJobId = null;
        pumpQueue();
        saveJobs();
      }
    }, 500);
    if (meta) meta.interval = interval;
  }

  function pumpQueue() {
    const next = queue.shift();
    if (!next) return;
    // Фон при взятии задачи со слота рассылает state 'resolving' — контрол
    // переходит из «В очереди» в busy по первому прогрессу (T11.2).
    for (const listener of listeners) {
      const meta = jobs.get(next);
      listener({
        type: 'job_progress',
        payload: { jobId: next, kind: meta?.kind, progress: 0, state: 'resolving' },
      });
    }
    startActive(next);
  }

  // Персистентность очереди в sessionStorage (T11.3): перезагрузка страницы
  // стенда не должна терять задачи — как storage.session в фоне, чтобы
  // GET_JOBS отдавал popup'у восстановление активной и ожидающей задач.
  const JOBS_STORE = 'broloader-preview-jobs';
  globalThis.__previewJobs = jobs;

  function saveJobs() {
    try {
      sessionStorage.setItem(JOBS_STORE, JSON.stringify({
        active: activeJobId,
        queue: queue.slice(),
        jobs: [...jobs.entries()].map(([jobId, meta]) => ({
          jobId,
          kind: meta.kind,
          label: meta.label,
          optionId: meta.optionId,
          bytes: meta.bytes ?? 0,
          progress: meta.progress ?? 0,
        })),
      }));
    } catch {
      // sessionStorage недоступен — персистентность не случится, не фатально.
    }
  }

  function hydrateJobs() {
    let saved = null;
    try {
      saved = JSON.parse(sessionStorage.getItem(JOBS_STORE) ?? 'null');
    } catch {
      saved = null;
    }
    if (!saved) return;
    for (const entry of saved.jobs ?? []) {
      jobs.set(entry.jobId, {
        interval: null,
        kind: entry.kind,
        label: entry.label,
        optionId: entry.optionId,
        bytes: entry.bytes ?? 0,
        progress: entry.progress ?? 0,
      });
    }
    for (const jobId of saved.queue ?? []) queue.push(jobId);
    // Выполнявшаяся задача продолжается с места остановки: слот по-прежнему
    // один. Первый тик — с задержкой: восстановлению popup (GET_JOBS →
    // «В очереди») нужно время показать очередь прежде строк прогресса (T11.3).
    if (saved.active && jobs.has(saved.active)) {
      activeJobId = saved.active;
      const activeId = saved.active;
      setTimeout(() => {
        // Задача могла быть отменена в окне задержки — её не воскрешаем.
        if (jobs.has(activeId)) startActive(activeId);
      }, 800);
    }
  }

  hydrateJobs();

  const VIDEO_PREVIEW = [
    // Сверхлимитный пункт для проверки пометки в списке (разбор лога 10.12, п. 6).
    { id: '1440p', label: '1440p', kind: 'video', sizeBytes: 4724464025, tooBig: true },
    { id: '1080p', label: '1080p', kind: 'video', sizeBytes: 119550750 + 3791401 },
    { id: '720p', label: '720p', kind: 'video', sizeBytes: 50437025 + 3791401 },
    { id: '480p', label: '480p', kind: 'video', sizeBytes: 30586155 + 3791401 },
    { id: '360p', label: '360p', kind: 'video', sizeBytes: 20 * 1024 * 1024 },
    { id: '240p', label: '240p', kind: 'video', sizeBytes: 6868906 + 3791401 },
  ];
  // Порядок как в фоне: высокое качество сверху (AUDIO_BITRATES в src/sites/youtube/constants.js).
  const AUDIO_PREVIEW = [
    { id: 'mp3_320', label: 'MP3 320', kind: 'audio', sizeBytes: Math.round(320 * 1000 * 234.2 / 8) },
    { id: 'mp3_192', label: 'MP3 192', kind: 'audio', sizeBytes: Math.round(192 * 1000 * 234.2 / 8) },
    { id: 'mp3_128', label: 'MP3 128', kind: 'audio', sizeBytes: Math.round(128 * 1000 * 234.2 / 8) },
  ];
  // Host permissions: сценарий ?scenario=noperm — разрешения отказаны
  // (кейс фазы 8); request_permissions имитирует «Разрешить» пользователя.
  let permissionsGranted = (new URLSearchParams(location.search).get('scenario') || '') !== 'noperm';

  globalThis.chrome = {
    runtime: {
      getManifest: () => ({ version: 'preview' }),
      getURL: (path) => \`chrome-extension://preview/\${path ?? ''}\`,
      lastError: null,
      sendMessage: (message, callback) => {
        const reply = (data) => callback?.({ ok: true, data });
        if (message.type === 'get_permissions') {
          reply({
            supported: true,
            allGranted: permissionsGranted,
            missing: permissionsGranted ? [] : ['*://*.youtube.com/*', '*://*.googlevideo.com/*'],
          });
          return;
        }
        if (message.type === 'request_permissions') {
          permissionsGranted = true;
          reply({ granted: true, supported: true, allGranted: true, missing: [] });
          return;
        }
        if (message.type === 'get_formats') {
          // Сценарий ?scenario=noaudio — видео без звука (кейс фазы 6):
          // список аудио пуст, контрол и popup объясняют причину.
          const scenario = new URLSearchParams(location.search).get('scenario') || '';
          reply({
            title: 'HANABIE. - Spicy Queen',
            durationMs: 234200,
            video: VIDEO_PREVIEW,
            audio: scenario === 'noaudio' ? [] : AUDIO_PREVIEW,
          });
          return;
        }
        if (message.type === 'get_jobs') {
          // Живые задачи (выполняющаяся и очередь) — форма как у фона
          // getJobs (T11.1), чтобы стенд показывал и восстановление.
          const live = [];
          for (const [jobId, meta] of jobs) {
            live.push({
              jobId,
              kind: meta.kind,
              optionId: meta.optionId ?? null,
              label: meta.label,
              state: jobId === activeJobId ? 'downloading' : 'queued',
              progress: meta.progress ?? 0,
              bytes: meta.bytes ?? 0,
            });
          }
          reply(live);
          return;
        }
        if (message.type === 'start_job') {
          const { kind, id } = message.payload || {};
          const list = kind === 'audio' ? AUDIO_PREVIEW : VIDEO_PREVIEW;
          const fmt = list.find((option) => option.id === id);
          // Лимит по типу файла (T15.2): видео 2,5 ГиБ, аудио 1,5 ГиБ.
          // Фон тоже отказывает сверхлимитным — так же ведёт себя background.
          if (fmt && (fmt.tooBig || fmt.tooLong)) {
            callback?.({
              ok: false,
              error: {
                code: fmt.tooLong ? 'TOO_LONG' : 'TOO_BIG',
                message: fmt.tooLong
                  ? 'длительность больше лимита MP3'
                  : kind === 'audio' ? 'файл больше 1,5 ГБ' : 'файл больше 2,5 ГБ',
              },
            });
            return;
          }
          // Слот и очередь как в фоне (T11.1): активна одна задача, остальные
          // ждут в FIFO; хвост ограничен, как MAX_QUEUED_JOBS.
          if (activeJobId && queue.length >= 8) {
            callback?.({
              ok: false,
              error: { code: 'TOO_MANY_JOBS', message: 'очередь полна' },
            });
            return;
          }
          const jobId = kind + '-' + id + '-' + Date.now();
          jobs.set(jobId, {
            interval: null,
            kind,
            label: fmt?.label ?? id,
            optionId: id,
            bytes: fmt?.sizeBytes ?? 0,
            progress: 0,
          });
          if (activeJobId) {
            queue.push(jobId);
            saveJobs();
            reply({ jobId, bytes: fmt?.sizeBytes ?? 0, state: 'queued' });
            return;
          }
          startActive(jobId);
          saveJobs();
          reply({ jobId, bytes: fmt?.sizeBytes ?? 0, state: 'resolving' });
          return;
        }
        if (message.type === 'cancel_job') {
          const jobId = message.payload?.jobId;
          const meta = jobs.get(jobId);
          if (meta) {
            const isActive = jobId === activeJobId;
            if (isActive) clearInterval(meta.interval);
            jobs.delete(jobId);
            // Терминальный «cancelled» фон рассылает, как cancelJob: контролы
            // и popup выходят из busy/queued (T11.3).
            for (const listener of listeners) {
              listener({
                type: 'job_progress',
                payload: { jobId, kind: meta.kind, progress: 0, state: 'cancelled' },
              });
            }
            if (isActive) {
              activeJobId = null;
              // Слот освободился — стартует следующая из очереди (T11.1).
              pumpQueue();
            } else {
              // Отмена ожидающей: убираем из очереди, активную не трогаем.
              const index = queue.indexOf(jobId);
              if (index >= 0) queue.splice(index, 1);
            }
            saveJobs();
          }
          reply({ cancelled: Boolean(meta) });
          return;
        }
        reply({});
      },
      onMessage: {
        addListener: (listener) => listeners.push(listener),
        removeListener: (listener) => {
          const index = listeners.indexOf(listener);
          if (index >= 0) listeners.splice(index, 1);
        },
      },
    },
    tabs: {
      // Стенд всегда «открыт» на watch-странице, чтобы popup показывал блок
      // загрузки (кейсы фазы 6 проверяются и в popup тоже).
      query: (queryInfo, callback) => callback([{ id: 1, url: 'http://localhost:8923/watch?v=dcKxYScvUsU' }]),
    },
    i18n: {
      getUILanguage: () => 'ru',
      getMessage: (key, substitutions) => {
        const entry = MESSAGES[key];
        if (!entry) return key;
        const values = Array.isArray(substitutions)
          ? substitutions
          : substitutions === undefined ? [] : [substitutions];
        let text = entry.message;
        // Chrome подставляет $QUALITY$ через placeholders.content = "$1".
        for (const [name, placeholder] of Object.entries(entry.placeholders ?? {})) {
          const match = /^\\$(\\d+)$/.exec(placeholder.content ?? '');
          if (!match) continue;
          const value = values[Number(match[1]) - 1] ?? '';
          text = text.split('$' + name.toUpperCase() + '$').join(String(value));
        }
        values.forEach((value, index) => {
          text = text.split('$' + (index + 1)).join(String(value));
        });
        return text;
      },
    },
    storage: {
      // Предпочтения контролов (storage.local) в памяти: запись переживает
      // перезагрузку страницы стенда.
      local: (() => {
        const localStore = {};
        return {
          get: (defaults, callback) => {
            const result = {};
            for (const key of Object.keys(defaults ?? {})) {
              result[key] = Object.hasOwn(localStore, key) ? localStore[key] : null;
            }
            callback(result);
          },
          set: (value, callback) => {
            Object.assign(localStore, value);
            callback?.();
          },
        };
      })(),
      onChanged: { addListener: () => {} },
    },
  };

  // Заглушка буфера обмена (T3.3): страница стенда часто не в фокусе,
  // настоящий writeText упал бы — записываем значение как успех.
  globalThis.__previewCopied = [];
  if (typeof navigator !== 'undefined') {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => { globalThis.__previewCopied.push(String(text)); } },
    });
  }
`;

const previewHtml = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<title>BroLoader Preview</title>
<link rel="stylesheet" href="/content.css">
<style>
  body { margin: 0; padding: 24px; background: #f9f9f9; font-family: Roboto, Arial, sans-serif; }
  h1 { font-size: 18px; color: #0f0f0f; margin: 0 0 8px; }
  .note { color: #606060; font-size: 14px; margin: 0 0 24px; }
  .watch { max-width: 1100px; margin: 0 auto; background: #fff; border-radius: 12px; padding: 16px; }
  ytd-menu-renderer {
    display: flex;
    justify-content: flex-end;
    flex-wrap: wrap;
    overflow: hidden auto;
    gap: 8px;
    width: 100%;
    /* Разметка живой строки действий YouTube (замер T16.1): padding/margin
       дают контент-бокс 48 px (40 px кнопки + margin-bottom 8 px). */
    padding: 8px;
    margin: -8px;
  }
  #top-level-buttons-computed {
    display: flex;
    align-items: center;
    gap: 8px;
    height: var(--preview-like-height, 40px);
    margin: 0 0 8px;
  }
  #top-level-buttons-computed button {
    /* Реальная высота кнопок действий YouTube (замер T2.7 на живой странице,
       15.12.2026: 40 px, не 36): переопределяется через ?likeheight=<px>. */
    height: var(--preview-like-height, 40px);
    box-sizing: border-box;
    padding: 0 18px;
    border: 0;
    border-radius: 18px;
    background: #f2f2f2;
    font: 500 14px Roboto, Arial, sans-serif;
  }
</style>
</head>
<body>
<h1>BroLoader — превью контролов</h1>
<p class="note">Макет страницы YouTube. Нажмите на контрол, выберите качество мышью или с клавиатуры.</p>
<div class="watch">
  <ytd-watch-metadata>
    <div id="top-row">
      <ytd-menu-renderer class="style-scope ytd-watch-metadata">
        <div id="top-level-buttons-computed">
          <button>👍 82K</button>
          <button>👎</button>
          <button>Поделиться</button>
          <button>Сохранить</button>
        </div>
        <div id="flexible-item-buttons"></div>
      </ytd-menu-renderer>
    </div>
  </ytd-watch-metadata>
</div>
<script>${stubScript}</script>
<script>
  // ?likeheight=<px> — высота кнопок строки действий для замера пилюль (T2.7).
  const likeHeight = new URLSearchParams(location.search).get('likeheight');
  if (likeHeight && Number(likeHeight) > 0) {
    document.documentElement.style.setProperty('--preview-like-height', Number(likeHeight) + 'px');
  }
</script>
<script src="/content.js"></script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const requestUrl = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const name = requestUrl.pathname;

  try {
    // Страница отдаётся по пути /watch, чтобы parseVideoId видел реальный videoId.
    if (name === '/' || name === '/preview.html' || name === '/watch') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(previewHtml);
      return;
    }
    if (name === '/content.js' || name === '/content.css') {
      const data = await readFile(path.join(DIST, name.slice(1)));
      const type = name.endsWith('.js') ? 'application/javascript' : 'text/css';
      res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
      res.end(data);
      return;
    }
    // Popup-страница: тот же dist + заглушка chrome.*, чтобы проверять
    // разметку и настройки вне браузера.
    if (name === '/popup' || name === '/popup.html') {
      const data = await readFile(path.join(DIST, 'popup.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        data.replace(
          '<script src="popup.js"></script>',
          // Функция, а не строка: в заглушке есть '$…'-последовательности,
          // которые String.replace принял бы за шаблоны.
          () => `<script>${stubScript}</script>\n    <script src="popup.js"></script>`,
        ),
      );
      return;
    }
    if (name === '/popup.js' || name === '/popup.css') {
      const data = await readFile(path.join(DIST, name.slice(1)));
      const type = name.endsWith('.js') ? 'application/javascript' : 'text/css';
      res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
      res.end(data);
      return;
    }
    // Статика popup: иконки (логотип) и QR доната — из dist.
    if (name.startsWith('/icons/') || name.startsWith('/qr/')) {
      const data = await readFile(path.join(DIST, name.slice(1)));
      const type = name.endsWith('.svg') ? 'image/svg+xml' : 'image/png';
      res.writeHead(200, { 'Content-Type': type });
      res.end(data);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
});

await new Promise((resolve) => server.listen(PORT, resolve));
console.log(`[preview] http://localhost:${PORT}/watch?v=dcKxYScvUsU`);

try {
  execSync(`xdg-open 'http://localhost:${PORT}/watch?v=dcKxYScvUsU'`, { stdio: 'ignore' });
} catch {
  console.log('[preview] xdg-open недоступен — откройте адрес вручную');
}
