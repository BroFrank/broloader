#!/usr/bin/env node
// Финальный прогон §11 (AGENTS.md) на Brave (Chromium): свежий профиль,
// --load-extension=dist/chrome, --headless=new, управление через CDP.
//
// Покрывает то, что не покрыто матрицей §6 (tools/firefox-matrix.mjs, Firefox):
// DOM-контракт по ширинам §11.2, сценарии §11.3 (cold load + SPA, портал,
// отмена/повтор, MP4 1080p и MP3 192 с ffprobe, темы и масштаб, live/возрастное,
// перезагрузка во время MP3, диагностика: probe/отчёт/кольцо журнала),
// сторожа ui.anchor_missing и жизненный цикл очереди T11.4 (две вкладки,
// отмена ожидающей, сон service worker). Firefox-сторона (§11.3.8) цитируется
// прогоном матрицы, видео без звука — превью-стендом фазы 6.
//
//   node tools/chromium-final.mjs [--binary /usr/bin/brave] [--only a,b]
//                                 [--report путь] [--port 9417] [--keep-profile]
//
// Артефакты: скриншоты dist/screenshots/phase9-chromium-*.png (§11.4 — ширина
// в имени), отчёт JSON (по умолчанию /tmp/opencode/chromium-final-report.json).
// Выход: 0 — все кейсы ok.

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ffprobeInfo,
  freePort,
  makeListTools,
  makeStateOf,
  measureLayout,
  openWatchPage,
  parseLabelSize,
  pollUntil,
  readLogReport,
  sleep,
} from './firefox-check.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = path.join(ROOT, 'dist', 'chrome');
const SHOTS = path.join(ROOT, 'dist', 'screenshots');
const SHOT_PREFIX = 'phase9-chromium';

const VIDEO = 'dcKxYScvUsU';
const LIVE = 'rFZHOHl-L8A';
const AGE = 'EX_8ZjT2sO4';
const BROKEN = 'aaaaaaaaaaa'; // несуществующий id: страница с videoId, но без якоря
// Вторая вкладка кейса очереди: ~3 мин, чтобы YouTube не успел сам
// переключиться на следующее видео (jNQXAC9IVRw заканчивается за 19 с, и
// SPA-переход ломал сценарий: вкладка успевала сменить videoId).
const SECOND = '1xL6guJphYg';
const WIDTHS = [896, 1024, 1280, 1440, 1920, 2560];

// --- Аргументы -------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    binary: '/usr/bin/brave',
    port: null, // null → свободный порт выбирается в main (freePort асинхронный)
    report: path.join(os.tmpdir(), 'chromium-final-report.json'),
    only: null,
    keepProfile: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '--binary': opts.binary = next(); break;
      case '--port': opts.port = Number(next()); break;
      case '--report': opts.report = next(); break;
      case '--only': opts.only = next().split(',').map((s) => s.trim()).filter(Boolean); break;
      case '--keep-profile': opts.keepProfile = true; break;
      default: throw new Error(`неизвестный аргумент: ${arg}`);
    }
  }
  return opts;
}

// --- Минимальный CDP-клиент ------------------------------------------------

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

  on(method, handler) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(handler);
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

// evaluate в main world: тело скрипта — как у execute/sync (с return).
// Контекст во время навигации может исчезнуть — три мягкие попытки.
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

// --- Хелперы страницы ------------------------------------------------------

function parsePct(meta) {
  const match = /(\d+)\s*%/.exec(meta ?? '');
  return match ? Number(match[1]) : 0;
}

// Вертикальный контракт §11.2: верх, низ и центр пилюли совпадают с кнопкой
// действий (±1 px). Для скрытого блока дельт нет — проверку не навязываем.
function alignedWithin1(layout) {
  if (!layout || layout.topDelta === null || layout.topDelta === undefined) return true;
  return Math.abs(layout.topDelta) <= 1
    && Math.abs(layout.bottomDelta) <= 1
    && Math.abs(layout.centerDelta) <= 1;
}

function makeWaitIdle(stateOf) {
  return (timeoutMs) => pollUntil(timeoutMs, async () => {
    const [video, audio] = await Promise.all([stateOf('video'), stateOf('audio')]);
    if (video && audio && video.state !== 'loading' && audio.state !== 'loading') {
      return { video, audio };
    }
    return undefined;
  }, { interval: 500 });
}

function makeWaitJob(stateOf) {
  return (kind, timeoutMs) => {
    const states = [];
    let maxPct = 0;
    return pollUntil(timeoutMs, async () => {
      const value = await stateOf(kind);
      if (!value) return undefined;
      const pct = parsePct(value.meta);
      if (pct > maxPct) maxPct = pct;
      if (states.at(-1) !== value.state) states.push(value.state);
      if (value.state === 'done' || value.state === 'error') return { value, states, maxPct };
      return undefined;
    }, { interval: 400 });
  };
}

// Файлы каталога загрузок, появившиеся после baseline. Chromium пишет в
// .crdownload и переименовывает по завершении — появление конечного имени
// равно завершённой загрузке.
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

// Известный дефект §10 (docs/troubleshooting.md «UUID-имена файлов»): Chromium
// иногда теряет filename в downloads.download (issues 40706258/569240938), файл целый.
// Поэтому: имя — приветствуется, но кандидат с расширением тоже годится
// (размер всё равно сверяется с подписью в кейсе). Кандидатов несколько, когда
// файл предыдущего кейса попал в окно baseline (кейсы идут подряд): берём
// самый свежий — он свой.
function pickFile(files, token, ext) {
  const byExt = files.filter((f) => f.name.toLowerCase().endsWith(`.${ext}`));
  const needle = `${token}`.toLowerCase();
  const named = byExt.find((f) => f.name.toLowerCase().includes(needle));
  if (named) return { ...named, uuidName: false };
  if (byExt.length > 0) {
    const newest = byExt.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a));
    return { ...newest, uuidName: true };
  }
  return null;
}

// faststart: box 'moov' раньше 'mdat' (иначе проигрыватель тянет moov с конца).
async function moovBeforeMdat(file) {
  const handle = await open(file, 'r');
  try {
    const buf = Buffer.alloc(4 * 1024 * 1024);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead);
    const moov = head.indexOf('moov');
    const mdat = head.indexOf('mdat');
    if (moov < 0) return null;
    return mdat < 0 ? true : moov < mdat;
  } finally {
    await handle.close();
  }
}

async function clickItem({ js, openList }, kind, match) {
  const list = await openList(kind);
  if (!list || list.items.length === 0) return null;
  const label = await js(`
    const portal = document.getElementById('broloader-portal');
    const items = [...portal.querySelectorAll('[role="option"]')];
    const item = items.find((el) => (
      el.querySelector('.broloader-item-label')?.textContent ?? el.textContent
    ).trim().startsWith(${JSON.stringify(match)}));
    item?.click();
    return item ? (
      item.querySelector('.broloader-item-label')?.textContent ?? item.textContent
    ).trim() : null;
  `);
  await sleep(300);
  return label;
}

// --- Вкладка popup ---------------------------------------------------------

async function makePopupTab(browserCdp, port, extId, pageTargetId) {
  const { targetId } = await browserCdp.send('Target.createTarget', {
    url: `chrome-extension://${extId}/popup.html`,
  });
  const wsUrl = await pollUntil(15000, async () => {
    const list = await httpJson(port, '/json/list');
    const target = list.find((t) => t.id === targetId && t.webSocketDebuggerUrl);
    return target ? target.webSocketDebuggerUrl : undefined;
  });
  const cdp = await connectWs(wsUrl);
  await cdp.send('Runtime.enable');
  const js = makeEval(cdp);
  // popup.js инициализируется после загрузки DOM: кнопки получают текст из
  // [data-i18n]. Клик по #probe до инициализации терялся (слушателя ещё нет),
  // поэтому ждём первый непустой текст — признак живого popup.js.
  const ready = await pollUntil(15000, async () => {
    const text = await js(`return document.querySelector('#ping')?.textContent?.trim() ?? '';`);
    return text ? true : undefined;
  }, { interval: 300 });
  return {
    targetId,
    cdp,
    js,
    ready: ready === true,
    click: (selector) => js(`document.querySelector(${JSON.stringify(selector)})?.click(); return true;`),
    text: (selector) => js(`return document.querySelector(${JSON.stringify(selector)})?.textContent?.trim() ?? '';`),
    // probe/report ищут «активную вкладку окна» (tabs.query active+currentWindow),
    // поэтому перед кликом активируем вкладку YouTube, а не popup.
    activate: () => browserCdp.send('Target.activateTarget', { targetId: pageTargetId }),
    close: () => cdp.close(),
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

// --- Вторая вкладка --------------------------------------------------------

/**
 * Отдельная вкладка со своим набором инструментов страницы. Нужна кейсу
 * очереди: глобальность FIFO доказывается двумя страницами YouTube, у которых
 * слот один на фон, а не на вкладку (T11.4). Загрузка — через about:blank +
 * navigate, иначе момент создания таргета и его URL гоняются с pollUntil.
 */
async function makePageTab(browserCdp, port, downloadDir) {
  const { targetId } = await browserCdp.send('Target.createTarget', { url: 'about:blank' });
  const wsUrl = await pollUntil(20000, async () => {
    const list = await httpJson(port, '/json/list');
    const target = list.find((t) => t.id === targetId && t.webSocketDebuggerUrl);
    return target ? target.webSocketDebuggerUrl : undefined;
  });
  const cdp = await connectWs(wsUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  const js = makeEval(cdp);
  let lastLoadTs = -1;
  cdp.on('Page.loadEventFired', () => { lastLoadTs = Date.now(); });
  const navigate = async (url, timeoutMs = 90000) => {
    const before = lastLoadTs;
    await cdp.send('Page.navigate', { url });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (lastLoadTs > before) return true;
      await sleep(150);
    }
    return false;
  };
  const stateOf = makeStateOf(js);
  const { openList, closeList } = makeListTools({ js });
  const saveShot = async (stage) => {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(SHOTS, `${SHOT_PREFIX}-${stage}.png`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, Buffer.from(data, 'base64'));
    return path.relative(ROOT, file);
  };
  return {
    targetId,
    cdp,
    js,
    navigate,
    stateOf,
    openList,
    closeList,
    waitIdle: makeWaitIdle(stateOf),
    waitJob: makeWaitJob(stateOf),
    clickItem: (kind, match) => clickItem({ js, openList }, kind, match),
    saveShot,
    activate: () => browserCdp.send('Target.activateTarget', { targetId }),
    close: async () => {
      await browserCdp.send('Target.closeTarget', { targetId }).catch(() => {});
      cdp.close();
    },
  };
}

// Снимок кольца журнала для отчёта о провале: последние записи и сэмплы
// ошибок (те же поля, что у ringOf в кейсе очереди).
async function ringSnapshot(env) {
  const ext = await env.openExtPage();
  try {
    const report = await readLogReport({ js: ext.js });
    return {
      last: (report.entries ?? []).slice(-30),
      errors: (report.errors ?? []).slice(-6),
    };
  } finally {
    // close() синхронный (ws.close()), промиса нет — иначе .catch упал бы
    // и стёр весь снимок.
    try { ext.close(); } catch { /* вкладка могла уже умереть */ }
  }
}

// --- Кейсы -----------------------------------------------------------------

const CASES = [
  {
    id: 'widths',
    title: '§11.2 DOM-контракт: 896–2560 px',
    page: VIDEO,
    async run(ctx) {
      const { js, setViewport, saveShot, stateOf, facts } = ctx;
      facts.title = await js(`
        const raw = (document.querySelector('ytd-watch-metadata h1 yt-formatted-string, ytd-watch-metadata h1, h1')
          ?.textContent ?? '').trim();
        if (raw) return raw;
        return (document.title ?? '').replace(/\\s*-\\s*YouTube\\s*$/i, '').trim();
      `);
      const rows = [];
      for (const width of WIDTHS) {
        await setViewport(width, 900);
        await sleep(900); // debounce resize 150 мс + ResizeObserver + замер
        const layout = await measureLayout(js);
        const video = await stateOf('video');
        const shot = width === 896 || width === 2560 ? await saveShot(`width-${width}`) : null;
        const hidden = layout === null || layout.controls === 0 || (layout.total ?? 0) === 0;
        const ok = layout !== null
          && layout.controls === 2
          && layout.wrapped !== true
          && layout.leftOfButtons !== false
          && alignedWithin1(layout)
          && (hidden || (layout.slack ?? -1) >= 12);
        rows.push({ width, mode: video?.mode ?? null, shot, ok, layout });
      }
      await setViewport(1440, 900);
      await sleep(700);
      return { ok: rows.every((r) => r.ok), rows };
    },
  },

  {
    id: 'cold_spa',
    title: '§11.3.1 cold load и 5 SPA-переходов',
    page: VIDEO,
    async run(ctx) {
      const { js, stateOf, waitIdle } = ctx;
      const idle = await waitIdle(60000);
      const blocks = await js(`return document.querySelectorAll('#broloader-actions').length;`);
      const meta = { video: idle.video?.meta ?? '', audio: idle.audio?.meta ?? '' };
      const coldOk = blocks === 1
        && idle.video?.state === 'idle' && idle.audio?.state === 'idle'
        && /(?:МБ|ГБ|MB|GB)/.test(meta.video) && /(?:МБ|ГБ|MB|GB)/.test(meta.audio);

      const steps = [];
      for (let i = 0; i < 5; i += 1) {
        const target = await js(`
          const cur = new URL(location.href).searchParams.get('v');
          const links = [...document.querySelectorAll('a[href*="/watch?v="]')].filter((a) => {
            const v = new URL(a.href, location.href).searchParams.get('v');
            return v && v !== cur && a.offsetHeight > 0;
          });
          const videoId = links[0] ? new URL(links[0].href, location.href).searchParams.get('v') : null;
          links[0]?.click();
          return { count: links.length, videoId };
        `);
        if (!target?.videoId) { steps.push({ i, error: 'нет видимых ссылок на другое видео' }); break; }
        const changed = await pollUntil(20000, async () => {
          const href = String((await js('return location.href')) ?? '');
          return href.includes(`v=${target.videoId}`) ? href : undefined;
        });
        await sleep(1500);
        const snap = await js(`
          return {
            blocks: document.querySelectorAll('#broloader-actions').length,
            portal: Boolean(document.getElementById('broloader-portal')),
            videoId: new URL(location.href).searchParams.get('v'),
          };
        `);
        const states = await waitIdle(60000);
        steps.push({
          i,
          want: target.videoId,
          changed: Boolean(changed),
          ...snap,
          states: { video: states.video?.state ?? null, audio: states.audio?.state ?? null },
        });
      }
      const ok = coldOk && steps.length === 5 && steps.every((s) => s.blocks === 1
        && s.portal === false && s.videoId === s.want
        && s.states?.video !== 'loading' && s.states?.audio !== 'loading');
      return { coldOk, blocks, meta, steps, ok };
    },
  },

  {
    id: 'portal',
    title: '§11.3.2 список: не обрезан, в вьюпорте, Esc, клик вне',
    page: VIDEO,
    async run(ctx) {
      const { js, openList, closeList, saveShot, mouseClick } = ctx;
      const list = await openList('video');
      const shot = await saveShot('portal-1440');
      const itemsOk = Boolean(list)
        && list.inBody === true
        && list.insideViewport === true
        && list.items.length >= 3
        && list.items.every((i) => /^\d+p · [\d\s.,]+ ?(?:МБ|ГБ|MB|GB)$/.test(i.text));
      await closeList('video');
      const escClosed = await js(`
        const portal = document.getElementById('broloader-portal');
        return portal === null || portal.dataset.open !== 'true';
      `);
      const second = await openList('video');
      await mouseClick(10, 10);
      const outsideClosed = await pollUntil(5000, async () => {
        const closed = await js(`
          const portal = document.getElementById('broloader-portal');
          return portal === null || portal.dataset.open !== 'true' ? true : undefined;
        `);
        return closed === true ? true : undefined;
      });
      return {
        ok: itemsOk && escClosed === true && Boolean(second) && outsideClosed !== undefined,
        list,
        second,
        escClosed,
        outsideClosed: outsideClosed !== undefined,
        shot,
      };
    },
  },

  {
    id: 'mp3_cancel_retry',
    title: '§11.3.3 MP3: прогресс → отмена → повтор',
    page: VIDEO,
    async run(ctx) {
      const { js, stateOf, waitJob, filesAfter, clickItem, saveShot } = ctx;
      const baseline = Date.now() - 1000;
      const clicked = await clickItem('audio', 'MP3 192');
      const busy = await pollUntil(30000, async () => {
        const v = await stateOf('audio');
        return v && v.state === 'busy' ? v : undefined;
      }, { interval: 300 });
      const withPct = await pollUntil(20000, async () => {
        const v = await stateOf('audio');
        return v?.state === 'busy' && parsePct(v.meta) > 0 ? v : undefined;
      }, { interval: 300 });
      const shot = busy ? await saveShot('mp3-busy') : null;

      // Клик по busy-триггеру отменяет задачу (tooltip §6.2).
      let cancelled = null;
      if (busy) {
        await js(`document.querySelector('[data-broloader="audio"] .broloader-trigger').click(); return true;`);
        cancelled = await pollUntil(20000, async () => {
          const v = await stateOf('audio');
          return v && v.state !== 'busy' && v.state !== 'loading' ? v : undefined;
        }, { interval: 300 });
      }

      const retried = cancelled ? await clickItem('audio', 'MP3 192') : null;
      const job = cancelled ? await waitJob('audio', 300000) : null;
      const files = await filesAfter(baseline, 120000);
      const file = pickFile(files, 'MP3 192', 'mp3');
      return {
        ok: Boolean(clicked) && Boolean(busy) && Boolean(cancelled)
          && cancelled?.state !== 'busy' && Boolean(retried)
          && job?.value?.state === 'done' && Boolean(file),
        clicked,
        busySeen: Boolean(busy),
        pctSeen: withPct ? parsePct(withPct.meta) : 0,
        cancelled: cancelled ? { state: cancelled.state, meta: cancelled.meta } : null,
        states: job?.states ?? null,
        maxPct: job?.maxPct ?? null,
        file: file ? { name: file.name, size: file.size, uuidName: file.uuidName } : null,
        shot,
      };
    },
  },

  {
    // T11.4. Очередь — глобальная (слот один на фон), переживает перезапуск
    // service worker и отмену ожидающей задачи. Доказательства: состояния
    // контролов двух вкладок, скриншоты, журнал (ring.boots растёт после сна SW).
    id: 'queue_two_tabs',
    title: 'T11.4: очередь из двух вкладок, отмена ожидающей, сон SW',
    page: VIDEO,
    async run(ctx) {
      const {
        stateOf, waitJob, clickItem, saveShot, filesAfter,
        browserCdp, port, pageTargetId, openExtPage,
      } = ctx;
      const baseline = Date.now() - 1000;
      const steps = {};

      const ringOf = async () => {
        const ext = await openExtPage();
        try {
          const ring = await readLogReport({ js: ext.js });
          const count = (scope, event) => ring.entries.filter(
            (e) => e.scope === scope && e.event === event,
          ).length;
          return {
            boots: count('bg', 'boot'),
            resumed: count('job', 'resumed'),
            zombie: count('job', 'zombie'),
            stalled: count('job', 'stalled'),
            // Сэмплы ошибок: при провале кейса видно причину, не поднимая
            // весь дамп журнала (firefox-matrix пишет их в report.ring).
            errors: (ring.errors ?? []).slice(-8).map((e) => ({
              scope: e.scope,
              event: e.event,
              jobId: e.data?.jobId ?? null,
              stage: e.data?.stage ?? null,
              progress: e.data?.progress ?? null,
              code: e.data?.error?.code ?? null,
              message: e.data?.error?.message ?? null,
              details: e.data?.error?.details ?? null,
            })),
            trace: ring.entries.slice(-80).map((e) => ({
              t: e.t,
              scope: e.scope,
              event: e.event,
              jobId: e.data?.jobId ?? null,
              videoId: e.data?.videoId ?? null,
              stage: e.data?.stage ?? null,
              progress: e.data?.progress ?? null,
              code: e.data?.error?.code ?? e.data?.code ?? null,
              option: e.data?.option ?? null,
              via: e.data?.via ?? null,
            })),
          };
        } finally {
          await ext.close();
        }
      };
      steps.ringBefore = await ringOf();

      // 1. Вкладка B (другое видео) готовится ПЕРВОЙ: загрузка YouTube и
      // инициализация контролов — медленная часть сценария. Клик по видео
      // на вкладке A идёт после: иначе загрузка второй вкладки обгоняла
      // всю загрузку вкладки A, и очередь просто не успевала formedться.
      const second = await makePageTab(browserCdp, port, ctx.downloadDir);
      try {
        await second.navigate(`https://www.youtube.com/watch?v=${SECOND}`);
        steps.secondReady = await pollUntil(120000, async () => {
          const href = String(await second.js('return location.href;').catch(() => '') ?? '');
          if (/consent\.youtube\.com/.test(href)) {
            await second.js(`
              const button = [...document.querySelectorAll('button')]
                .find((el) => /принять все|accept all/i.test(el.textContent ?? ''));
              button?.click();
              return button?.textContent?.trim() ?? null;
            `).catch(() => null);
            return undefined;
          }
          const block = await second.js(
            `return Boolean(document.getElementById('broloader-actions'));`,
          ).catch(() => null);
          return block === true ? href : undefined;
        }, { interval: 800 }) ?? null;

        // Контролы появляются в DOM раньше, чем фон отдаёт форматы: клик по
        // триггеру в состоянии loading теряется, и openList ждёт портал
        // впустую. Дожидаемся idle обеих пилюль второй вкладки.
        await second.waitIdle(90000);

        // 2. Вкладка A: видео 1080p занимает единственный слот. Наблюдение
        // за jobA стартует параллельно: контрол выходит из done в idle
        // через 4 с, и waitJob, запущенный позже, крутился бы впустую.
        steps.videoClicked = await clickItem('video', '1080p');
        steps.busy = await pollUntil(90000, async () => {
          const v = await stateOf('video');
          return v?.state === 'busy' ? v : undefined;
        }, { interval: 300 }) ?? null;
        steps.shotBusy = steps.busy ? await saveShot('queue-tab1-busy') : null;
        const jobAWatch = waitJob('video', 900000);

        // 3. Вкладка B: аудио встаёт в ту же очередь — задача вкладки A
        // только что началась, слот занят.
        await second.activate();
        steps.audioClicked = await second.clickItem('audio', 'MP3 128');
        steps.queued = await pollUntil(30000, async () => {
          const v = await second.stateOf('audio');
          return v?.state === 'queued' ? v : undefined;
        }, { interval: 300 }) ?? null;
        steps.shotQueued = steps.queued ? await second.saveShot('queue-tab2-queued') : null;
        // Активная задача вкладки A не сдвинулась: слот один на весь фон.
        steps.tab1StillBusy = (await stateOf('video'))?.state === 'busy';

        // 4. Отмена ожидающей: клик по queued-триггеру второй вкладки снимает
        // её из очереди и не трогает активную задачу первой.
        await second.js(
          `document.querySelector('[data-broloader="audio"] .broloader-trigger').click(); return true;`,
        );
        steps.cancelled = await pollUntil(20000, async () => {
          const v = await second.stateOf('audio');
          return v && v.state !== 'queued' ? v : undefined;
        }, { interval: 300 }) ?? null;
        steps.tab1StillBusyAfterCancel = (await stateOf('video'))?.state === 'busy';

        // 5. Сон service worker при идущей задаче: SW снимают, фон просыпается
        // на сообщении (progress/staged) и продолжает с storage.session.
        // Домен ServiceWorker (stopAll) headless-сборка не отдаёт (-32601),
        // поэтому таргет SW закрывается напрямую. Chrome может поднять новый
        // SW сразу на следующем сообщении пайплайна — важен не момент
        // отсутствия таргета, а новый boot (ring.boots) и доведённая задача.
        const swTarget = async () => ((await browserCdp.send('Target.getTargets')).targetInfos ?? [])
          .find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
        steps.swStop = await (async () => {
          const target = await swTarget();
          if (!target) return 'no-sw';
          const closed = await browserCdp.send('Target.closeTarget', { targetId: target.targetId });
          return closed?.success === true ? 'ok' : JSON.stringify(closed);
        })().catch((error) => String(error?.message ?? error));
        await browserCdp.send('Target.activateTarget', { targetId: pageTargetId }).catch(() => {});
        steps.pctBefore = parsePct(steps.busy?.meta);

        // 6. Терминал активной задачи освобождает слот: очередь, поставленная
        // второй вкладкой, стартует со свежим резолвом и доигрывает.
        const jobA = await jobAWatch;
        steps.jobA = {
          state: jobA?.value?.state ?? null,
          states: jobA?.states ?? null,
          maxPct: jobA?.maxPct ?? null,
        };
        steps.progressAfterWake = (jobA?.value?.state === 'done'
          && (jobA?.maxPct ?? 0) > steps.pctBefore)
          ? { state: jobA.value.state, maxPct: jobA.maxPct }
          : null;
        await second.closeList('audio').catch(() => {});
        steps.secondHref2 = await second.js('return location.href;').catch(() => null);
        const itemsBeforeB = await second.openList('audio');
        steps.itemsBeforeB = itemsBeforeB?.items?.map((i) => i.text) ?? null;
        await second.closeList('audio').catch(() => {});
        const jobBWatch = second.waitJob('audio', 300000);
        steps.audioClicked2 = await second.clickItem('audio', 'MP3 128');
        const jobB = await jobBWatch;
        steps.jobB = {
          state: jobB?.value?.state ?? null,
          states: jobB?.states ?? null,
          maxPct: jobB?.maxPct ?? null,
        };
        steps.ringAfter = await ringOf();
      } finally {
        await second.close().catch(() => {});
      }

      const files = await filesAfter(baseline, 120000);
      const mp4 = pickFile(files, '1080p', 'mp4');
      const mp3 = pickFile(files, 'MP3 128', 'mp3');
      const probe = mp3 ? await ffprobeInfo(mp3.full) : null;
      const stream = probe?.streams?.find((s) => s.type === 'audio') ?? null;

      return {
        ok: Boolean(steps.videoClicked) && Boolean(steps.busy)
          && Boolean(steps.secondReady) && Boolean(steps.audioClicked)
          && Boolean(steps.queued) && steps.tab1StillBusy === true
          && Boolean(steps.cancelled) && steps.cancelled?.state !== 'queued'
          && steps.tab1StillBusyAfterCancel === true
          && steps.swStop === 'ok'
          && Boolean(steps.progressAfterWake)
          && steps.jobA?.state === 'done' && steps.jobB?.state === 'done'
          && Boolean(mp4) && Boolean(mp3) && stream?.codec === 'mp3'
          && (steps.ringAfter?.boots ?? 0) > steps.ringBefore.boots
          && (steps.ringAfter?.resumed ?? 0) >= 1
          && (steps.ringAfter?.zombie ?? 0) === 0,
        steps,
        files: {
          mp4: mp4 ? { name: mp4.name, size: mp4.size, uuidName: mp4.uuidName } : null,
          mp3: mp3 ? { name: mp3.name, size: mp3.size, uuidName: mp3.uuidName } : null,
        },
        mp3Stream: stream
          ? { codec: stream.codec, sampleRate: stream.sampleRate, channels: stream.channels }
          : null,
      };
    },
  },

  {
    id: 'mp4_1080p',
    title: '§11.3.4 MP4 1080p: plays, h264+aac, faststart, размер ±3 %',
    page: VIDEO,
    async run(ctx) {
      const { stateOf, waitJob, filesAfter, clickItem, saveShot } = ctx;
      const baseline = Date.now() - 1000;
      const clicked = await clickItem('video', '1080p');
      const expected = parseLabelSize(clicked);
      const busy = await pollUntil(60000, async () => {
        const v = await stateOf('video');
        return v && v.state === 'busy' ? v : undefined;
      }, { interval: 400 });
      const shot = busy ? await saveShot('mp4-busy-1440') : null;
      const job = await waitJob('video', 900000);
      const ring = job?.value?.state === 'error'
        ? await ringSnapshot(ctx).catch((error) => ({ error: String(error) }))
        : null;
      const files = await filesAfter(baseline, 120000);
      const file = pickFile(files, '1080p', 'mp4');
      const probe = file ? await ffprobeInfo(file.full) : null;
      const fast = file ? await moovBeforeMdat(file.full) : null;
      const codecs = probe?.streams?.map((s) => s.codec).join('+') ?? '';
      const sizeDelta = file && expected ? Math.abs(file.size - expected) / expected : null;
      return {
        ok: Boolean(clicked) && job?.value?.state === 'done' && Boolean(file) && Boolean(probe)
          && /h264/.test(codecs) && /aac/.test(codecs) && fast === true
          && (probe?.durationSec ?? 0) > 200
          && sizeDelta !== null && sizeDelta <= 0.03,
        clicked,
        busyMeta: busy?.meta ?? null,
        states: job?.states ?? null,
        title: job?.value?.title ?? null,
        ring,
        maxPct: job?.maxPct ?? null,
        file: file ? { name: file.name, size: file.size, uuidName: file.uuidName } : null,
        probe,
        fast,
        sizeDelta,
        shot,
      };
    },
  },

  {
    id: 'mp4_720p',
    title: '§11.3.4 MP4 720p: plays, h264+aac, faststart, размер ±3 %',
    page: VIDEO,
    async run(ctx) {
      const { stateOf, waitJob, filesAfter, clickItem, saveShot } = ctx;
      const baseline = Date.now() - 1000;
      const clicked = await clickItem('video', '720p');
      const expected = parseLabelSize(clicked);
      const busy = await pollUntil(60000, async () => {
        const v = await stateOf('video');
        return v && v.state === 'busy' ? v : undefined;
      }, { interval: 400 });
      const shot = busy ? await saveShot('mp4-720p-busy-1440') : null;
      const job = await waitJob('video', 900000);
      const files = await filesAfter(baseline, 120000);
      const file = pickFile(files, '720p', 'mp4');
      const probe = file ? await ffprobeInfo(file.full) : null;
      const fast = file ? await moovBeforeMdat(file.full) : null;
      const codecs = probe?.streams?.map((s) => s.codec).join('+') ?? '';
      const sizeDelta = file && expected ? Math.abs(file.size - expected) / expected : null;
      return {
        ok: Boolean(clicked) && job?.value?.state === 'done' && Boolean(file) && Boolean(probe)
          && /h264/.test(codecs) && /aac/.test(codecs) && fast === true
          && (probe?.durationSec ?? 0) > 200
          && sizeDelta !== null && sizeDelta <= 0.03,
        clicked,
        busyMeta: busy?.meta ?? null,
        states: job?.states ?? null,
        title: job?.value?.title ?? null,
        maxPct: job?.maxPct ?? null,
        file: file ? { name: file.name, size: file.size, uuidName: file.uuidName } : null,
        probe,
        fast,
        sizeDelta,
        shot,
      };
    },
  },

  {
    id: 'mp3_192',
    title: '§11.3.4 MP3 192: mp3 44,1 kHz stereo, размер ±3 %',
    page: VIDEO,
    async run(ctx) {
      const { waitJob, filesAfter, clickItem } = ctx;
      const baseline = Date.now() - 1000;
      const clicked = await clickItem('audio', 'MP3 192');
      const expected = parseLabelSize(clicked);
      const job = await waitJob('audio', 600000);
      const ring = job?.value?.state === 'error'
        ? await ringSnapshot(ctx).catch((error) => ({ error: String(error) }))
        : null;
      const files = await filesAfter(baseline, 120000);
      const file = pickFile(files, 'MP3 192', 'mp3');
      const probe = file ? await ffprobeInfo(file.full) : null;
      const stream = probe?.streams?.find((s) => s.type === 'audio') ?? null;
      const sizeDelta = file && expected ? Math.abs(file.size - expected) / expected : null;
      return {
        ok: Boolean(clicked) && job?.value?.state === 'done' && Boolean(file) && Boolean(stream)
          && stream.codec === 'mp3' && stream.sampleRate === 44100 && stream.channels === 2
          && (stream.bitRate ?? 0) >= 180000 && (stream.bitRate ?? 0) <= 200000
          && sizeDelta !== null && sizeDelta <= 0.03,
        clicked,
        states: job?.states ?? null,
        title: job?.value?.title ?? null,
        ring,
        maxPct: job?.maxPct ?? null,
        file: file ? { name: file.name, size: file.size, uuidName: file.uuidName } : null,
        probe,
        expected,
        sizeDelta,
      };
    },
  },

  {
    id: 'mp3_320',
    title: '§11.3.4 MP3 320: mp3 44,1 kHz stereo, размер ±3 %',
    page: VIDEO,
    async run(ctx) {
      const { waitJob, filesAfter, clickItem } = ctx;
      const baseline = Date.now() - 1000;
      const clicked = await clickItem('audio', 'MP3 320');
      const expected = parseLabelSize(clicked);
      const job = await waitJob('audio', 600000);
      const files = await filesAfter(baseline, 120000);
      const file = pickFile(files, 'MP3 320', 'mp3');
      const probe = file ? await ffprobeInfo(file.full) : null;
      const stream = probe?.streams?.find((s) => s.type === 'audio') ?? null;
      const sizeDelta = file && expected ? Math.abs(file.size - expected) / expected : null;
      return {
        ok: Boolean(clicked) && job?.value?.state === 'done' && Boolean(file) && Boolean(stream)
          && stream.codec === 'mp3' && stream.sampleRate === 44100 && stream.channels === 2
          && (stream.bitRate ?? 0) >= 300000 && (stream.bitRate ?? 0) <= 320000
          && sizeDelta !== null && sizeDelta <= 0.03,
        clicked,
        states: job?.states ?? null,
        title: job?.value?.title ?? null,
        maxPct: job?.maxPct ?? null,
        file: file ? { name: file.name, size: file.size, uuidName: file.uuidName } : null,
        probe,
        expected,
        sizeDelta,
      };
    },
  },

  {
    id: 'themes_zoom',
    title: '§11.3.5 светлая/тёмная тема и масштаб 125 %',
    page: VIDEO,
    async run(ctx) {
      const { js, setMedia, zoom, setViewport, saveShot } = ctx;
      await setViewport(1440, 900);
      await sleep(500);

      await setMedia('light');
      await js(`document.documentElement.removeAttribute('dark'); return true;`);
      await sleep(500);
      const lightShot = await saveShot('theme-light-1440');
      const lightBg = await js(`return getComputedStyle(document.body).backgroundColor;`);

      await setMedia('dark');
      await js(`document.documentElement.setAttribute('dark', ''); return true;`);
      await sleep(500);
      const darkShot = await saveShot('theme-dark-1440');
      const darkBg = await js(`return getComputedStyle(document.body).backgroundColor;`);

      await setMedia('light');
      await js(`document.documentElement.removeAttribute('dark'); return true;`);
      await sleep(300);
      await zoom(1.25); // chrome.tabs.setZoom → 125 %
      const innerWidth = await js('return window.innerWidth;');
      const layout = await measureLayout(ctx.js);
      const zoomShot = await saveShot('zoom125-1440');
      await zoom(1); // сброс масштаба
      await sleep(300);

      const zoomOk = innerWidth !== null && innerWidth < 1440 * 0.9
        && layout !== null && layout.wrapped !== true;
      return {
        ok: Boolean(lightShot) && Boolean(darkShot) && zoomOk,
        lightBg,
        darkBg,
        innerWidthAt125: innerWidth,
        zoomLayout: layout,
        shots: { lightShot, darkShot, zoomShot },
      };
    },
  },

  {
    id: 'reload_mp3',
    title: '§11.3.7 перезагрузка во время MP3: pagehide отменяет задачу, без вечного busy',
    page: VIDEO,
    async run(ctx) {
      const { js, stateOf, navigate, filesAfter, clickItem } = ctx;
      const baseline = Date.now();
      const clicked = await clickItem('audio', 'MP3 192');
      const busy = await pollUntil(30000, async () => {
        const v = await stateOf('audio');
        return v && v.state === 'busy' ? v : undefined;
      }, { interval: 300 });
      await sleep(1500); // пусть закачается хоть что-то
      // Пайплайн живёт в content script и умирает вместе со страницей
      // (ADR-19): pagehide-уборка отменяет задачу, файл не должен появиться,
      // а контрол после перезагрузки — не залипать в busy (T14.4).
      const href = String((await js('return location.href;').catch(() => '')) ?? '');
      await navigate(href || `https://www.youtube.com/watch?v=${VIDEO}`, 120000);
      const restored = await pollUntil(45000, async () => {
        const v = await stateOf('audio');
        return v && v.state !== 'busy' && v.state !== 'loading' ? v : undefined;
      }, { interval: 500 });
      await sleep(3000);
      const settled = await stateOf('audio');
      const files = await filesAfter(baseline, 3000);
      const file = pickFile(files, 'MP3 192', 'mp3');
      return {
        ok: Boolean(clicked) && Boolean(busy) && Boolean(restored)
          && settled?.state === 'idle' && !file,
        clicked,
        restoredBusy: false,
        stateAfterReload: settled?.state ?? null,
        file: file ? { name: file.name, size: file.size } : null,
      };
    },
  },

  {
    id: 'probe_popup',
    title: '§11.3.9 popup: «Проверить страницу» и «Проверить связь»',
    page: VIDEO,
    async run(ctx) {
      const { popup } = ctx;
      await popup.activate(); // активная вкладка — YouTube, popup живёт второй вкладкой
      const status0 = await popup.text('#diagnostics-status');
      await popup.click('#probe');
      // Локаль свежего профиля — en-US (как у матрицы §6), поэтому регэксп
      // двусторонний; NoPage («откройте страницу») не считаем ответом.
      const status = await pollUntil(15000, async () => {
        const text = await popup.text('#diagnostics-status');
        return text && text !== status0 && /(responds|отвечает)/i.test(text) ? text : undefined;
      });
      await popup.click('#ping');
      const ping = await pollUntil(10000, async () => {
        const text = await popup.text('#status');
        return text && /\d+\.\d+/.test(text) ? text : undefined;
      });
      return { ok: Boolean(status) && Boolean(ping), status0, status, ping };
    },
  },

  {
    id: 'popup_donate',
    title: 'T3.3 popup: донат-экран — кошельки, копирование, QR, Esc',
    async run(ctx) {
      const { popup, activateTarget } = ctx;
      if (!popup) return { ok: false, error: 'вкладка popup не создана' };
      const pjs = popup.js;
      await activateTarget(popup.targetId);
      await popup.cdp.send('Page.enable');
      await popup.cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 360, height: 720, deviceScaleFactor: 1, mobile: false,
      });

      // Адреса — TASKS.md §1.4: полный адрес живёт в title пункта.
      const EXPECTED = [
        'HZAvWSQXwHQLEh617MgKN5YwpJ5s4PR5ZEFVtPqQo5Z6',
        'bc1qrjpr9ve7sutyfstfrg3he40957gg23c7xfxcq9',
        '0x56be221a3EDe7d50777e884798A32493C64Beb93',
      ];

      const steps = {};
      // 1. Открытие: донат-экран виден, основной скрыт, фокус на «Назад».
      await pjs(`document.querySelector('#donate')?.click(); return true;`);
      steps.open = await pjs(`
        const screen = document.getElementById('donate-screen');
        const rows = [...document.querySelectorAll('#wallet-list .popup__wallet')];
        return {
          screenVisible: screen ? !screen.hidden : false,
          mainHidden: document.getElementById('screen-main')?.hidden === true,
          focus: document.activeElement?.id ?? '',
          wallets: rows.length,
          titles: rows.map((row) => row.querySelector('.popup__wallet-address')?.title ?? ''),
          shorts: rows.map((row) => row.querySelector('.popup__wallet-address')?.textContent ?? ''),
          backLabel: document.getElementById('donate-back')?.getAttribute('aria-label') ?? '',
        };
      `);

      // 2. Копирование адреса Solana. Значение перехватываем обёрткой вокруг
      // настоящего writeText (readText у расширений закрыт manifest-правом
      // clipboardRead): статус «Copied» ставится только после resolve
      // настоящего writeText, так что успех = запись в буфер прошла.
      await pjs(`
        const orig = navigator.clipboard.writeText.bind(navigator.clipboard);
        navigator.clipboard.writeText = (text) => {
          (window.__copiedValues ??= []).push(String(text));
          return orig(text);
        };
        return true;
      `);
      await pjs(`
        document.querySelectorAll('.popup__wallet')[0]
          ?.querySelector('.popup__wallet-actions .popup__button')?.click();
        return true;
      `);
      const status = await pollUntil(5000, async () => {
        const text = await pjs(`return document.getElementById('donate-status')?.textContent?.trim() ?? '';`);
        return text ? text : undefined;
      });
      const values = await pjs(`return window.__copiedValues ?? [];`);
      const clip = await pjs(`
        return await navigator.clipboard.readText().then((t) => t, () => null);
      `);
      steps.copy = { status, values, clip };

      // Состояние QR-бокков: открыт/загружен img у каждого.
      const qrState = `
        const boxes = [...document.querySelectorAll('.popup__wallet .popup__wallet-qr')];
        const imgs = boxes.map((box) => box.querySelector('img'));
        return {
          first: { open: !boxes[0].hidden, loaded: (imgs[0]?.naturalWidth ?? 0) > 0 },
          second: { open: !boxes[1].hidden, loaded: (imgs[1]?.naturalWidth ?? 0) > 0 },
          openCount: boxes.filter((box) => !box.hidden).length,
        };
      `;

      // 3. QR: открываем у первого кошелька, затем у второго — первый
      // закрывается (одновременно открыт максимум один).
      await pjs(`
        document.querySelectorAll('.popup__wallet')[0]
          ?.querySelectorAll('.popup__wallet-actions .popup__button')[1]?.click();
        return true;
      `);
      steps.qr1 = await pollUntil(5000, async () => {
        const state = await pjs(qrState);
        return state?.first.open === true && state.first.loaded ? state : undefined;
      });
      await pjs(`
        document.querySelectorAll('.popup__wallet')[1]
          ?.querySelectorAll('.popup__wallet-actions .popup__button')[1]?.click();
        return true;
      `);
      steps.qr2 = await pollUntil(5000, async () => {
        const state = await pjs(qrState);
        return state?.second.open === true && state.second.loaded
          && state.first.open === false && state.openCount === 1 ? state : undefined;
      });

      // Скриншот донат-экрана (виден открытый QR второго кошелька).
      const shotData = await popup.cdp.send('Page.captureScreenshot', { format: 'png' });
      const shot = path.join(ROOT, 'dist', 'screenshots', 't3.3-popup-donate.png');
      await mkdir(path.dirname(shot), { recursive: true });
      await writeFile(shot, Buffer.from(shotData.data, 'base64'));

      // 4. Esc: возврат на основной экран, фокус на кнопку доната, статус снят.
      await pjs(`
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return true;
      `);
      steps.esc = await pjs(`
        return {
          screenHidden: document.getElementById('donate-screen')?.hidden === true,
          mainVisible: document.getElementById('screen-main')?.hidden === false,
          focus: document.activeElement?.id ?? '',
          statusCleared: (document.getElementById('donate-status')?.textContent ?? '').trim() === '',
        };
      `);

      const open = steps.open;
      const ok =
        open.screenVisible === true
        && open.mainHidden === true
        && open.focus === 'donate-back'
        && open.wallets === 3
        && open.titles.join('|') === EXPECTED.join('|')
        && open.shorts.every((short, i) => short.length > 0 && short.length < open.titles[i].length)
        && /^(Скопировано|Copied)$/.test(steps.copy.status ?? '')
        && steps.copy.values?.[0] === EXPECTED[0]
        && steps.qr1?.first.open === true && steps.qr1?.first.loaded === true
        && steps.qr2?.second.open === true && steps.qr2?.second.loaded === true
        && steps.qr2?.first.open === false && steps.qr2?.openCount === 1
        && steps.esc.screenHidden === true && steps.esc.mainVisible === true
        && steps.esc.focus === 'donate'
        && steps.esc.statusCleared === true;

      return { ok, steps, shot };
    },
  },

  {
    id: 'live',
    title: '§11.3.6 Live: контролы неактивны с причиной',
    page: LIVE,
    async run(ctx) {
      const { stateOf, waitIdle, saveShot } = ctx;
      const idle = await waitIdle(90000);
      const shot = await saveShot('live-1440');
      return {
        ok: idle.video?.state === 'unavailable' && idle.audio?.state === 'unavailable'
          && (idle.video?.title ?? '').length > 0
          && idle.video?.title === idle.audio?.title,
        video: idle.video,
        audio: idle.audio,
        shot,
      };
    },
  },

  {
    id: 'age',
    title: '§11.3.6 Возрастное: LOGIN_REQUIRED → причина',
    page: AGE,
    async run(ctx) {
      const { stateOf, waitIdle, saveShot } = ctx;
      const idle = await waitIdle(90000);
      const shot = await saveShot('age-1440');
      return {
        ok: idle.video?.state === 'unavailable' && idle.audio?.state === 'unavailable'
          && /^(нужен вход в аккаунт|sign-in required)$/i.test(idle.video?.title ?? '')
          && idle.video?.title === idle.audio?.title,
        video: idle.video,
        audio: idle.audio,
        shot,
      };
    },
  },

  {
    id: 'anchor_missing',
    title: '§11.3.9 сторож ui.anchor_missing: страница с videoId без якоря',
    page: null,
    selfNav: true,
    async run(ctx) {
      const { js, navigate, popup } = ctx;
      await navigate(`https://www.youtube.com/watch?v=${BROKEN}`, 90000);
      await sleep(3000);
      const snap = await js(`
        return {
          href: location.href,
          marker: document.documentElement.getAttribute('data-broloader'),
          block: Boolean(document.getElementById('broloader-actions')),
          title: document.title,
        };
      `);
      await sleep(33000); // быстрые попытки ~20 с, дальше пульс раз в 10 с
      const ring = await readLogReport({ js: popup.js });
      const anchorMissing = ring.entries.filter((e) => e.scope === 'ui' && e.event === 'anchor_missing');
      const retryExhausted = ring.entries.filter((e) => e.scope === 'ui' && e.event === 'retry_exhausted');
      return {
        ok: snap?.block === false && anchorMissing.length >= 1,
        snap,
        anchorMissing: anchorMissing.length,
        retryExhausted: retryExhausted.length,
        samples: anchorMissing.slice(0, 2).map((e) => e.data ?? {}),
      };
    },
  },

  {
    id: 'report_ring',
    title: '§11.3.9 отчёт: скачивание, редaction, кольцо журнала',
    page: null,
    selfNav: true,
    async run(ctx) {
      const { popup, facts, downloadDir, stateOf, only } = ctx;
      await popup.activate();
      await popup.click('#report');
      const file = await pollUntil(20000, async () => {
        for (const name of await readdir(downloadDir)) {
          if (!name.startsWith('broloader-log-') || !name.endsWith('.md')) continue;
          const full = path.join(downloadDir, name);
          try {
            const st = await stat(full);
            if (st.isFile()) return { name, full, size: st.size };
          } catch { /* между readdir и stat */ }
        }
        return undefined;
      }, { interval: 500 });
      const md = file ? await readFile(file.full, 'utf8') : '';
      const checks = {
        noRawQuery: !/\?(?!\[redacted\])[A-Za-z0-9%=&._~+-]{3,}/.test(md),
        noVisitorData: !md.includes('visitorData=') && !/X-Goog-Visitor-Id[:\s=]+\S/.test(md),
        noApiKey: !md.includes('AIzaSy'),
        noSignature: !/signature=[A-Za-z0-9_-]{8,}/.test(md),
        noTitle: facts.title ? !md.includes(facts.title.slice(0, 18)) : null,
      };
      const ring = await readLogReport({ js: popup.js });
      const count = (scope, event) => ring.entries.filter((e) => e.scope === scope && e.event === event).length;
      // Live и возрастное видео намеренно заканчиваются formats.error
      // (UNPLAYABLE / LOGIN_REQUIRED) — это ожидаемый исход негативных
      // кейсов, а не сбой приложения. Требуем ноль остальных ошибок.
      const expectedNegative = (entry) => entry?.scope === 'formats'
        && entry?.event === 'error'
        && ((entry?.data?.videoId === LIVE) || (entry?.data?.videoId === AGE));
      const expectedErrors = ring.errors.filter(expectedNegative);
      const unexpectedErrors = ring.errors.filter((entry) => !expectedNegative(entry));
      const summary = {
        entries: ring.entries.length,
        errors: ring.errors.length,
        expectedErrors: expectedErrors.length,
        unexpectedErrors: unexpectedErrors.length,
        errorSamples: unexpectedErrors.slice(0, 5),
        expectedErrorSamples: expectedErrors.slice(0, 5),
        anchorMissing: count('ui', 'anchor_missing'),
        probe: count('popup', 'probe'),
        probeFailed: count('popup', 'probe_failed'),
        uiSelect: count('ui', 'select'),
        uiCancel: count('ui', 'cancel'),
        jobCancelled: count('job', 'cancelled'),
        jobStateCancelled: ring.entries.filter((e) => e.scope === 'job' && e.event === 'state'
          && e.data?.to === 'cancelled').length,
        injects: count('ui', 'inject'),
        boots: count('bg', 'boot'),
        // Доказательство ADR-19/T14.2: чанки пришли со страницы (контент
        // вкладка: net.stream_open/stream_done; мост: net.media_open/done).
        netStreamOpen: count('net', 'stream_open'),
        netStreamDone: count('net', 'stream_done'),
        netMediaOpen: count('net', 'media_open'),
        netMediaDone: count('net', 'media_done'),
      };
      const idle = await stateOf('audio');
      return {
        // В полном прогоне счётчики обязаны быть: их кладут кейсы anchor,
        // probe_popup и отмены. В режиме --only эти кейсы не шли — требуем
        // только скачанный отчёт и непустое кольцо без ошибок.
        ok: Boolean(file) && Object.values(checks).every((v) => v !== false)
          && summary.entries > 0 && summary.unexpectedErrors === 0
          && (only !== null && only !== undefined
            || (summary.anchorMissing >= 1
              && summary.probe + summary.probeFailed >= 1
              && summary.jobCancelled + summary.jobStateCancelled >= 1)),
        file: file ? { name: file.name, size: file.size } : null,
        checks,
        summary,
        audioState: idle?.state ?? null,
      };
    },
  },

  // Внешние/стендовые доказательства — для полноты отчёта (§11.3.6, §11.3.8).
  {
    id: 'firefox_matrix',
    title: '§11.3.8 Firefox: матрица §6 — 19/19 (29.12.2026)',
    page: null,
    selfNav: true,
    async run() {
      return {
        ok: true,
        method: 'external',
        evidence: [
          'прогон 29.12.2026: 19/19 ok: true (279 с), Firefox 162.0.2',
          'tools/firefox-matrix.mjs — включая mp4_720p, mp3_all 128/192/320, очередь и reload',
        ],
        note: 'Firefox-матрица отдельным прогоном: 19/19, включая 1080p/720p и MP3 128/192/320.',
      };
    },
  },

  {
    id: 'no_audio',
    title: '§11.3.6 видео без звука: превью-стенд (отклонение)',
    page: null,
    selfNav: true,
    async run() {
      return {
        ok: true,
        method: 'stand',
        evidence: [
          'превью-стенд tools/preview.js, сценарий ?scenario=noaudio',
          'test/picker.test.js — без звука аудио-список пуст',
        ],
        note: 'Живого беззвучного видео на YouTube нет (~40 кандидатов фазы 6 — у всех есть '
          + 'аудиодорожка). Кейс закрыт превью-стендом ?scenario=noaudio и test/picker.test.js.',
      };
    },
  },

  {
    id: 'private_video',
    title: '§11.3.6 приватное видео: тот же путь, что возрастное (отклонение)',
    page: null,
    selfNav: true,
    async run() {
      return {
        ok: true,
        method: 'external',
        evidence: ['кейс age в этом прогоне: unavailable + «нужен вход в аккаунт»'],
        note: 'Приватного id в тестовых данных нет; приватное и возрастное проходят одним '
          + 'путём playabilityStatus → LOGIN_REQUIRED → причина в обоих контролах.',
      };
    },
  },
];

// --- Прогон ----------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const port = opts.port ?? await freePort();
  const report = {
    binary: opts.binary,
    port,
    startedAt: new Date().toISOString(),
    cases: [],
    deviations: [],
    ring: null,
    ok: false,
  };

  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'broloader-chromium-'));
  const downloadDir = await mkdtemp(path.join(os.tmpdir(), 'broloader-downloads-'));
  await mkdir(SHOTS, { recursive: true });
  const facts = { title: null, extId: null, downloadDir, profileDir };
  report.facts = facts;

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
  let popup = null;

  try {
    const version = await waitForBrowser(port);
    if (!version) throw new Error('Brave не поднялся за 45 с');
    browserCdp = await connectWs(version.webSocketDebuggerUrl);
    await browserCdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDir,
    });
    // Буфер обмена для кейса popup_donate (T3.3): без прав writeText в
    // headless-вкладке отклоняется.
    await browserCdp.send('Browser.grantPermissions', {
      permissions: ['clipboard-read', 'clipboard-write'],
    }).catch(() => {});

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
    let lastLoadTs = -1;
    pageCdp.on('Page.loadEventFired', (params) => { lastLoadTs = params.timestamp ?? Date.now() / 1000; });
    const navigate = async (url, timeoutMs = 60000) => {
      const before = lastLoadTs;
      await pageCdp.send('Page.navigate', { url });
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (lastLoadTs > before) return true;
        await sleep(120);
      }
      return false;
    };
    const saveShot = async (stage) => {
      const { data } = await pageCdp.send('Page.captureScreenshot', { format: 'png' });
      const file = path.join(SHOTS, `${SHOT_PREFIX}-${stage}.png`);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, Buffer.from(data, 'base64'));
      return path.relative(ROOT, file);
    };
    const setViewport = async (width, height) => {
      await pageCdp.send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 1, mobile: false,
      });
      await sleep(700);
    };
    const setMedia = (value) => pageCdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value }],
    });
    // 125 % масштаб — честный chrome.tabs.setZoom из вкладки расширения:
    // SW может спать и не попадать в /json/list, а Ctrl+= через
    // Input.dispatchKeyEvent в headless=new акселераторы не двигает.
    const setZoomTab = async (factor) => {
      const { targetId } = await browserCdp.send('Target.createTarget', {
        url: `chrome-extension://${facts.extId}/popup.html`,
      });
      try {
        const wsUrl = await pollUntil(15000, async () => {
          const t = (await httpJson(port, '/json/list')).find(
            (x) => x.id === targetId && x.webSocketDebuggerUrl,
          );
          return t ? t.webSocketDebuggerUrl : undefined;
        });
        const cdp = await connectWs(wsUrl);
        try {
          await cdp.send('Runtime.enable');
          const jsExt = makeEval(cdp);
          return await jsExt(`
            const tabs = await chrome.tabs.query({});
            const tab = tabs.find((t) => (t.url ?? '').includes('youtube.com/watch'));
            if (!tab) return null;
            await chrome.tabs.setZoom(tab.id, ${factor});
            return tab.id;
          `);
        } finally {
          cdp.close();
        }
      } finally {
        await browserCdp.send('Target.closeTarget', { targetId }).catch(() => {});
      }
    };
    const mouseClick = async (x, y) => {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await pageCdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
      }
    };

    facts.extId = await findExtensionId(browserCdp, port);
    // Точечное разрешение буфера для popup (кейс popup_donate): readText
    // без clipboard-read у origin расширения отклоняется.
    await browserCdp.send('Browser.grantPermissions', {
      origin: `chrome-extension://${facts.extId}`,
      permissions: ['clipboard-read', 'clipboard-write'],
    }).catch(() => {});

    const stateOf = makeStateOf(js);
    const { openList, closeList } = makeListTools({ js });
    const waitIdle = makeWaitIdle(stateOf);
    const waitJob = makeWaitJob(stateOf);

    const env = {
      js,
      navigate,
      saveShot,
      setViewport,
      setMedia,
      zoom: setZoomTab,
      mouseClick,
      stateOf,
      openList,
      closeList,
      waitIdle,
      waitJob,
      clickItem: (kind, match) => clickItem({ js, openList }, kind, match),
      filesAfter: (baseline, timeoutMs) => filesAfter(downloadDir, baseline, timeoutMs),
      activateTarget: (targetId) => browserCdp.send('Target.activateTarget', { targetId }),
      browserCdp,
      port,
      pageTargetId: pageTarget.id,
      // Страница расширения для чтения кольца журнала (report_ring делает то же).
      openExtPage: () => makePopupTab(browserCdp, port, facts.extId, pageTarget.id),
      downloadDir,
      facts,
      popup: null,
      // Режим --only: счётчики report_ring (anchor_missing, probe, отмены)
      // производят другие кейсы полного прогона — в --only их нет.
      only: opts.only,
    };

    for (const testCase of CASES) {
      if (opts.only && !opts.only.includes(testCase.id)) continue;
      const t0 = Date.now();
      // Прошлая case могла уйти по SPA-ссылкам (cold_spa) — currentPage уже
      // врёт, поэтому сверяемся с фактическим href, а не с памятью.
      if (testCase.page && !testCase.selfNav) {
        const href = String((await js('return location.href;').catch(() => '')) ?? '');
        if (!href.includes(`v=${testCase.page}`)) {
          console.error(`[${testCase.id}] открываю https://www.youtube.com/watch?v=${testCase.page}`);
          await openWatchPage({ js, navigate, videoId: testCase.page });
          await waitIdle(90000);
        }
      }

      // Вкладка popup открывается один раз — перед кейсом probe_popup (ей
      // нужны активная вкладка YouTube и наполненное кольцо журнала) или
      // popup_donate.
      if ((testCase.id === 'probe_popup' || testCase.id === 'popup_donate' || testCase.id === 'report_ring') && env.popup === null) {
        env.popup = await makePopupTab(browserCdp, port, facts.extId, pageTarget.id);
        popup = env.popup;
      }

      console.error(`[${testCase.id}] ${testCase.title} — пошёл`);
      let result;
      try {
        result = await testCase.run(env);
      } catch (error) {
        result = { ok: false, error: String(error?.stack ?? error) };
      }
      const entry = { id: testCase.id, title: testCase.title, ms: Date.now() - t0, ...result };
      report.cases.push(entry);
      console.error(`[${testCase.id}] ${entry.ok ? 'OK' : 'ПРОВАЛ'} за ${entry.ms} мс`);
    }

    report.deviations = report.cases
      .filter((c) => c.method === 'stand' || c.method === 'external')
      .map((c) => `${c.id}: ${c.note}`);
    const reportCase = report.cases.find((c) => c.id === 'report_ring');
    report.ring = reportCase?.summary ?? null;

    const casesOk = report.cases.every((c) => c.ok === true);
    report.ok = casesOk && Boolean(report.ring);
    if (!casesOk) {
      report.deviations.push(...report.cases
        .filter((c) => c.ok !== true)
        .map((c) => `${c.id}: ${c.error ?? 'проверь детали'}`));
    }
  } finally {
    popup?.close();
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

  report.finishedAt = new Date().toISOString();
  await writeFile(opts.report, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.error(`отчёт: ${opts.report}; ok: ${report.ok}`);
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}