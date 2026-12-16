#!/usr/bin/env node
// T9.2 spike: дисковое хранилище (OPFS) в целевых браузерах.
//
// Проверяет в контекстах, где живёт тяжёлая работа (AGENTS.md §5.6):
//   - Brave/Chromium — offscreen-документ (создаётся chrome.offscreen.createDocument,
//     открыт как CDP-таргет) плюс сервис-воркер фона;
//   - Firefox — страница расширения (popup.html) и background page через
//     browser.extension.getViews, если Firefox её отдаёт.
//
// Сценарий (spikeFn) в основном контексте:
//   1. факты: getDirectory/estimate/createWritable/createSyncAccessHandle/
//      performance.memory;
//   2. запись 120 МиБ чанками по 1 МиБ через createWritable (маркерный байт
//      в начале каждого чанка), замеры времени и heap-дельты;
//   3. getFile() → размер; чтение обратно целиком (arrayBuffer) — дельта
//      памяти и сверка маркеров;
//   4. маленький файл через createSyncAccessHandle (write/flush/getSize/close);
//   5. URL.createObjectURL(file) → fetch потоком (без arrayBuffer).
//
// Скачивание (downloads.download(blob:) + ожидание через downloads.search)
// живёт там, где есть chrome.downloads: в Firefox — на странице расширения,
// в Chromium — в SW-фазе (swPhaseFn): в offscreen-документе downloads нет,
// зато SW видит тот же OPFS-корень (per-origin) и может прочитать blob:-URL,
// созданный offscreen — ровно так работает рантайм (mux → jobs → saveFile).
//
// Node-сторона дополнительно сверяет скачанный файл на диске: размер и
// маркеры на границах чанков.
//
// Запуск:
//   node tools/opfs-spike.mjs [--browser all|chromium|firefox] [--binary ...]
//                            [--report путь]
// Отчёт — JSON в stdout и в файл (по умолчанию /tmp/opencode/opfs-spike-report.json).
// Выход: 0 — оба браузера прошли сценарий.

import { spawn } from 'node:child_process';
import { mkdtemp, open, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  addonPageUrl,
  freePort,
  launchFirefox,
  pollUntil,
  sleep,
} from './firefox-check.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST_CHROME = path.join(ROOT, 'dist', 'chrome');
const MiB = 1024 * 1024;

function parseArgs(argv) {
  const opts = {
    browser: 'all',
    binary: { chromium: '/usr/bin/brave', firefox: 'firefox' },
    report: '/tmp/opencode/opfs-spike-report.json',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const next = () => argv[++i];
    switch (argv[i]) {
      case '--browser': opts.browser = next(); break;
      case '--chromium': opts.binary.chromium = next(); break;
      case '--firefox': opts.binary.firefox = next(); break;
      case '--report': opts.report = next(); break;
      default: throw new Error(`неизвестный аргумент: ${argv[i]}`);
    }
  }
  if (!['all', 'chromium', 'firefox'].includes(opts.browser)) {
    throw new Error(`--browser: all|chromium|firefox, получено «${opts.browser}»`);
  }
  return opts;
}

// --- Сценарий спайка ------------------------------------------------------
//
// Тело — async-стрелок без имени: в Chromium оборачивается в `(async()=>{...})()`
// и уходит в Runtime.evaluate (awaitPromise), в Firefox — присваивается в
// window.__spike и опрашивается (Marionette execute/sync обещание не ждёт).
// globalThis.browser ?? globalThis.chrome — тот же приём, что в
// src/shared/platform.js; isFirefox по схеме URL (Chromium 156 тоже даёт
// globalThis.browser).

function spikeFn({ withDownload = true, keepFile = false } = {}) {
  // Блок скачивания: только там, где доступен chrome.downloads. В offscreen-
  // документе поверхность API уже (downloads нет) — там blob:-URL оставляется
  // фону (out.blobUrl), а скачивает SW.
  const downloadBlock = withDownload ? `
  const callApi = (fn, args) => new Promise((resolve, reject) => {
    let value;
    if (isFF) value = fn(...args);
    else value = fn(...args, (result) => {
      const err = api.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(result);
    });
    if (value && typeof value.then === 'function') value.then(resolve, reject);
  });
  const download = (opts) => callApi((...a) => api.downloads.download(...a), [opts]);
  const search = (q) => callApi((...a) => api.downloads.search(...a), [q]);

  out.download = { error: null };
  let downloadId = null;
  try {
    downloadId = await download({
      url, filename: 'opfs-spike.bin', saveAs: false, conflictAction: 'uniquify',
    });
    out.download.id = downloadId;
  } catch (e) {
    out.download.error = String(e?.message ?? e);
  }
  if (downloadId != null) {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      const items = await search({ id: downloadId });
      const item = items?.[0] ?? null;
      if (item && (item.state === 'complete' || item.state === 'interrupted')) {
        out.download = {
          id: item.id,
          state: item.state,
          bytes: item.bytes ?? null,
          filename: item.filename ?? null,
          exists: item.exists ?? null,
          error: item.error ?? null,
        };
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    if (!out.download.state) out.download.state = 'timeout';
  }
  URL.revokeObjectURL(url);
` : `
  // keepFile: URL не отзываем, имя файла отдаём SW-фазе.
  out.blobUrl = url;
`;

  // Блок удаления: либо здесь, либо позже в SW (keepFile).
  const deleteBlock = keepFile ? `
  out.kept = name;
` : `
  await root.removeEntry(name);
  if (out.hasSyncAccessHandle) await root.removeEntry(sName);
  let deleted = false;
  try {
    await root.getFileHandle(name);
  } catch {
    deleted = true; // NotFoundError — файла нет
  }
  out.deleted = deleted;
`;

  return `(async () => {
  const MiB = 1048576;
  const SIZE = 120 * MiB;
  const CHUNK = MiB;
  const api = globalThis.browser ?? globalThis.chrome;
  const isFF = Boolean(api?.runtime?.getURL?.('').startsWith('moz-extension://'));
  const out = { href: location.href, isFF, ua: navigator.userAgent };
  out.facts = {
    getDirectory: typeof navigator.storage?.getDirectory === 'function',
    estimate: typeof navigator.storage?.estimate === 'function',
    performanceMemory: Boolean(performance.memory),
    measureUserAgentSpecificMemory:
      typeof performance.measureUserAgentSpecificMemory === 'function',
    createObjectURL: typeof URL.createObjectURL === 'function',
    // В offscreen-документе chrome.downloads отсутствует (проверено спайком):
    // скачивание живёт там, где API доступен — в SW (Chromium) или на
    // странице расширения / фоне (Firefox).
    downloadsApi: typeof globalThis.chrome?.downloads === 'object'
      || typeof globalThis.chrome?.downloads === 'function',
  };
  if (!out.facts.getDirectory) return out;
  const heap = () => performance.memory?.usedJSHeapSize ?? null;

  const root = await navigator.storage.getDirectory();
  out.rootKind = root.kind ?? null;
  if (out.facts.estimate) out.estimateBefore = await navigator.storage.estimate();

  const name = 'spike-' + Date.now() + '.bin';
  const fh = await root.getFileHandle(name, { create: true });
  out.hasCreateWritable = typeof fh.createWritable === 'function';
  out.hasSyncAccessHandle = typeof fh.createSyncAccessHandle === 'function';

  // 1) Запись 120 МиБ чанками по 1 МиБ: в начале каждого чанка — маркерный
  // байт (i & 0xff), остальные нули.
  const chunks = SIZE / CHUNK;
  const heap0 = heap();
  let t0 = performance.now();
  const writable = await fh.createWritable();
  for (let i = 0; i < chunks; i++) {
    const buf = new Uint8Array(CHUNK);
    buf.fill(i & 0xff, 0, 1);
    await writable.write(buf);
  }
  await writable.close();
  out.writeMs = Math.round(performance.now() - t0);
  const heap1 = heap();
  out.heapDeltaWrite = heap0 != null && heap1 != null ? heap1 - heap0 : null;

  // 2) getFile() и чтение обратно целиком (единственный момент, когда файл
  // попадает в память — в пайплайне так не делается, это замер).
  const file = await fh.getFile();
  out.file = { size: file.size, type: file.type || null, expected: SIZE };
  const heap2 = heap();
  t0 = performance.now();
  const buf = await file.arrayBuffer();
  out.readMs = Math.round(performance.now() - t0);
  const u8 = new Uint8Array(buf);
  out.readBackBytes = u8.length;
  let bad = 0;
  for (let i = 0; i < chunks; i++) if (u8[i * CHUNK] !== (i & 0xff)) bad++;
  out.markerMismatches = bad;
  const heap3 = heap();
  out.heapDeltaRead = heap2 != null && heap3 != null ? heap3 - heap2 : null;
  out.heapAfterRead = heap3;

  // 3) createSyncAccessHandle на маленьком файле.
  const sName = 'spike-sync-' + Date.now() + '.bin';
  out.sync = null;
  if (out.hasSyncAccessHandle) {
    const sfh = await root.getFileHandle(sName, { create: true });
    const handle = await sfh.createSyncAccessHandle();
    handle.write(new Uint8Array([1, 2, 3]));
    handle.flush();
    const size = handle.getSize();
    handle.truncate(0);
    const truncated = handle.getSize();
    handle.close();
    out.sync = { wrote: size, truncated };
  }

  // 4) blob:-URL из OPFS-файла: fetch потоком (без arrayBuffer); скачивание —
  // в downloadBlock (там, где есть chrome.downloads).
  const url = URL.createObjectURL(file);
  out.blobUrlScheme = url.slice(0, url.indexOf(':') + 1);
  const resp = await fetch(url);
  const reader = resp.body.getReader();
  let streamed = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    streamed += value.length;
  }
  out.blobStreamBytes = streamed;
${downloadBlock}

  // 5) Оценка хранилища и удаление.
  if (out.facts.estimate) out.estimateAfter = await navigator.storage.estimate();
${deleteBlock}
  return out;
})`;
}

// SW-фаза (Chromium): кросс-контекстный blob: + скачивание из OPFS в собственном
// realm воркера. OPFS — per-origin, SW видит тот же корень, что и offscreen.
// Возвращает уже вызванный IIFE (отправляется как есть, без обёртки makeEval).
function swPhaseFn({ blobUrl, fileName }) {
  return `(async () => {
    const api = globalThis.chrome;
    const out = { href: location.href };
    // Факт: в realm воркера URL — только конструктор WHATWG, createObjectURL
    // нет; blob:-URL может создать документ (offscreen), SW лишь скачивает.
    out.facts = {
      urlType: typeof URL,
      createObjectURL: typeof URL?.createObjectURL,
    };
    // 1) Может ли SW прочитать blob:-URL, созданный в offscreen-документе
    // (общий origin — реестр blob общий). На этом держится рантайм: URL
    // создаёт offscreen (mux.js/fetch), сохраняет фон (jobs.js → download.js).
    try {
      const resp = await fetch(${JSON.stringify(blobUrl)});
      const reader = resp.body.getReader();
      let n = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.length;
      }
      out.crossBlobBytes = n;
    } catch (e) {
      out.crossBlobError = String(e?.message ?? e);
    }
    // 2) OPFS — per-origin: SW видит тот же корень, что и offscreen, и файл
    // там же (размер сверяем; objectURL в SW создать нельзя — см. facts).
    const root = await navigator.storage.getDirectory();
    const fh = await root.getFileHandle(${JSON.stringify(fileName)});
    const file = await fh.getFile();
    out.swFileSize = file.size;
    // 3) downloads.download(blob: от offscreen) и ожидание завершения.
    const callApi = (fn, args) => new Promise((resolve, reject) => {
      let value = fn(...args, (result) => {
        const err = api.runtime.lastError;
        if (err) reject(new Error(err.message));
        else resolve(result);
      });
      if (value && typeof value.then === 'function') value.then(resolve, reject);
    });
    out.download = { error: null };
    let downloadId = null;
    try {
      downloadId = await callApi((...a) => api.downloads.download(...a), [
        { url: ${JSON.stringify(blobUrl)}, filename: 'opfs-spike-sw.bin', saveAs: false, conflictAction: 'uniquify' },
      ]);
      out.download.id = downloadId;
    } catch (e) {
      out.download.error = String(e?.message ?? e);
    }
    if (downloadId != null) {
      const deadline = Date.now() + 90000;
      while (Date.now() < deadline) {
        const items = await callApi((...a) => api.downloads.search(...a), [{ id: downloadId }]);
        const item = items?.[0] ?? null;
        if (item && (item.state === 'complete' || item.state === 'interrupted')) {
          out.download = {
            id: item.id,
            state: item.state,
            bytes: item.bytes ?? null,
            filename: item.filename ?? null,
            exists: item.exists ?? null,
            error: item.error ?? null,
          };
          break;
        }
        await new Promise((r) => setTimeout(r, 400));
      }
      if (!out.download.state) out.download.state = 'timeout';
    }
    // 4) Удалить файл, оставленный offscreen, и сверить.
    await root.removeEntry(${JSON.stringify(fileName)});
    let deleted = false;
    try {
      await root.getFileHandle(${JSON.stringify(fileName)});
    } catch {
      deleted = true; // NotFoundError — файла нет
    }
    out.deleted = deleted;
    return out;
  })()`;
}

// Мини-проба для второго контекста (сервис-воркер Chrome, background page
// Firefox): наличие OPFS + маленький файл туда-обратно. NAV — выражение,
// дающее Navigator в пробуемом realm.
function miniProbe(navExpr) {
  return `(async () => {
    const out = { href: location.href };
    out.getDirectory = typeof ${navExpr}.storage?.getDirectory === 'function';
    if (!out.getDirectory) return out;
    const root = await ${navExpr}.storage.getDirectory();
    const name = 'mini-' + Date.now() + '.bin';
    const fh = await root.getFileHandle(name, { create: true });
    const writable = await fh.createWritable();
    await writable.write(new Uint8Array([9, 8, 7]));
    await writable.close();
    const file = await fh.getFile();
    out.miniSize = file.size;
    await root.removeEntry(name);
    out.miniDeleted = true;
    return out;
  })()`;
}

// --- Общие проверки результата --------------------------------------------

// Скачанный файл на диске: размер и маркеры на границах чанков (первый байт
// каждого МиБ-чанка = i & 0xff). Chromium пишет .crdownload, Firefox .part —
// конечное имя появляется по завершении. Имя не учитываем: Chromium иногда
// теряет filename в downloads.download и кладёт файл под UUID (известный
// дефект, docs/troubleshooting.md §10) — каталог свежий, берём самый новый.
async function checkDownloaded(downloadDir, size, timeoutMs = 30000) {
  const found = await pollUntil(timeoutMs, async () => {
    let best = null;
    for (const file of await readdir(downloadDir)) {
      if (file.endsWith('.crdownload') || file.endsWith('.part')) continue;
      const full = path.join(downloadDir, file);
      const st = await stat(full);
      if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { name: file, full, size: st.size };
    }
    return best ?? undefined;
  }, { interval: 500 });
  if (!found) return { found: false };
  const handle = await open(found.full, 'r');
  try {
    const markerBad = [];
    const chunks = size / MiB;
    for (let i = 0; i < chunks; i++) {
      const byte = await handle.read(Buffer.alloc(1), 0, 1, i * MiB);
      if (byte.buffer[0] !== (i & 0xff)) markerBad.push(i);
    }
    return { found: true, name: found.name, size: found.size, markerMismatches: markerBad.length };
  } finally {
    await handle.close();
  }
}

// Годится ли прогон: OPFS есть, 120 МиБ записались и прочитались с
// совпавшими маркерами, blob потоком отдал весь файл, загрузка завершилась и
// файл на диске совпадает по размеру и маркерам, удаление сработало. dl и
// deleted могут приходить из SW-фазы (Chromium), а не из самого сценария.
function scenarioOk(s, dl, deleted, disk) {
  return Boolean(
    s.facts?.getDirectory
    && s.file?.size === s.file?.expected
    && s.markerMismatches === 0
    && s.blobStreamBytes === s.file?.expected
    && dl?.state === 'complete'
    && disk?.found
    && disk.size === s.file?.expected
    && disk.markerMismatches === 0
    && deleted === true,
  );
}

// --- Chromium ---------------------------------------------------------------

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
      const deferred = this.pending.get(message.id);
      if (deferred) {
        this.pending.delete(message.id);
        if (message.error) deferred.reject(new Error(message.error.message ?? JSON.stringify(message.error)));
        else deferred.resolve(message.result);
      }
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout: ${method}`));
      }, 180000);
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

function makeEval(cdp) {
  return async (script) => {
    const res = await cdp.send('Runtime.evaluate', {
      expression: `(${script})()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'evaluate failed');
    }
    return res.result?.value ?? null;
  };
}

async function runChromium(binary) {
  const section = { binary, ok: false };
  const port = await freePort();
  const profileDir = await mkdtemp(path.join('/tmp/opencode', 'broloader-spike-c-'));
  const downloadDir = await mkdtemp(path.join('/tmp/opencode', 'broloader-spike-dl-'));
  section.downloadDir = downloadDir;

  const child = spawn(binary, [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    `--load-extension=${DIST_CHROME}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    'about:blank',
  ], { stdio: 'ignore' });

  let browserCdp = null;
  try {
    const version = await pollUntil(45000, async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/version`);
        const json = await res.json();
        return json?.webSocketDebuggerUrl ? json : undefined;
      } catch {
        return undefined;
      }
    }, { interval: 400 });
    if (!version) throw new Error('Brave не поднялся за 45 с');
    browserCdp = await connectWs(version.webSocketDebuggerUrl);
    await browserCdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow', downloadPath: downloadDir,
    });

    // Наше расширение среди чужих. Дистрибутивный Chromium несёт собственные
    // расширения (Gemini in Chrome и др.), и их SW тоже зовётся background.js,
    // поэтому кандидаты опрашиваются: у правильного манифест содержит
    // permission "offscreen". ws-URL SW лежит не в Target.getTargets, а в
    // HTTP-эндпоинте /json/list.
    const findMine = async () => {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const candidates = list.filter(
        (t) => t.type === 'service_worker' && /\/background\.js$/.test(t.url ?? '') && t.webSocketDebuggerUrl,
      );
      for (const t of candidates) {
        const cdp = await connectWs(t.webSocketDebuggerUrl).catch(() => null);
        if (!cdp) continue;
        try {
          await cdp.send('Runtime.enable');
          const res = await cdp.send('Runtime.evaluate', {
            expression: `(async () => {
              const m = await (await fetch(chrome.runtime.getURL('manifest.json'))).json();
              return { id: chrome.runtime.id, mine: (m.permissions ?? []).includes('offscreen') };
            })()`,
            awaitPromise: true,
            returnByValue: true,
          });
          const value = res.result?.value;
          if (value?.mine) return { extId: value.id, swWsUrl: t.webSocketDebuggerUrl };
        } catch { /* следующий кандидат */ } finally {
          cdp.close();
        }
      }
      return undefined;
    };
    const mine = await pollUntil(30000, findMine, { interval: 700 });
    if (!mine) throw new Error('расширение BroLoader не нашлось среди SW-таргетов');
    const { extId, swWsUrl } = mine;
    section.extId = extId;

    // Сервис-воркер: мини-проба OPFS в его realm.
    if (swWsUrl) {
      const swCdp = await connectWs(swWsUrl);
      try {
        await swCdp.send('Runtime.enable');
        // miniProbe — уже вызванный IIFE: отправляем как есть, без обёртки
        // makeEval (та добавила бы второй вызов).
        const res = await swCdp.send('Runtime.evaluate', {
          expression: miniProbe('navigator'),
          awaitPromise: true,
          returnByValue: true,
        });
        section.serviceWorker = res.exceptionDetails
          ? { error: res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'evaluate failed' }
          : (res.result?.value ?? null);
      } catch (error) {
        section.serviceWorker = { error: String(error?.message ?? error) };
      } finally {
        swCdp.close();
      }
    } else {
      section.serviceWorker = { error: 'service worker не найден' };
    }

    // Offscreen-документ: создаём так же, как фон (chrome.offscreen.createDocument
    // из SW), и находим его таргет в /json/list. Прямой Target.createTarget на
    // chrome-extension://…/offscreen.html в чистом Chromium падал в
    // chrome-error, а createDocument — тот же путь, что в рантайме.
    if (swWsUrl) {
      const swCdp2 = await connectWs(swWsUrl);
      try {
        await swCdp2.send('Runtime.enable');
        const created = await swCdp2.send('Runtime.evaluate', {
          expression: `(async () => {
            try {
              if (typeof chrome.offscreen.hasDocument === 'function' && await chrome.offscreen.hasDocument()) return 'exists';
              await chrome.offscreen.createDocument({
                url: 'offscreen.html',
                reasons: ['WORKERS', 'BLOBS'],
                justification: 'Spike T9.2',
              });
              return 'created';
            } catch (e) { return 'error: ' + String(e?.message ?? e); }
          })()`,
          awaitPromise: true,
          returnByValue: true,
        });
        section.offscreenCreate = created.result?.value ?? null;
      } catch (error) {
        section.offscreenCreate = { error: String(error?.message ?? error) };
      } finally {
        swCdp2.close();
      }
    }

    const offscreenWsUrl = await pollUntil(20000, async () => {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        const t = list.find(
          (x) => (x.url ?? '').startsWith(`chrome-extension://${extId}/offscreen.html`) && x.webSocketDebuggerUrl,
        );
        return t?.webSocketDebuggerUrl ?? undefined;
      } catch {
        return undefined;
      }
    }, { interval: 500 });
    if (!offscreenWsUrl) {
      // Запасной путь: прямой таргет на offscreen.html.
      const { targetId } = await browserCdp.send('Target.createTarget', {
        url: `chrome-extension://${extId}/offscreen.html`,
      });
      try {
        const wsUrl = await pollUntil(15000, async () => {
          const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
          const t = list.find((x) => x.id === targetId && x.webSocketDebuggerUrl);
          return t ? t.webSocketDebuggerUrl : undefined;
        });
        section.offscreenFallback = { targetId, wsUrl };
        section.spike = await runOffscreenSpike(wsUrl, port, downloadDir);
        section.disk = await checkDownloaded(downloadDir, section.spike?.file?.expected ?? 120 * MiB);
        section.ok = scenarioOk(section.spike ?? {}, section.spike?.download, section.spike?.deleted, section.disk);
      } finally {
        await browserCdp.send('Target.closeTarget', { targetId }).catch(() => {});
      }
    } else {
      // Основной путь: offscreen пишет/читает/создаёт blob, файл и blob:-URL
      // остаются ему; скачивание и удаление — SW-фаза (chrome.downloads в
      // offscreen-документе недоступен, см. swPhaseFn).
      section.spike = await runOffscreenSpike(
        offscreenWsUrl, port, downloadDir, spikeFn({ withDownload: false, keepFile: true }),
      );
      section.swPhase = await runSwPhase(swWsUrl, {
        blobUrl: section.spike?.blobUrl,
        fileName: section.spike?.kept,
      });
      section.disk = await checkDownloaded(downloadDir, section.spike?.file?.expected ?? 120 * MiB);
      const s = section.spike ?? {};
      section.ok = scenarioOk(s, section.swPhase?.download, section.swPhase?.deleted, section.disk)
        && section.swPhase?.crossBlobBytes === s.file?.expected;
    }
  } catch (error) {
    section.error = String(error?.stack ?? error);
  } finally {
    browserCdp?.close();
    child.kill('SIGTERM');
    await sleep(500);
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    await rm(downloadDir, { recursive: true, force: true }).catch(() => {});
  }
  return section;
}

// Полный сценарий в таргете offscreen-документа + сверка скачанного файла.
// Page.setDownloadBehavior здесь НЕ ставим: прогон показал, что per-target
// behavior на offscreen-таргете роняет последующие скачивания SW с
// USER_CANCELED; browser-level Browser.setDownloadBehavior достаточно.
async function runOffscreenSpike(wsUrl, port, downloadDir, script = spikeFn()) {
  const pageCdp = await connectWs(wsUrl);
  try {
    await pageCdp.send('Runtime.enable');
    const evalJs = makeEval(pageCdp);
    return await evalJs(script);
  } finally {
    pageCdp.close();
  }
}

// SW-фаза (Chromium): кросс-контекстный blob + скачивание из OPFS.
async function runSwPhase(swWsUrl, { blobUrl, fileName }) {
  if (!swWsUrl || !blobUrl || !fileName) return { error: 'нет SW-таргета или данных offscreen' };
  const swCdp = await connectWs(swWsUrl);
  try {
    await swCdp.send('Runtime.enable');
    const res = await swCdp.send('Runtime.evaluate', {
      expression: swPhaseFn({ blobUrl, fileName }),
      awaitPromise: true,
      returnByValue: true,
    });
    return res.exceptionDetails
      ? { error: res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'evaluate failed' }
      : (res.result?.value ?? null);
  } catch (error) {
    return { error: String(error?.message ?? error) };
  } finally {
    swCdp.close();
  }
}

// --- Firefox ----------------------------------------------------------------

async function runFirefox(binary) {
  const section = { binary, ok: false };
  // jobProfile: каталог загрузок через префы и таймаут простоя event page 20 с.
  const ctx = await launchFirefox({ binary, jobProfile: true });
  const { js, navigate, profileDir, addonId, downloadDir } = ctx;
  section.downloadDir = downloadDir;
  section.addonId = addonId;

  try {
    // Вкладка на страницу расширения: `browser` там есть (execute/sync
    // geckodriver — main world; на вкладке YouTube extension API нет).
    await addonPageUrl({ profileDir, addonId, js, navigate });

    // Views расширения: ищем background page (Firefox оборачивает
    // background.scripts в собственную страницу — если getViews её отдаёт).
    section.views = await js(`
      return (browser.extension?.getViews?.() ?? []).map((w) => {
        try {
          return {
            href: w.location?.href ?? null,
            hasBody: Boolean(w.document?.body),
            opfs: typeof w.navigator?.storage?.getDirectory === 'function',
          };
        } catch (e) {
          return { error: String(e) };
        }
      });
    `);

    // Полный сценарий на странице расширения (тот же origin, что у фона).
    await js(`
      window.__spike = null;
      (${spikeFn()})().then(
        (r) => { window.__spike = r; },
        (e) => { window.__spike = { error: String(e?.message ?? e) }; },
      );
      return true;
    `);
    const spike = await pollUntil(240000, async () => (await js('return window.__spike ?? null')) || undefined, {
      interval: 1000,
    });
    section.spike = spike ?? { error: 'сценарий не завершился за 240 с' };
    section.disk = await checkDownloaded(downloadDir, section.spike?.file?.expected ?? 120 * MiB);

    // Background page: мини-проба в её realm через window-прокси из
    // страницы расширения (кандидат — view не popup/offscreen). Тело пробы
    // подставляется прямо: eval на странице расширения закрыт CSP. Промис —
    // в window.__bg и опрос: execute/sync Marionette верхнеуровневый await
    // не поддерживает (тот же приём, что в readLogReport).
    const views = section.views ?? [];
    const bgView = views.find((v) => v.href && !/popup\.html|offscreen\.html/.test(v.href));
    if (bgView) {
      await js(`
        window.__bg = null;
        (async () => {
          const w = (browser.extension.getViews() ?? []).find((x) => {
            const href = x.location?.href ?? '';
            return href && !/popup\\.html|offscreen\\.html/.test(href);
          });
          if (!w) return { error: 'background view не найден' };
          return await ${miniProbe('w.navigator')};
        })().then(
          (r) => { window.__bg = r; },
          (e) => { window.__bg = { error: String(e?.message ?? e) }; },
        );
        return true;
      `);
      section.background = await pollUntil(30000, async () => (await js('return window.__bg ?? null')) || undefined, {
        interval: 500,
      }) ?? { error: 'background-проба не завершилась за 30 с' };
    } else {
      section.background = { error: 'background view не обнаружен (getViews пуст или только страницы)' };
    }

    section.ok = scenarioOk(section.spike ?? {}, section.spike?.download, section.spike?.deleted, section.disk);
  } catch (error) {
    section.error = String(error?.stack ?? error);
  } finally {
    await ctx.close();
  }
  return section;
}

// --- main --------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const report = { startedAt: new Date().toISOString(), chromium: null, firefox: null, ok: false };

  if (opts.browser !== 'firefox') report.chromium = await runChromium(opts.binary.chromium);
  if (opts.browser !== 'chromium') report.firefox = await runFirefox(opts.binary.firefox);
  report.finishedAt = new Date().toISOString();

  const sections = [report.chromium, report.firefox].filter(Boolean);
  report.ok = sections.length > 0 && sections.every((s) => s.ok === true);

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