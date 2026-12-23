#!/usr/bin/env node
// T9.6/T14.4: доказательства жизненного цикла staging и сохранения в целевых
// браузерах.
//
// Сценарии (по одному на каждый исход задачи):
//   big    — крупное видео: staging растёт во время fetch и пустеет после done,
//            пик памяти (RSS дерева браузера) и отсутствие утечек;
//   cancel — отмена посреди загрузки: файл убран вместе с cancel, staging пуст;
//   reload — перезагрузка страницы посреди загрузки: страница умирает,
//            задача снимается, временные файлы убраны, файла нет;
//   error  — сбой медиа-потока (мёртвый URL через session-кэш): терминал,
//            staging пуст, файлов в загрузках нет, в кольце журнала job.error;
//   scale  — 2,5 ГиБ через мост STAGED_* (1 МиБ чанками) → downloads.download:
//            фактическая запись на диск, пик памяти, очистка staging и blob:-URL.
//
// Staging (OPFS-каталог 'staging') читается из контекста того же origin
// расширения: в Chromium — параллельная вкладка popup.html (CDP), в Firefox —
// та же вкладка переводится на popup.html (Marionette execute/sync не ждёт
// промисов, результат кладётся в window и опрашивается). Отмена: в Chromium —
// кликом по busy-триггеру (путь content script), в Firefox — сообщением
// cancel_job (тот же cancelJob в фоне).
//
//   node tools/staging-check.mjs [--browser all|chromium|firefox] [--report путь]
//                                [--only big,cancel] [--binary /usr/bin/brave]
//                                [--keep-profile]
//
// Профили и загрузки — на реальном диске (dist/tmp или BROLOADER_TMP): на
// tmpfs квота OPFS в Firefox обрезается по RAM и 2,5 ГиБ не проходит.
//
// Артефакты: скриншоты dist/screenshots/t9.6-<browser>-<ширина>-*.png, отчёт
// JSON (по умолчанию dist/screenshots/t9.6-staging.json). Выход: 0 — все ok.

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  addonPageUrl,
  ffprobeInfo,
  freePort,
  launchFirefox,
  makeListTools,
  makeStateOf,
  openWatchPage,
  pollUntil,
  readLogReport,
  shutdownFirefox,
  sleep,
  wd,
} from './firefox-check.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = path.join(ROOT, 'dist', 'chrome');
const SHOTS = path.join(ROOT, 'dist', 'screenshots');
// Реальный диск для профилей/загрузок (см. firefox-check.mjs и ADR-19).
const TMP = process.env.BROLOADER_TMP ?? path.join(ROOT, 'dist', 'tmp');

const VIDEO = 'dcKxYScvUsU';
const DEAD_VIDEO = 'stgERR00001'; // реального видео нет: player лежат в session-кэше
const DEAD_URL = 'https://127.0.0.1:9/staging-check-dead.mp4'; // connection refused

// --- Аргументы -------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    browser: 'all',
    binary: '/usr/bin/brave',
    report: null,
    only: null,
    keepProfile: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '--browser': opts.browser = next(); break;
      case '--binary': opts.binary = next(); break;
      case '--report': opts.report = next(); break;
      case '--only': opts.only = next().split(',').map((s) => s.trim()).filter(Boolean); break;
      case '--keep-profile': opts.keepProfile = true; break;
      default: throw new Error(`неизвестный аргумент: ${arg}`);
    }
  }
  if (!['all', 'chromium', 'firefox'].includes(opts.browser)) {
    throw new Error(`--browser: all|chromium|firefox, получено «${opts.browser}»`);
  }
  return opts;
}

// --- Минимальный CDP-клиент (как у chromium-final) --------------------------

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
      if (message.id !== undefined && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message ?? JSON.stringify(message.error)));
        else resolve(message.result);
      } else if (message.method) {
        for (const handler of this.handlers.get(message.method) ?? []) handler(message.params ?? {});
      }
    });
  }

  on(method, handler) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(handler);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout: ${method}`));
      }, 90000);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
    });
  }

  close() {
    try { this.ws.close(); } catch { /* уже закрыт */ }
  }
}

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener('open', () => resolve(new CDP(ws)), { once: true });
    ws.addEventListener('error', () => reject(new Error(`ws error: ${url}`)), { once: true });
  });
}

async function httpJson(port, endpoint) {
  const res = await fetch(`http://127.0.0.1:${port}${endpoint}`);
  return res.json();
}

async function waitForBrowser(port, timeoutMs = 45000) {
  return pollUntil(timeoutMs, async () => {
    try {
      const version = await httpJson(port, '/json/version');
      return version?.webSocketDebuggerUrl ? version : undefined;
    } catch {
      return undefined;
    }
  }, { interval: 400 });
}

// evaluate в main world: тело — как у execute/sync (с return).
function makeEval(cdp) {
  return async (script) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const res = await cdp.send('Runtime.evaluate', {
        expression: `(async () => {\n${script}\n})()`,
        awaitPromise: true,
        returnByValue: true,
      });
      const exception = res.exceptionDetails;
      if (!exception) return res.result?.value ?? null;
      const text = exception.exception?.description ?? exception.text ?? '';
      if (/Execution context was destroyed|Cannot find context|Context destroyed/i.test(text)) {
        await sleep(300);
        continue;
      }
      throw new Error(text);
    }
    return null;
  };
}

async function findExtensionId(browserCdp, port) {
  const targets = (await browserCdp.send('Target.getTargets')).targetInfos ?? [];
  const found = targets.find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'))
    ?? targets.find((t) => t.url.startsWith('chrome-extension://'));
  if (found) return /chrome-extension:\/\/([\w-]+)/.exec(found.url)?.[1] ?? null;
  const list = await httpJson(port, '/json/list');
  const fallback = list.find((t) => (t.url ?? '').startsWith('chrome-extension://'));
  return fallback ? /chrome-extension:\/\/([\w-]+)/.exec(fallback.url)?.[1] ?? null : null;
}

// Файлы каталога загрузок, появившиеся после baseline (конечное имя =
// завершённая загрузка; .crdownload/.part — промежуточные).
async function filesAfter(dir, baselineMs, timeoutMs = 60000) {
  const listed = await pollUntil(timeoutMs, async () => {
    const files = [];
    for (const name of await readdir(dir)) {
      if (name.endsWith('.crdownload') || name.endsWith('.part')) continue;
      const full = path.join(dir, name);
      try {
        const st = await stat(full);
        if (st.isFile() && st.mtimeMs >= baselineMs) files.push({ name, full, size: st.size, mtimeMs: st.mtimeMs });
      } catch { /* файл исчез между readdir и stat */ }
    }
    return files.length > 0 ? files : undefined;
  }, { interval: 700 });
  return listed ?? [];
}

// --- Контексты расширения: staging, сообщения фона --------------------------

// Тело снапшота staging-каталога: имена файлов и Their сумма. During записи
// createWritable ещё не закоммичен, поэтому bytes может быть 0 — главный
// признак именно набор ключей.
const STAGING_BODY = `
  const out = { keys: [], bytes: 0, error: null };
  try {
    const root = await navigator.storage.getDirectory();
    let dir = null;
    try { dir = await root.getDirectoryHandle('staging'); } catch { return out; }
    for await (const name of dir.keys()) {
      out.keys.push(String(name));
      try {
        const fh = await dir.getFileHandle(String(name));
        const file = await fh.getFile();
        out.bytes += file.size;
      } catch { /* файл исчез между keys() и getFile() */ }
    }
  } catch (error) { out.error = String(error?.message ?? error); }
  return out;
`;

// @param {Function} js evaluate в контексте расширения
// @param {'await'|'poll'} mode CDP ждёт промис; Marionette — через window.
function stagingReader(js, mode) {
  if (mode === 'await') return () => js(STAGING_BODY);
  return async () => {
    await js(`
      window.__staging = null;
      (async () => {\n${STAGING_BODY}\n})().then(
        (v) => { window.__staging = v; },
        (e) => { window.__staging = { keys: [], bytes: 0, error: String(e?.message ?? e) }; },
      );
      return true;
    `);
    return pollUntil(15000, async () => (await js('return window.__staging;')) ?? undefined, { interval: 100 });
  };
}

// Сообщение фону: ответ-конверт { ok, data } / { ok, error } (shared/messaging).
function bgSend(js, mode) {
  return async (type, payload = {}) => {
    const message = `{ type: ${JSON.stringify(type)}, payload: ${JSON.stringify(payload)} }`;
    if (mode === 'await') {
      return js(`
        const api = globalThis.browser ?? globalThis.chrome;
        return await api.runtime.sendMessage(${message});
      `);
    }
    await js(`
      window.__bgMsg = null;
      (async () => {
        const api = globalThis.browser ?? globalThis.chrome;
        window.__bgMsg = await api.runtime.sendMessage(${message});
      })().catch((error) => {
        window.__bgMsg = { ok: false, error: { message: String(error?.message ?? error) } };
      });
      return true;
    `);
    return pollUntil(20000, async () => (await js('return window.__bgMsg;')) ?? undefined, { interval: 100 });
  };
}

// Произвольный async-тело в контексте расширения (session-кэш и прочее).
// Обе ветки возвращают { done, value, error } — сценарии читают одинаково.
function extEval(js, mode) {
  if (mode === 'await') {
    return async (body) => {
      try {
        return { done: true, value: await js(body), error: null };
      } catch (error) {
        return { done: true, value: null, error: String(error?.message ?? error) };
      }
    };
  }
  return async (body) => {
    await js(`
      window.__extEval = null;
      (async () => {\n${body}\n})().then(
        (v) => { window.__extEval = { done: true, value: v ?? null, error: null }; },
        (e) => { window.__extEval = { done: true, value: null, error: String(e?.message ?? e) }; },
      );
      return true;
    `);
    return pollUntil(20000, async () => (await js('return window.__extEval;')) ?? undefined, { interval: 100 });
  };
}

// Player с мёртвым медиа-URL: normalize-форма, как её кладёт api.js в
// session-кэш (src/sites/youtube/background/formats.js). Muxed itag 18 без
// Range — runJob идёт через runFetch, а не через склейку.
function deadPlayer(videoId) {
  return {
    videoId,
    title: 'Staging error probe',
    durationMs: 60000,
    client: 'IOS',
    resolvedAt: Date.now(),
    formats: [{
      itag: 18,
      kind: 'muxed',
      container: 'mp4',
      codecs: ['avc1.42001E', 'mp4a.40.2'],
      codec: 'avc1.42001E',
      mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
      height: 360,
      width: 640,
      fps: 30,
      bitrate: 500000,
      contentLength: 1048576,
      approxDurationMs: 60000,
      qualityLabel: '360p',
      audioQuality: 'AUDIO_QUALITY_MEDIUM',
      url: DEAD_URL,
      initRange: null,
      indexRange: null,
      noRange: true,
    }],
  };
}

// --- Общие хелперы сценариев -------------------------------------------------

// RSS дерева процессов браузера (браузер + все рендереры/offscreen): кросс-
// браузерный замер памяти без привилегированных API (T14.4). /proc есть в
// Linux-окружении прогонов; вне его вернёт null.
async function processTreeRss(rootPid) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return null;
  let entries;
  try {
    entries = await readdir('/proc');
  } catch {
    return null;
  }
  const parents = new Map();
  const rss = new Map();
  await Promise.all(entries.filter((name) => /^\d+$/.test(name)).map(async (name) => {
    const pid = Number(name);
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      if (close > 0) {
        const fields = stat.slice(close + 2).split(' ');
        parents.set(pid, Number(fields[1]));
      }
    } catch { /* процесс завершился */ }
    try {
      const status = await readFile(`/proc/${pid}/status`, 'utf8');
      const match = /VmRSS:\s+(\d+)\s+kB/.exec(status);
      if (match) rss.set(pid, Number(match[1]) * 1024);
    } catch { /* процесс завершился */ }
  }));
  let total = 0;
  const queue = [rootPid];
  const seen = new Set();
  while (queue.length > 0) {
    const pid = queue.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    total += rss.get(pid) ?? 0;
    for (const [child, parent] of parents) {
      if (parent === pid) queue.push(child);
    }
  }
  return total || null;
}

// Фоновый сэмплер пика RSS: базовая линия до задачи, затем раз в 500 мс.
async function startMemorySampler(pid) {
  const baseline = await processTreeRss(pid);
  const state = { baseline, peak: baseline ?? 0, samples: 0 };
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    const value = await processTreeRss(pid);
    if (value) {
      state.peak = Math.max(state.peak, value);
      state.samples += 1;
    }
    busy = false;
  }, 500);
  return {
    stop() {
      clearInterval(timer);
      return {
        baseline: state.baseline,
        peak: state.peak,
        delta: state.baseline != null ? state.peak - state.baseline : null,
        samples: state.samples,
      };
    },
  };
}

// Произвольное async-тело в контексте расширения без ожидания промиса в
// Marionette: стартуем kick и опрашиваем результат (T14.4 — длинный scale).
function startKick(js, body) {
  // Marionette-песочница живёт отдельно от страницы: состояние кладём в
  // window (у service worker окна нет — там globalThis).
  return js(`
    const G = typeof window !== 'undefined' ? window : globalThis;
    G.__extKick = null;
    (async () => {\n${body}\n})().then(
      (v) => { G.__extKick = { done: true, value: v ?? null, error: null }; },
      (e) => { G.__extKick = { done: true, value: null, error: String(e?.message ?? e) }; },
    );
    return true;
  `);
}

function kickExt(js, body, { timeoutMs = 60000, interval = 500 } = {}) {
  return (async () => {
    await startKick(js, body);
    return pollUntil(timeoutMs, async () => (await js(`
      const G = typeof window !== 'undefined' ? window : globalThis;
      return G.__extKick;
    `)) ?? undefined, { interval });
  })();
}

// Сколько загрузок downloads API ещё в процессе (утечка = не 0 после терминала).
async function inProgressDownloads(ext) {
  const res = await ext.eval(`
    const api = globalThis.browser ?? globalThis.chrome;
    const items = await api.downloads.search({ state: 'in_progress' });
    return (items ?? []).map((item) => ({ id: item.id, bytes: item.bytesReceived ?? null }));
  `);
  return res?.done === true ? res.value : null;
}

async function waitIdle(stateOf, timeoutMs = 90000) {
  return pollUntil(timeoutMs, async () => {
    const [video, audio] = await Promise.all([stateOf('video'), stateOf('audio')]);
    if (video && audio && video.state !== 'loading' && audio.state !== 'loading') {
      return { video, audio };
    }
    return undefined;
  }, { interval: 500 });
}

// Клик по пункту портала: точное совпадение подписи, иначе первый пункт.
async function clickItem({ openList, js }, kind, prefix) {
  const list = await openList(kind);
  if (!list || list.items.length === 0) return null;
  const item = list.items.find((i) => i.text.startsWith(prefix)) ?? list.items[0];
  const clicked = await js(`
    const portal = document.getElementById('broloader-portal');
    const el = [...(portal?.querySelectorAll('[role="option"]') ?? [])].find((item) => {
      const label = (item.querySelector('.broloader-item-label')?.textContent ?? item.textContent).trim();
      return label === ${JSON.stringify(item.text)};
    });
    el?.click();
    return Boolean(el);
  `);
  await sleep(300);
  return { clicked, label: item.text, items: list.items.map((i) => i.text) };
}

// staging рос: хотя бы один снимок с ключами (пик — максимальный).
async function waitStagingGrowth(staging, timeoutMs) {
  let peak = { keys: [], bytes: 0 };
  const seen = await pollUntil(timeoutMs, async () => {
    const snap = await staging();
    if (snap && snap.keys.length > peak.keys.length) peak = snap;
    return snap && snap.keys.length > 0 ? snap : undefined;
  }, { interval: 400 });
  return { seen: Boolean(seen), peak };
}

async function waitStagingEmpty(staging, timeoutMs) {
  return pollUntil(timeoutMs, async () => {
    const snap = await staging();
    return snap && snap.keys.length === 0 ? snap : undefined;
  }, { interval: 400 });
}

// --- Сценарии ----------------------------------------------------------------

async function scenarioBig(ctx) {
  const { stateOf, openList, js, ext, filesAfter, shot, enterWatch, enterExt, memory } = ctx;
  await enterWatch();
  await waitIdle(stateOf);
  const mem = await memory();
  const picked = await clickItem({ openList, js }, 'video', '');
  const baseline = Date.now() - 1000;
  const busy = await pollUntil(60000, async () => {
    const v = await stateOf('video');
    return v && v.state === 'busy' ? v : undefined;
  }, { interval: 400 });
  const growthShot = busy ? await shot('big-busy') : null;
  await enterExt();
  const growth = await waitStagingGrowth(ext.staging, 60000);
  const empty = await waitStagingEmpty(ext.staging, 900000);
  const finalState = await stateOf('video').catch(() => null);
  const failed = finalState?.state === 'error';
  const files = await filesAfter(baseline, failed ? 3000 : 120000);
  const file = files.length > 0 ? files.reduce((a, b) => (a.mtimeMs > b.mtimeMs ? a : b)) : null;
  const probe = file ? await ffprobeInfo(file.full) : null;
  const peak = mem.stop();
  const inProgress = await inProgressDownloads(ext);
  const memoryOk = peak.delta == null || (file && peak.delta < 2 * file.size + 512 * 1024 * 1024);
  let ring = null;
  if (!file || !probe) {
    const reportRing = await readLogReport({ js: ext.js }).catch(() => null);
    const entries = reportRing?.entries ?? [];
    ring = entries
      .filter((e) => ['job', 'save', 'mux', 'mp3', 'staging', 'pipeline', 'net', 'player'].includes(e.scope))
      .slice(-30)
      .map((e) => ({ t: e.t ?? null, scope: e.scope, event: e.event, data: e.data ?? null }));
  }
  return {
    ok: Boolean(picked?.clicked) && Boolean(busy) && growth.seen === true
      && Boolean(empty) && Boolean(file && file.size > 0) && Boolean(probe)
      && Array.isArray(inProgress) && inProgress.length === 0 && memoryOk,
    label: picked?.label ?? null,
    items: picked?.items ?? [],
    busy: busy?.state ?? null,
    finalState: finalState ? { state: finalState.state, title: finalState.title, meta: finalState.meta } : null,
    growth,
    empty: empty ? { keys: empty.keys, bytes: empty.bytes } : null,
    file: file ? { name: file.name, size: file.size } : null,
    probe: probe ? {
      format: probe.format,
      codecs: probe.streams.map((s) => s.codec).join('+'),
      durationSec: probe.durationSec,
    } : null,
    memory: peak,
    inProgress,
    ring,
    shot: growthShot,
  };
}

async function scenarioCancel(ctx) {
  const { stateOf, js, ext, enterWatch, enterExt, browser } = ctx;
  await enterWatch();
  await waitIdle(stateOf);
  const picked = await clickItem({ openList: ctx.openList, js }, 'audio', 'MP3 192');
  const busy = await pollUntil(60000, async () => {
    const v = await stateOf('audio');
    return v && v.state === 'busy' ? v : undefined;
  }, { interval: 400 });
  await enterExt();
  const growth = await waitStagingGrowth(ext.staging, 60000);

  let cancelled = null;
  if (browser === 'chromium') {
    // Путь UI: клик по busy-триггеру отменяет задачу (content → cancel_job).
    await js(`document.querySelector('[data-broloader="audio"] .broloader-trigger').click(); return true;`);
    const state = await pollUntil(30000, async () => {
      const v = await stateOf('audio');
      return v && v.state !== 'busy' ? v : undefined;
    }, { interval: 300 });
    cancelled = state ? { ok: true, data: { via: 'ui', state: state.state } } : null;
  } else {
    const jobs = await ext.send('get_jobs', { videoId: VIDEO });
    const job = (jobs?.data ?? [])[0];
    cancelled = job ? await ext.send('cancel_job', { jobId: job.jobId }) : { ok: false, error: { message: 'нет активной задачи' } };
  }
  const empty = await waitStagingEmpty(ext.staging, 60000);
  const inProgress = await inProgressDownloads(ext);
  return {
    ok: Boolean(picked?.clicked) && Boolean(busy) && growth.seen === true
      && cancelled?.ok === true && cancelled?.data?.cancelled !== false && Boolean(empty)
      && Array.isArray(inProgress) && inProgress.length === 0,
    label: picked?.label ?? null,
    busy: busy?.state ?? null,
    growth,
    cancelled,
    empty: empty ? { keys: empty.keys, bytes: empty.bytes } : null,
    inProgress,
  };
}

async function scenarioReload(ctx) {
  const { stateOf, openList, js, ext, navigate, filesAfter, enterWatch, enterExt } = ctx;
  await enterWatch();
  await waitIdle(stateOf);
  const picked = await clickItem({ openList, js }, 'video', '480p');
  const baseline = Date.now() - 1000;
  const busy = await pollUntil(60000, async () => {
    const v = await stateOf('video');
    return v && v.state === 'busy' ? v : undefined;
  }, { interval: 400 });
  await sleep(1500); // пусть закачается хоть что-то
  const href = String((await js('return location.href').catch(() => '')) ?? '');
  await navigate(href.includes('youtube.com/watch') ? href : `https://www.youtube.com/watch?v=${VIDEO}`);
  // Пайплайн живёт на странице и умирает вместе с ней (ADR-19): после
  // перезагрузки задача снимается (pagehide → PIPELINE_FAILED), busy не
  // восстанавливается, слот свободен, временные файлы убраны.
  const idle = await pollUntil(60000, async () => {
    const v = await stateOf('video');
    return v && v.state === 'idle' ? v : undefined;
  }, { interval: 500 });
  await enterExt();
  const empty = await waitStagingEmpty(ext.staging, 60000);
  await sleep(2000); // страховка от позднего файла/остатка сохранения
  const files = await filesAfter(baseline, 3000);
  const inProgress = await inProgressDownloads(ext);
  return {
    ok: Boolean(picked?.clicked) && Boolean(busy) && Boolean(idle)
      && Boolean(empty) && files.length === 0
      && Array.isArray(inProgress) && inProgress.length === 0,
    label: picked?.label ?? null,
    busy: busy?.state ?? null,
    idleAfterReload: idle?.state ?? null,
    empty: empty ? { keys: empty.keys, bytes: empty.bytes } : null,
    files: files.map((f) => ({ name: f.name, size: f.size })),
    inProgress,
  };
}

async function scenarioError(ctx) {
  const { ext, filesAfter, enterExt } = ctx;
  await enterExt();
  const seeded = await ext.eval(`
    const api = globalThis.browser ?? globalThis.chrome;
    await api.storage.session.set({
      ['player:' + ${JSON.stringify(DEAD_VIDEO)}]: { at: Date.now(), player: ${JSON.stringify(deadPlayer(DEAD_VIDEO))} },
    });
    return true;
  `);
  const baseline = Date.now();
  const started = await ext.send('start_job', { videoId: DEAD_VIDEO, kind: 'video', id: '360p', siteId: 'youtube' });
  // Задача видна в ACTIVE_STATES, затем терминал ('error') отсеивается —
  // get_jobs её больше не отдаёт. Промах между двумя опросами не фатален:
  // терминал доказывается записью job.error в кольце журнала ниже.
  let seenActive = false;
  await pollUntil(20000, async () => {
    const res = await ext.send('get_jobs', { videoId: DEAD_VIDEO });
    const list = res?.data ?? [];
    if (list.length > 0) {
      seenActive = true;
      return undefined;
    }
    return seenActive ? true : undefined;
  }, { interval: 150 });
  const growth = await waitStagingGrowth(ext.staging, 3000);
  const empty = await waitStagingEmpty(ext.staging, 30000);
  const files = await filesAfter(baseline, 5000);
  // Цепочка флаша журнала: очередь log.js (500 мс) → LOG_APPEND → дебаунс
  // log-store (500 мс) → storage.local.
  await sleep(1500);
  const ring = await readLogReport({ js: ext.js });
  const jobErrors = ring.entries.filter(
    (e) => e.scope === 'job' && e.event === 'error' && (e.data?.videoId ?? '') === DEAD_VIDEO,
  );
  const inProgress = await inProgressDownloads(ext);
  return {
    ok: seeded?.done === true && started?.ok === true
      && Boolean(empty) && files.length === 0 && jobErrors.length >= 1
      && Array.isArray(inProgress) && inProgress.length === 0,
    started,
    seenActive,
    growthSeen: growth.seen,
    empty: empty ? { keys: empty.keys, bytes: empty.bytes } : null,
    files: files.map((f) => f.name),
    inProgress,
    jobErrors: jobErrors.length,
    errorSample: jobErrors[0]?.data ?? null,
  };
}

// T14.4: 2,5 ГиБ через реальный мост STAGED_* (1 МиБ чанками; в Chrome
// base64-строка, в Firefox бинарный чанк) → OPFS → blob:-URL →
// downloads.download. Проверяет фактическую запись на диск (размер файла),
// расширение, пик RSS дерева браузера, очистку staging и отзыв blob:-URL.
// Это тот же путь, что у page-side пайплайна, но с синтетическим потоком:
// реальный 2,5 ГиБ ролик не скачать за прогон, а лимит startJob (2 ГиБ)
// проверяется отдельно.
const SCALE_TARGET = Math.round(2.5 * 1024 * 1024 * 1024);
const SCALE_BODY = `
  const api = globalThis.browser ?? globalThis.chrome;
  const MiB = 1048576;
  const TARGET = ${SCALE_TARGET};
  const CHUNK = MiB;
  const firefox = api.runtime.getURL('').startsWith('moz-extension://');
  const out = { target: TARGET, written: 0, firefox };
  const G = typeof window !== 'undefined' ? window : globalThis;
  const progress = (patch) => {
    G.__scaleProgress = { ...(G.__scaleProgress ?? {}), ...patch };
  };
  G.__scaleProgress = null;
  progress({ phase: 'encode', written: 0 });
  const bytes = new Uint8Array(CHUNK).fill(0x5a);
  let data = bytes;
  if (!firefox) {
    let binary = '';
    for (let i = 0; i < CHUNK; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    data = btoa(binary);
  }
  const opened = await api.runtime.sendMessage({ type: 'staged_open', payload: { name: 'scale25' } });
  if (!opened?.ok) {
    out.error = opened?.error?.message ?? 'staged_open failed';
    return out;
  }
  out.stageId = opened.data.stageId;
  out.key = opened.data.key;
  const heapStart = performance.memory?.usedJSHeapSize ?? null;
  let heapPeak = heapStart;
  const t0 = performance.now();
  progress({ phase: 'write', written: 0 });
  for (let sent = 0; sent < TARGET; sent += CHUNK) {
    const res = await api.runtime.sendMessage({
      type: 'staged_write',
      payload: { stageId: out.stageId, data },
    });
    if (!res?.ok) {
      out.error = res?.error?.message ?? ('staged_write failed at ' + sent);
      out.at = sent;
      break;
    }
    out.written += CHUNK;
    if (out.written % (128 * CHUNK) === 0) {
      const heap = performance.memory?.usedJSHeapSize ?? null;
      if (heap != null && heap > heapPeak) heapPeak = heap;
      progress({ phase: 'write', written: out.written });
    }
  }
  out.writeMs = Math.round(performance.now() - t0);
  out.writeMiBPerSec = out.writeMs > 0 ? Math.round((out.written / MiB) / (out.writeMs / 1000)) : null;
  out.heapStart = heapStart;
  out.heapPeak = heapPeak;
  if (out.written !== TARGET) {
    await api.runtime.sendMessage({ type: 'staged_cancel', payload: { stageId: out.stageId } }).catch(() => null);
    return out;
  }
  progress({ phase: 'finish', written: out.written });
  const tFin = performance.now();
  const fin = await api.runtime.sendMessage({
    type: 'staged_finish',
    payload: { stageId: out.stageId, mimeType: 'video/mp4' },
  });
  out.finishMs = Math.round(performance.now() - tFin);
  if (!fin?.ok) {
    out.error = fin?.error?.message ?? 'staged_finish failed';
    return out;
  }
  out.sizeBytes = fin.data.sizeBytes;
  out.blobUrl = fin.data.blobUrl;
  progress({ phase: 'download', written: out.written });
  const tDl = performance.now();
  out.downloadId = await api.downloads.download({
    url: out.blobUrl,
    filename: 'broloader-scale25.mp4',
    conflictAction: 'uniquify',
    saveAs: false,
  });
  let download = null;
  const dlDeadline = Date.now() + 15 * 60 * 1000;
  while (Date.now() < dlDeadline) {
    const items = await api.downloads.search({ id: out.downloadId });
    const item = items?.[0];
    if (item && (item.state === 'complete' || item.state === 'interrupted')) {
      download = {
        state: item.state,
        bytes: item.bytes ?? item.bytesReceived ?? null,
        filename: item.filename ?? null,
        error: item.error ?? null,
      };
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  out.downloadMs = Math.round(performance.now() - tDl);
  out.download = download;
  progress({ phase: 'done', written: out.written });
  return out;
`;

async function scenarioScale(ctx) {
  const { ext, filesAfter, enterExt, memory } = ctx;
  await enterExt();
  // Chrome: offscreen-хост создаёт фон по первому STAGED_* из content script;
  // в scale сообщения шлёт service worker напрямую, поэтому документ поднимаем
  // заранее (тот же ensureOffscreen-контракт: BLOBS, offscreen.html).
  await ext.eval(`
    const api = globalThis.browser ?? globalThis.chrome;
    if (api.offscreen) {
      const exists = await api.offscreen.hasDocument();
      if (!exists) {
        await api.offscreen.createDocument({
          url: 'offscreen.html',
          reasons: ['BLOBS'],
          justification: 'Хранение staged-файла и blob-URL для сохранения без блокировки интерфейса',
        });
      }
    }
    return true;
  `);
  const stagingBefore = await ext.staging();
  const baseline = Date.now() - 1000;
  const mem = await memory();
  await ext.start(SCALE_BODY);
  let done = null;
  let progress = null;
  let peakStaging = { keys: [], bytes: 0 };
  let lastStagingPoll = 0;
  const deadline = Date.now() + 20 * 60 * 1000;
  while (Date.now() < deadline) {
    const kick = await ext.read(`
      const G = typeof window !== 'undefined' ? window : globalThis;
      return G.__extKick;
    `).catch(() => null);
    if (kick?.done) {
      done = kick;
      break;
    }
    const current = await ext.read(`
      const G = typeof window !== 'undefined' ? window : globalThis;
      return G.__scaleProgress;
    `).catch(() => null);
    if (current) progress = current;
    if (Date.now() - lastStagingPoll > 5000) {
      const snap = await ext.staging().catch(() => null);
      if (snap && (snap.keys.length > peakStaging.keys.length || snap.bytes > peakStaging.bytes)) {
        peakStaging = snap;
      }
      lastStagingPoll = Date.now();
    }
    await sleep(1000);
  }
  const peak = mem.stop();
  const value = done?.value ?? null;
  if (!value || done?.error || value.error) {
    return {
      ok: false,
      error: done?.error ?? value?.error ?? 'scale25: таймаут',
      value,
      progress,
      memory: peak,
      stagingBefore: stagingBefore?.keys ?? null,
    };
  }
  const files = await filesAfter(baseline, 120000);
  const file = files.length > 0 ? files.reduce((a, b) => (a.mtimeMs > b.mtimeMs ? a : b)) : null;
  const cleanup = await ext.kick(`
    const api = globalThis.browser ?? globalThis.chrome;
    const res = await api.runtime.sendMessage({
      type: 'staged_cancel',
      payload: { stageId: ${JSON.stringify(value.stageId)} },
    });
    let blobAlive = null;
    try {
      const response = await fetch(${JSON.stringify(value.blobUrl)});
      blobAlive = response.ok || response.status === 206;
    } catch {
      blobAlive = false;
    }
    return { res, blobAlive };
  `, { timeoutMs: 60000 });
  await sleep(1000);
  const stagingAfter = await ext.staging();
  const inProgress = await inProgressDownloads(ext);
  const cleanupValue = cleanup?.value ?? null;
  const sizeOk = Boolean(file) && file.size === SCALE_TARGET;
  const nameOk = Boolean(file) && /\.mp4$/i.test(file.name);
  const cleanupOk = cleanupValue?.res?.ok === true && cleanupValue.blobAlive === false;
  const stagingOk = stagingAfter.keys.length === 0;
  const downloadsOk = Array.isArray(inProgress) && inProgress.length === 0;
  // Firefox клонирует сообщения через IPC и освобождает их сборщиком мусора
  // с задержкой: замер T14.4 на 2,5 ГиБ (бинарный чанк 1 МиБ) дал пик
  // дерева процессов ~1,5× файла, после GC RSS возвращается к базовому.
  // Порог как у big — не больше 2× файла + 512 МиБ: он ловит реальное
  // удержание (без flush OPFS давал ~10 ГиБ), а не задержку GC.
  const memoryOk = peak.delta == null || peak.delta < 2 * SCALE_TARGET + 512 * 1024 * 1024;
  return {
    ok: Boolean(file) && sizeOk && nameOk
      && value.written === SCALE_TARGET
      && value.download?.state === 'complete'
      && value.sizeBytes === SCALE_TARGET
      && cleanupOk && stagingOk && downloadsOk && memoryOk,
    target: SCALE_TARGET,
    written: value.written,
    writeMs: value.writeMs ?? null,
    writeMiBPerSec: value.writeMiBPerSec ?? null,
    finishMs: value.finishMs ?? null,
    downloadMs: value.downloadMs ?? null,
    download: value.download ?? null,
    file: file ? { name: file.name, size: file.size } : null,
    sizeOk,
    nameOk,
    cleanup: cleanupValue,
    cleanupOk,
    stagingBefore: stagingBefore?.keys ?? null,
    peakStaging: { keys: peakStaging.keys, bytes: peakStaging.bytes },
    stagingAfter: { keys: stagingAfter.keys, bytes: stagingAfter.bytes },
    inProgress,
    heap: { start: value.heapStart ?? null, peak: value.heapPeak ?? null },
    memory: peak,
    memoryOk,
    progress,
  };
}

const SCENARIOS = [
  { id: 'big', title: 'крупное видео: staging растёт → пуст после done', run: scenarioBig },
  { id: 'cancel', title: 'отмена посреди загрузки: staging пуст сразу', run: scenarioCancel },
  { id: 'reload', title: 'перезагрузка посреди загрузки: задача снята, staging пуст, файла нет', run: scenarioReload },
  { id: 'error', title: 'сбой потока: терминал, staging пуст, job.error в кольце', run: scenarioError },
  { id: 'scale', title: '2,5 ГиБ через staged-мост: фактическая запись на диск, память, очистка', run: scenarioScale },
];

// --- Chromium ----------------------------------------------------------------

async function runChromium(opts, report) {
  const section = { binary: opts.binary, scenarios: [], ok: false };
  const port = await freePort();
  await mkdir(TMP, { recursive: true });
  const profileDir = await mkdtemp(path.join(TMP, 'broloader-staging-c-'));
  const downloadDir = await mkdtemp(path.join(TMP, 'broloader-staging-dl-'));
  await mkdir(SHOTS, { recursive: true });

  const child = spawn(opts.binary, [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    `--load-extension=${DIST}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--force-device-scale-factor=1',
    '--window-size=1440,900',
    '--lang=ru-RU',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    'about:blank',
  ], { stdio: 'ignore' });

  let browserCdp = null;
  let pageCdp = null;
  let extTab = null;
  try {
    const version = await waitForBrowser(port);
    if (!version) throw new Error('Brave не поднялся за 45 с');
    browserCdp = await connectWs(version.webSocketDebuggerUrl);
    await browserCdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });

    const targets0 = await httpJson(port, '/json/list');
    let pageTarget = targets0.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!pageTarget) {
      const { targetId } = await browserCdp.send('Target.createTarget', { url: 'about:blank' });
      pageTarget = (await httpJson(port, '/json/list')).find((t) => t.id === targetId);
    }
    if (!pageTarget?.webSocketDebuggerUrl) throw new Error('нет page-таргета');
    pageCdp = await connectWs(pageTarget.webSocketDebuggerUrl);
    await pageCdp.send('Page.enable');
    await pageCdp.send('Runtime.enable');
    await pageCdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });

    const js = makeEval(pageCdp);
    const extId = await findExtensionId(browserCdp, port);
    if (!extId) throw new Error('расширение не найдено среди таргетов');

    // Параллельная вкладка popup: тот же origin → тот же OPFS-корень.
    const { targetId: extTargetId } = await browserCdp.send('Target.createTarget', {
      url: `chrome-extension://${extId}/popup.html`,
    });
    const extWs = await pollUntil(15000, async () => {
      const list = await httpJson(port, '/json/list');
      const t = list.find((x) => x.id === extTargetId && x.webSocketDebuggerUrl);
      return t ? t.webSocketDebuggerUrl : undefined;
    });
    const extCdp = await connectWs(extWs);
    await extCdp.send('Runtime.enable');
    const extJs = makeEval(extCdp);
    await pollUntil(15000, async () => (
      ((await extJs('return document.readyState;')) === 'complete' ? true : undefined)
    ), { interval: 300 });
    extTab = { targetId: extTargetId, cdp: extCdp };

    // Service worker расширения: STAGED_* из него идут только в offscreen
    // (свой контекст сообщение не получает), тогда как из вкладки popup
    // их приняли бы и фон, и offscreen — двойная запись (T14.4 scale).
    await extJs(`
      const api = globalThis.browser ?? globalThis.chrome;
      await api.runtime.sendMessage({ type: 'ping', payload: {} });
      return true;
    `).catch(() => null);
    const swWs = await pollUntil(15000, async () => {
      const list = await httpJson(port, '/json/list');
      const sw = list.find((t) => t.type === 'service_worker' && (t.url ?? '').startsWith(`chrome-extension://${extId}/`));
      return sw?.webSocketDebuggerUrl ?? undefined;
    }, { interval: 300 });
    let swCdp = null;
    let swJs = null;
    if (swWs) {
      swCdp = await connectWs(swWs);
      await swCdp.send('Runtime.enable');
      swJs = makeEval(swCdp);
      extTab.swCdp = swCdp;
    }

    const stateOf = makeStateOf(js);
    const { openList, closeList } = makeListTools({ js });
    let lastLoadTs = -1;
    pageCdp.on('Page.loadEventFired', (params) => { lastLoadTs = params.timestamp ?? Date.now() / 1000; });
    // Перезагрузка того же href: ждём именно новый load-событие ( Page.navigate
    // на тот же URL иначе не отличим от «страница ещё не сменилась»).
    const navigate = async (url, timeoutMs = 120000) => {
      const before = lastLoadTs;
      await pageCdp.send('Page.navigate', { url });
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (lastLoadTs > before) return true;
        await sleep(120);
      }
      return false;
    };
    await openWatchPage({ js, navigate, videoId: VIDEO });
    await waitIdle(stateOf);

    const ctx = {
      browser: 'chromium',
      js,
      stateOf,
      openList,
      closeList,
      navigate,
      memory: () => startMemorySampler(child.pid),
      filesAfter: (baseline, timeoutMs) => filesAfter(downloadDir, baseline, timeoutMs),
      shot: async (stage) => {
        const { data } = await pageCdp.send('Page.captureScreenshot', { format: 'png' });
        const file = path.join(SHOTS, `t9.6-chromium-1440-${stage}.png`);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, Buffer.from(data, 'base64'));
        return path.relative(ROOT, file);
      },
      ext: {
        js: extJs,
        staging: stagingReader(extJs, 'await'),
        send: bgSend(extJs, 'await'),
        eval: extEval(extJs, 'await'),
        kick: (body, options) => kickExt(swJs ?? extJs, body, options),
        start: (body) => startKick(swJs ?? extJs, body),
        read: (script) => (swJs ?? extJs)(script),
      },
      enterWatch: async () => { /* вкладка YouTube одна и уже на месте */ },
      enterExt: async () => { /* вкладка popup открыта параллельно */ },
    };

    for (const testCase of SCENARIOS) {
      if (opts.only && !opts.only.includes(testCase.id)) continue;
      const t0 = Date.now();
      console.error(`[chromium/${testCase.id}] ${testCase.title} — пошёл`);
      let result;
      try {
        result = await testCase.run(ctx);
      } catch (error) {
        result = { ok: false, error: String(error?.stack ?? error) };
      }
      const entry = { id: testCase.id, title: testCase.title, ms: Date.now() - t0, ...result };
      section.scenarios.push(entry);
      console.error(`[chromium/${testCase.id}] ${entry.ok ? 'OK' : 'ПРОВАЛ'} за ${entry.ms} мс`);
    }

    await ctx.shot('final').catch(() => null);
    section.finalStaging = await ctx.ext.staging();
    section.ok = section.scenarios.length === (opts.only?.length ?? SCENARIOS.length)
      && section.scenarios.every((s) => s.ok === true)
      && section.finalStaging.keys.length === 0;
  } finally {
    extTab?.swCdp?.close();
    extTab?.cdp.close();
    pageCdp?.close();
    browserCdp?.close();
    child.kill('SIGTERM');
    await sleep(600);
    if (child.exitCode === null) child.kill('SIGKILL');
    if (!opts.keepProfile) {
      await rm(profileDir, { recursive: true, force: true }).catch(() => {});
      await rm(downloadDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  report.chromium = section;
  return section;
}

// --- Firefox -----------------------------------------------------------------

async function runFirefox(opts, report) {
  const section = { scenarios: [], ok: false };
  const shotPrefix = path.join(ROOT, 'dist', 'screenshots', 't9.6-firefox-1440');
  const ff = await launchFirefox({ jobProfile: true, shotPrefix });
  const { gdPort, sessionId, saveShot, profileDir, addonId } = ff;
  // Две вкладки: watch (YouTube, пайплайн живёт в content script и умирает
  // вместе с ней — уводить её на popup.html нельзя) и ext (popup.html,
  // читает OPFS-каталог staging). Marionette работает с текущей вкладкой,
  // поэтому каждый вызов переключается на нужную (T14.4).
  const w = (method, endpoint, body, timeoutMs = 60000) =>
    wd(gdPort, method, `/session/${sessionId}${endpoint}`, body, timeoutMs);
  const watchHandle = (await w('GET', '/window/handles'))[0];
  const created = await w('POST', '/window/new', { type: 'tab' });
  const extHandle = created?.handle ?? created?.value?.handle;
  if (!watchHandle || !extHandle) throw new Error('Firefox не открыл вторую вкладку для popup.html');
  let current = watchHandle;
  const switchTo = async (handle) => {
    if (current === handle) return;
    await w('POST', '/window', { handle });
    current = handle;
  };
  const watchJs = async (script, args = []) => {
    await switchTo(watchHandle);
    return w('POST', '/execute/sync', { script, args });
  };
  const watchNavigate = async (url, timeoutMs = 60000) => {
    await switchTo(watchHandle);
    return w('POST', '/url', { url }, timeoutMs);
  };
  const extJs = async (script, args = []) => {
    await switchTo(extHandle);
    return w('POST', '/execute/sync', { script, args });
  };
  const extNavigate = async (url, timeoutMs = 60000) => {
    await switchTo(extHandle);
    return w('POST', '/url', { url }, timeoutMs);
  };
  try {
    const stateOf = makeStateOf(watchJs);
    const { openList, closeList } = makeListTools({ js: watchJs });
    const extHref = await addonPageUrl({ profileDir, addonId, js: extJs, navigate: extNavigate });
    const enterExt = async () => {
      await switchTo(extHandle);
      return extHref;
    };
    const enterWatch = async () => {
      await switchTo(watchHandle);
      const href = String((await watchJs('return location.href')) ?? '');
      if (!href.includes(`v=${VIDEO}`)) await openWatchPage({ js: watchJs, navigate: watchNavigate, videoId: VIDEO });
      await waitIdle(stateOf);
      return href;
    };

    const ctx = {
      browser: 'firefox',
      js: watchJs,
      stateOf,
      openList,
      closeList,
      navigate: (url) => watchNavigate(url, 120000),
      memory: () => startMemorySampler(ff.browserPid),
      filesAfter: (baseline, timeoutMs) => filesAfter(ff.downloadDir, baseline, timeoutMs),
      shot: (stage) => saveShot(stage),
      ext: {
        js: extJs,
        staging: stagingReader(extJs, 'poll'),
        send: bgSend(extJs, 'poll'),
        eval: extEval(extJs, 'poll'),
        kick: (body, options) => kickExt(extJs, body, options),
        start: (body) => startKick(extJs, body),
        read: (script) => extJs(script),
      },
      enterWatch,
      enterExt,
    };

    for (const testCase of SCENARIOS) {
      if (opts.only && !opts.only.includes(testCase.id)) continue;
      const t0 = Date.now();
      console.error(`[firefox/${testCase.id}] ${testCase.title} — пошёл`);
      let result;
      try {
        result = await testCase.run(ctx);
      } catch (error) {
        result = { ok: false, error: String(error?.stack ?? error) };
      }
      const entry = { id: testCase.id, title: testCase.title, ms: Date.now() - t0, ...result };
      section.scenarios.push(entry);
      console.error(`[firefox/${testCase.id}] ${entry.ok ? 'OK' : 'ПРОВАЛ'} за ${entry.ms} мс`);
    }

    await enterExt();
    await ctx.shot('final').catch(() => null);
    section.finalStaging = await ctx.ext.staging();
    section.ok = section.scenarios.length === (opts.only?.length ?? SCENARIOS.length)
      && section.scenarios.every((s) => s.ok === true)
      && section.finalStaging.keys.length === 0;
  } finally {
    await shutdownFirefox({ gdPort, sessionId, gecko: ff.gecko, profileDir, downloadDir: ff.downloadDir, keepProfile: opts.keepProfile });
  }
  report.firefox = section;
  return section;
}

// --- Прогон ------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const report = {
    startedAt: new Date().toISOString(),
    only: opts.only,
    chromium: null,
    firefox: null,
    ok: false,
  };
  await mkdir(SHOTS, { recursive: true });

  if (opts.browser === 'all' || opts.browser === 'chromium') await runChromium(opts, report);
  if (opts.browser === 'all' || opts.browser === 'firefox') await runFirefox(opts, report);

  const parts = [report.chromium, report.firefox].filter(Boolean);
  report.ok = parts.length > 0 && parts.every((s) => s.ok === true);
  report.finishedAt = new Date().toISOString();

  const reportPath = opts.report ?? path.join(SHOTS, 't9.6-staging.json');
  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.error(`отчёт: ${reportPath}; ok: ${report.ok}`);
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}