#!/usr/bin/env node
// Spike T14.1: fetch медиа-чанка из трёх контекстов (page main world, content
// script, extension origin) и сравнение мостов сохранения «страница → диск».
//
//   node tools/page-fetch-spike.mjs [--only brave|firefox] [--report путь]
//                                   [--keep-profiles] [--video videoId]
//
// Вопросы:
//   1. Воспроизвести `Failed to fetch` на Range-чанке из extension-origin
//      (offscreen/background) и `206` из content script на watch-странице —
//      Brave и Firefox; VISIONOS видео+аудио, muxed, ANDROID noRange.
//   2. Мосты: (а) blob: URL на странице → downloads.download из расширения;
//      (б) OPFS staging → downloads.download (квота, попытка 2,5 ГиБ);
//      (в) `<a download>` на странице. Критерии: имя с расширением, отмена,
//      очистка, память, квота.
//
// Firefox: geckodriver execute/sync исполняется только в main world и НЕ
// ждёт promise (top-level `await` — SyntaxError, проверено пробой 18.12),
// а манифест без `scripting` — поэтому dist/firefox копируется во временный
// каталог, в content.js дописывается postMessage-оценщик (content world ↔
// main world через window.postMessage), а все асинхронные пробы запускаются
// kick'ом в window.__spikeMain[id] и опрашиваются отдельно.
//
// Артефакты: отчёт JSON (по умолчанию /tmp/opencode/page-fetch-spike-report.json),
// скриншоты dist/screenshots/page-fetch-spike-{brave,firefox}.png.
// Выход 0 — данные собраны у обоих браузеров.

import { spawn } from 'node:child_process';
import { appendFile, cp, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  addonPageUrl,
  ffprobeInfo,
  freePort,
  launchFirefox,
  makeListTools,
  makeStateOf,
  newestFile,
  openWatchPage,
  pollUntil,
  readLogReport,
  sleep,
} from './firefox-check.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = path.join(ROOT, 'dist');
const SHOTS = path.join(ROOT, 'dist', 'screenshots');
const TMP = '/tmp/opencode';
const VIDEO = 'dcKxYScvUsU';
// «Me at the zoo» — заведомо короткое видео с muxed-потоком (itag 18):
// покрывает muxed/noRange-путь, которого у основного видео может не быть.
const JAW_VIDEO = 'jNQXAC9IVRw';
const MIB = 1024 * 1024;
const RANGE_1M = 'bytes=0-1048575';
const BIG = 64 * MIB;

// --- Аргументы -------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    only: 'both',
    report: path.join(TMP, 'page-fetch-spike-report.json'),
    keepProfiles: false,
    video: VIDEO,
    click: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '--only': opts.only = next(); break;
      case '--report': opts.report = next(); break;
      case '--keep-profiles': opts.keepProfiles = true; break;
      case '--video': opts.video = next(); break;
      // Регулярка по подписи пункта: для длинных видео первый пункт
      // (1080p) может быть сверх лимита 2 ГиБ — кликаем заведомо доступный.
      case '--click': opts.click = next(); break;
      default: throw new Error(`неизвестный аргумент: ${arg}`);
    }
  }
  return opts;
}

// --- Минимальный CDP-клиент (Brave) ----------------------------------------

class MiniCdp {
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

  send(method, params = {}, timeoutMs = 240000) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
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
    ws.addEventListener('open', () => resolve(new MiniCdp(ws)), { once: true });
    ws.addEventListener('error', () => reject(new Error(`ws error: ${url}`)), { once: true });
  });
}

async function httpJson(port, endpoint) {
  const res = await fetch(`http://127.0.0.1:${port}${endpoint}`);
  return res.json();
}

async function waitForBrowser(port, timeoutMs = 60000) {
  return pollUntil(timeoutMs, async () => {
    try {
      const version = await httpJson(port, '/json/version');
      return version?.webSocketDebuggerUrl ? version : undefined;
    } catch { return undefined; }
  });
}

const makeEval = (cdp, contextId = null) => async (body) => {
  const res = await cdp.send('Runtime.evaluate', {
    expression: `(async () => {\n${body}\n})()`,
    awaitPromise: true,
    returnByValue: true,
    ...(contextId ? { contextId } : {}),
  });
  const exception = res.exceptionDetails;
  if (exception) {
    const text = exception.exception?.description ?? exception.text ?? '';
    throw new Error(text);
  }
  return res.result?.value ?? null;
};

// --- Страничные тела (обёртываются makeEval / ffMainKick в async-IIFE) -----

// Тело fetch-пробы: Range или поток с обрывом после abortAfter байт.
// Возвращает {status, bytes, ms, ...} или {error}.
function probeBody({ url, range = null, abortAfter = 0 }) {
  return `
  const t0 = performance.now();
  const out = {};
  try {
    const ctrl = ${abortAfter ? 'new AbortController()' : 'null'};
    const res = await fetch(${JSON.stringify(url)}, {
      headers: ${range ? `{ Range: ${JSON.stringify(range)} }` : 'undefined'},
      credentials: 'omit',
      signal: ctrl ? ctrl.signal : undefined,
    });
    out.status = res.status;
    out.contentRange = res.headers.get('content-range');
    out.contentType = res.headers.get('content-type');
    out.contentLength = res.headers.get('content-length');
    if (ctrl) {
      let bytes = 0;
      const reader = res.body.getReader();
      while (bytes < ${abortAfter}) {
        const step = await reader.read();
        if (step.done) break;
        bytes += step.value ? step.value.length : 0;
        if (bytes >= ${abortAfter}) ctrl.abort();
      }
      out.bytes = bytes;
    } else {
      const buf = await res.arrayBuffer();
      out.bytes = buf.byteLength;
    }
  } catch (error) {
    out.error = (error && error.name ? error.name : 'Error') + ': '
      + (error && error.message ? error.message : String(error));
  }
  out.ms = Math.round(performance.now() - t0);
  return out;`;
}

const blobProbeBody = (size) => `
  const bytes = new Uint8Array(${size}).fill(0x5a);
  return { blobUrl: URL.createObjectURL(new Blob([bytes])), size: ${size} };
`;

const anchorClickBody = (href, name) => `
  const a = document.createElement('a');
  a.href = ${JSON.stringify(href)};
  a.download = ${JSON.stringify(name)};
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
  return true;
`;

const quotaBody = `return await navigator.storage.estimate();`;

const blobAliveBody = (blobUrl) => `
  try {
    const res = await fetch(${JSON.stringify(blobUrl)});
    const blob = await res.blob();
    return { alive: true, size: blob.size };
  } catch (error) {
    return { alive: false, error: String(error && error.message ? error.message : error) };
  }`;

// InnerTube ANDROID из страницы: muxed/аудио-ссылки и проверка noRange-пути.
function innertubeAndroidBody(videoId) {
  return `
  const ytcfg = window.ytcfg || null;
  const key = (ytcfg && ytcfg.get && ytcfg.get('INNERTUBE_API_KEY'))
    || 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
  const visitor = (ytcfg && ytcfg.get && ytcfg.get('VISITOR_DATA')) || '';
  const client = { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 30, osName: 'Android', osVersion: '11' };
  if (visitor) client.visitorData = visitor;
  const body = { context: { client }, videoId: ${JSON.stringify(videoId)}, contentCheckOk: true, racyCheckOk: true };
  if (visitor) body.visitorData = visitor;
  const headers = {
    'content-type': 'application/json',
    'X-YouTube-Client-Name': '3',
    'X-YouTube-Client-Version': '20.10.38',
    'X-Goog-Api-Format-Version': '2',
  };
  if (visitor) headers['X-Goog-Visitor-Id'] = visitor;
  const out = { hasVisitor: Boolean(visitor) };
  try {
    const res = await fetch('https://www.youtube.com/youtubei/v1/player?key=' + key + '&prettyPrint=false', {
      method: 'POST', headers, body: JSON.stringify(body), credentials: 'omit',
    });
    out.httpStatus = res.status;
    const data = await res.json();
    out.playability = data?.playabilityStatus?.status ?? null;
    const pick = (f) => ({
      itag: f.itag, qualityLabel: f.qualityLabel ?? null,
      contentLength: f.contentLength ?? null, mimeType: f.mimeType ?? null, url: f.url ?? null,
    });
    out.muxed = (data?.streamingData?.formats ?? []).filter((f) => f.url).map(pick);
    out.audio = (data?.streamingData?.adaptiveFormats ?? []).filter((f) => f.url && f.itag === 140).map(pick);
  } catch (error) {
    out.error = String(error && error.message ? error.message : error);
  }
  return out;`;
}

// Квота и масштабная запись OPFS (мост 2): до 2,5 ГиБ с flush каждые 32 МиБ,
// выборки байтов-маркеров, File-обёртка с MIME (как staging.finish).
function opfsScaleBody() {
  return `
  const est0 = await navigator.storage.estimate();
  const root = await navigator.storage.getDirectory();
  const file = await root.getFileHandle('spike-scale.bin', { create: true });
  const chunk = new Uint8Array(1048576).fill(0x5a);
  const TARGET = Math.round(2.5 * 1073741824);
  const FLUSH = 32 * 1048576;
  const out = {
    quota: est0.quota, usage: est0.usage, written: 0, quotaError: null,
    target: TARGET,
  };
  const t0 = performance.now();
  let writable = null;
  try {
    writable = await file.createWritable();
    while (out.written < TARGET) {
      await writable.write(chunk);
      out.written += chunk.length;
      if (out.written % FLUSH === 0) await writable.flush?.();
    }
  } catch (error) {
    out.quotaError = (error && error.name ? error.name : 'Error') + ': '
      + (error && error.message ? error.message : String(error));
    out.atBytes = out.written;
  }
  out.ms = Math.round(performance.now() - t0);
  out.mibPerSec = out.ms > 0 ? Math.round((out.written / ${MIB}) / (out.ms / 1000)) : null;
  try { if (writable) await writable.close(); } catch (error) { out.closeError = String(error); }
  const est1 = await navigator.storage.estimate();
  out.quotaAfter = est1.quota;
  out.usageAfter = est1.usage;
  const handle = await file.getFile();
  out.fileSize = handle.size;
  const readAt = async (off) => {
    const buf = await handle.slice(off, off + 4).arrayBuffer();
    return [...new Uint8Array(buf)];
  };
  out.spotHead = out.written >= 4 ? await readAt(0) : null;
  out.spotMid = out.written > 2097152 ? await readAt(Math.floor(out.written / 2)) : null;
  out.spotTail = out.written >= 1048576 ? await readAt(out.written - 1048576) : null;
  const wrapped = new File([handle], 'spike-bridge2.bin', { type: 'video/mp4' });
  out.blobUrl = URL.createObjectURL(wrapped);
  return out;`;
}

const opfsCleanupBody = (blobUrl) => `
  try { URL.revokeObjectURL(${JSON.stringify(blobUrl)}); } catch { /* уже удалён */ }
  const root = await navigator.storage.getDirectory();
  await root.removeEntry('spike-scale.bin');
  return true;`;

// downloads API (тела для makeEval / Firefox-kick).
const dlDownloadBody = (url, filename) => `
  const api = globalThis.browser ?? globalThis.chrome;
  return await api.downloads.download({
    url: ${JSON.stringify(url)}, filename: ${JSON.stringify(filename)},
    conflictAction: 'uniquify', saveAs: false,
  });`;

const dlSearchBody = (id) => `
  const api = globalThis.browser ?? globalThis.chrome;
  const found = await api.downloads.search({ id: ${JSON.stringify(id)} });
  const d = Array.isArray(found) ? found[0] : null;
  return d ? {
    state: d.state, exists: d.exists, bytes: d.bytes ?? null,
    filename: d.filename ?? null, error: d.error ?? null,
  } : { state: 'notfound' };`;

const dlCancelBody = (id) => `
  const api = globalThis.browser ?? globalThis.chrome;
  await api.downloads.cancel(${JSON.stringify(id)});
  return true;`;

const dlEraseBody = (id) => `
  const api = globalThis.browser ?? globalThis.chrome;
  await api.downloads.erase({ id: ${JSON.stringify(id)} });
  return true;`;

const sessionProbe = (videoId) => `
  const all = await browser.storage.session.get(null);
  const entry = all[${JSON.stringify(`player:${videoId}`)}];
  if (!entry || !entry.player) return { found: false, keys: Object.keys(all) };
  return { found: true, player: entry.player };`;

const clickFirstItem = (match = '') => `
  const portal = document.getElementById('broloader-portal');
  const els = [...(portal?.querySelectorAll('[role="option"]') ?? [])];
  const re = ${match ? `new RegExp(${JSON.stringify(match)})` : 'null'};
  const el = (re && els.find((e) => re.test(e.textContent))) || els[0] || null;
  if (!el) return null;
  el.click();
  return (el.querySelector('.broloader-item-label')?.textContent ?? el.textContent).trim();`;

const overlayBody = (text) => `
  const old = document.getElementById('bro-spike-overlay');
  if (old) old.remove();
  const div = document.createElement('div');
  div.id = 'bro-spike-overlay';
  div.style.cssText = 'position:fixed;left:8px;top:8px;z-index:2147483646;'
    + 'background:rgba(0,0,0,.85);color:#eee;font:12px/1.5 monospace;'
    + 'padding:10px 14px;white-space:pre;border-radius:6px;max-width:1200px;';
  div.textContent = ${JSON.stringify(text)};
  document.body.append(div);
  return true;`;

// --- Firefox: оценщик в content world + kick-обёртки -----------------------

// Дописывается в конец content.js (копия dist/firefox). Получает
// {__broSpike:'fetch'|'blob', id, ...}, отвечает postMessage — единственный
// канал между main world и content world без `scripting`-правы.
const SPIKE_CONTENT_SNIPPET = `

// --- page-fetch-spike (T14.1): fetch/blob-оценщик в content world ---
window.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.__broSpike === 'blob') {
    const bytes = new Uint8Array(data.size ?? 16 * 1024 * 1024).fill(0x5a);
    window.postMessage({
      __broSpike: 'result', id: data.id, size: data.size,
      blobUrl: URL.createObjectURL(new Blob([bytes])),
    }, '*');
    return;
  }
  if (data.__broSpike !== 'fetch') return;
  (async () => {
    const out = { __broSpike: 'result', id: data.id };
    const t0 = performance.now();
    try {
      const ctrl = data.abortAfter ? new AbortController() : null;
      const res = await fetch(data.url, {
        headers: data.headers ?? undefined,
        credentials: 'omit',
        signal: ctrl ? ctrl.signal : undefined,
      });
      out.status = res.status;
      out.contentRange = res.headers.get('content-range');
      out.contentType = res.headers.get('content-type');
      if (ctrl) {
        let bytes = 0;
        const reader = res.body.getReader();
        while (bytes < data.abortAfter) {
          const step = await reader.read();
          if (step.done) break;
          bytes += step.value ? step.value.length : 0;
          if (bytes >= data.abortAfter) ctrl.abort();
        }
        out.bytes = bytes;
      } else {
        const buf = await res.arrayBuffer();
        out.bytes = buf.byteLength;
      }
    } catch (error) {
      out.error = (error && error.name ? error.name : 'Error') + ': '
        + (error && error.message ? error.message : String(error));
    }
    out.ms = Math.round(performance.now() - t0);
    window.postMessage(out, '*');
  })();
});
`;

// Main world: склад результатов content-оценщика.
const CONTENT_LISTENER_BOOT = `
    window.__spikeResults = window.__spikeResults || {};
    if (!window.__spikeBound) {
      window.__spikeBound = true;
      window.addEventListener('message', (event) => {
        const data = event.data;
        if (data && data.__broSpike === 'result') window.__spikeResults[data.id] = data;
      });
    }
`;

function ffMainKick(id, body) {
  return `
    window.__spikeMain = window.__spikeMain || {};
    window.__spikeMain[${JSON.stringify(id)}] = null;
    (async () => {
      try {
        window.__spikeMain[${JSON.stringify(id)}] = await (async () => { ${body} })();
      } catch (error) {
        window.__spikeMain[${JSON.stringify(id)}] = { error: String(error && error.message ? error.message : error) };
      }
    })();
    return true;`;
}

function ffContentKick(id, { url, range = null, abortAfter = 0 }) {
  return `${CONTENT_LISTENER_BOOT}
    window.__spikeResults[${JSON.stringify(id)}] = null;
    window.postMessage({
      __broSpike: 'fetch', id: ${JSON.stringify(id)}, url: ${JSON.stringify(url)},
      headers: ${range ? `{ Range: ${JSON.stringify(range)} }` : 'null'},
      abortAfter: ${abortAfter || 0},
    }, '*');
    return true;`;
}

function ffContentBlobKick(id, size) {
  return `${CONTENT_LISTENER_BOOT}
    window.__spikeResults[${JSON.stringify(id)}] = null;
    window.postMessage({ __broSpike: 'blob', id: ${JSON.stringify(id)}, size: ${size} }, '*');
    return true;`;
}

// --- Хелперы ---------------------------------------------------------------

const hostPath = (url) => String(url ?? '').split('?')[0];

function briefFormat(f) {
  return f && {
    itag: f.itag,
    kind: f.kind,
    qualityLabel: f.qualityLabel ?? null,
    height: f.height ?? null,
    contentLength: f.contentLength ?? null,
    noRange: f.noRange ?? null,
    mimeType: f.mimeType ?? null,
  };
}

function pickFromPlayer(player) {
  const formats = (player?.formats ?? []).filter((f) => f.url);
  const video = formats
    .filter((f) => f.kind === 'video')
    .sort((a, b) => (b.height ?? 0) - (a.height ?? 0))[0] ?? null;
  const audio = formats.find((f) => f.kind === 'audio' && f.itag === 140)
    ?? formats.find((f) => f.kind === 'audio') ?? null;
  const muxed = formats.find((f) => f.kind === 'muxed') ?? null;
  return {
    client: player?.client ?? null,
    titleLength: String(player?.title ?? '').length,
    durationMs: player?.durationMs ?? null,
    video: briefFormat(video),
    audio: briefFormat(audio),
    muxed: briefFormat(muxed),
    videoUrl: video?.url ?? null,
    audioUrl: audio?.url ?? null,
    muxedUrl: muxed?.url ?? null,
  };
}

function batterySetFromCache(picked, android, jaw) {
  const set = [];
  if (picked.videoUrl) set.push({ name: 'video-1m', url: picked.videoUrl, range: RANGE_1M });
  if (picked.audioUrl) set.push({ name: 'audio-1m', url: picked.audioUrl, range: RANGE_1M });
  if (picked.muxedUrl) set.push({ name: 'muxed-1m', url: picked.muxedUrl, range: RANGE_1M });
  // Путь без Range (plain GET): так ходит muxed-доборка ANDROID
  // (noRangeDefault). Отдельная проба, потому что muxed-URL у свежих
  // ответов YouTube может не быть вовсе.
  if (picked.audioUrl) set.push({ name: 'plain-get', url: picked.audioUrl, abortAfter: MIB });
  // Muxed-поток заведомо существующего короткого видео + путь без Range
  // (у ANDROID в normalizeFormat noRange по умолчанию true).
  const jawMuxed = (jaw?.muxed ?? [])[0] ?? null;
  if (jawMuxed?.url) {
    set.push({ name: 'jaw-muxed-range', url: jawMuxed.url, range: RANGE_1M });
    set.push({ name: 'jaw-muxed-full', url: jawMuxed.url, abortAfter: MIB });
  }
  const androidMuxed = (android?.muxed ?? [])[0] ?? null;
  if (androidMuxed?.url) {
    set.push({ name: 'android-noRange', url: androidMuxed.url, abortAfter: MIB });
    set.push({ name: 'android-range-1m', url: androidMuxed.url, range: RANGE_1M });
  }
  return set;
}

async function dirNames(dir) {
  try { return new Set(await readdir(dir)); } catch { return new Set(); }
}

// Новый завершённый файл в каталоге загрузок (имя любое — Chromium иногда
// теряет filename, troubleshooting §2; сопоставляем по «нового нет»).
async function waitNewFile(dir, before, timeoutMs = 60000) {
  return pollUntil(timeoutMs, async () => {
    for (const name of await readdir(dir)) {
      if (before.has(name)) continue;
      if (/\.(crdownload|part)$/.test(name)) continue;
      try {
        const st = await stat(path.join(dir, name));
        if (st.isFile() && st.size > 0) return { name, size: st.size };
      } catch { /* исчез между readdir и stat */ }
    }
    return undefined;
  });
}

// CDP отдаёт заголовки как на проводе (Origin/Referer с заглавной) —
// ищем без учёта регистра.
function lowerHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h ?? {})) out[String(k).toLowerCase()] = v;
  return out;
}

function drainNetwork(store) {
  const out = [];
  for (const r of store.values()) {
    if (!/googlevideo\.com/.test(r.url ?? '')) continue;
    const req = lowerHeaders(r.reqHeaders);
    const res = lowerHeaders(r.response?.headers);
    out.push({
      url: hostPath(r.url),
      origin: req.origin ?? null,
      referer: req.referer ?? null,
      range: req.range ?? null,
      userAgent: String(req['user-agent'] ?? '').slice(0, 80) || null,
      status: r.response?.status ?? null,
      contentRange: res['content-range'] ?? null,
      contentDisposition: res['content-disposition'] ?? null,
      failed: r.failed ?? null,
      blockedReason: r.blockedReason ?? null,
      encodedDataLength: r.encodedDataLength ?? null,
    });
  }
  return out;
}

function attachNetwork(cdp, store) {
  cdp.on('Network.requestWillBeSent', (p) => {
    store.set(p.requestId, { url: p.request?.url, reqHeaders: p.request?.headers ?? {} });
  });
  cdp.on('Network.responseReceived', (p) => {
    const entry = store.get(p.requestId) ?? {};
    entry.response = { status: p.response?.status ?? null, headers: p.response?.headers ?? {} };
    store.set(p.requestId, entry);
  });
  cdp.on('Network.loadingFailed', (p) => {
    const entry = store.get(p.requestId) ?? {};
    entry.failed = p.errorText ?? null;
    entry.blockedReason = p.blockedReason ?? null;
    store.set(p.requestId, entry);
  });
  cdp.on('Network.loadingFinished', (p) => {
    const entry = store.get(p.requestId) ?? {};
    entry.encodedDataLength = p.encodedDataLength ?? null;
    store.set(p.requestId, entry);
  });
}

async function jobSeries(stateOf, timeoutMs, stepMs = 3000) {
  const series = [];
  const t0 = Date.now();
  const deadline = t0 + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const state = await stateOf('video').catch(() => null);
    if (JSON.stringify(state) !== JSON.stringify(last)) {
      series.push({ t: Math.round((Date.now() - t0) / 1000), state });
    }
    last = state;
    if (state && ['done', 'error', 'idle', 'unavailable'].includes(state.state)) break;
    await sleep(stepMs);
  }
  return series;
}

function ringEntries(report) {
  const entries = (report?.entries ?? []).slice(0, 120).map((entry) => {
    if (entry && typeof entry === 'object') {
      const { ts, level, scope, event, data } = entry;
      return { ts: ts ?? null, level: level ?? null, scope: scope ?? null, event: event ?? null, data: data ?? null };
    }
    return entry;
  });
  return { count: (report?.entries ?? []).length, entries, errors: (report?.errors ?? []).slice(0, 20) };
}

function overlayLines(name, sec) {
  const lines = [
    `BROLOADER PAGE-FETCH SPIKE (T14.1) — ${name} — ${sec.startedAt ?? ''}`,
    `video ${sec.videoId}, player client: ${sec.cache?.client ?? '?'}`,
    '',
    'fetch battery (credentials omit):',
  ];
  for (const row of sec.battery ?? []) {
    const verdict = row.error ? `ERR ${row.error}` : `${row.status} ${row.bytes}B ${row.ms}ms`;
    lines.push(`  ${String(row.name).padEnd(16)} ${String(row.context).padEnd(8)} ${verdict}`);
  }
  for (const row of sec.offBattery ?? []) {
    const verdict = row.error ? `ERR ${row.error}` : `${row.status} ${row.bytes}B ${row.ms}ms`;
    lines.push(`  ${String(row.name).padEnd(16)} off(offscreen) ${verdict}`);
  }
  if (sec.consecutive?.length) {
    lines.push(`consecutive 5x1MiB (content): ${sec.consecutive.map((r) => r.status ?? r.error).join(', ')}`);
  }
  for (const r of sec.bigReads ?? []) {
    lines.push(`big read 64MiB (${r.context}): ${r.status ?? r.error}, ${r.bytes ?? '?'}B, ${r.ms ?? '?'}ms`);
  }
  lines.push('', `quota ext: ${sec.quota?.ext?.quota ?? '?'} B, page: ${sec.quota?.page?.quota ?? '?'} B`);
  const bridges = sec.bridges ?? {};
  if (bridges.blob) {
    lines.push(`bridge blob→downloads: ${bridges.blob.search?.state ?? '?'} file=${bridges.blob.disk?.name ?? '?'} ${bridges.blob.disk?.size ?? '?'}B`);
    if (bridges.blob.survival) lines.push(`  blob survival after nav: ${JSON.stringify(bridges.blob.survival)}`);
  }
  if (bridges.opfs) {
    const s = bridges.opfs.scale ?? {};
    lines.push(`bridge opfs: wrote ${s.written ?? '?'}B (${s.mibPerSec ?? '?'}MiB/s) ${s.quotaError ?? ''} download=${bridges.opfs.search?.state ?? '?'} file=${bridges.opfs.disk?.name ?? '?'}`);
  }
  if (bridges.anchor) {
    lines.push(`bridge anchor: ${bridges.anchor.blob?.disk?.name ?? '?'} ${bridges.anchor.blob?.disk?.size ?? '?'}B; cross: ${bridges.anchor.cross?.disk?.name ?? (bridges.anchor.cross?.navigated ? 'navigated' : '?')}`);
  }
  if (sec.job?.terminal?.state) {
    lines.push(`job: ${sec.job.terminal.state.state ?? '?'} ${sec.job.terminal.state.meta ?? ''} file=${sec.job.file?.name ?? '-'}`);
  }
  return lines;
}

function printSummary(report) {
  for (const [name, sec] of Object.entries(report.browsers ?? {})) {
    console.log(`\n=== ${name} ===`);
    if (sec.error) { console.log('  ERROR:', sec.error.split('\n').slice(0, 3).join('\n')); continue; }
    console.log(`  client: ${sec.cache?.client ?? '?'}; battery:`);
    for (const row of sec.battery ?? []) {
      console.log(`    ${row.name}/${row.context}: ${row.error ?? `${row.status} ${row.bytes}B ${row.ms}ms`}`);
    }
    for (const row of sec.offBattery ?? []) {
      console.log(`    ${row.name}/off: ${row.error ?? `${row.status} ${row.bytes}B ${row.ms}ms`}`);
    }
    if (sec.consecutive?.length) {
      console.log(`  consecutive: ${sec.consecutive.map((r) => r.status ?? r.error).join(', ')}`);
    }
    for (const r of sec.bigReads ?? []) {
      console.log(`  bigRead/${r.context}: ${r.status ?? r.error} ${r.bytes}B ${r.ms}ms`);
    }
    if (sec.quota) console.log(`  quota ext: ${sec.quota.ext?.quota} page: ${sec.quota.page?.quota}`);
    if (sec.bridges?.blob) console.log(`  bridge blob: ${sec.bridges.blob.search?.state ?? '?'} disk=${JSON.stringify(sec.bridges.blob.disk)}`);
    if (sec.bridges?.opfs?.scale) {
      const s = sec.bridges.opfs.scale;
      console.log(`  bridge opfs: wrote ${s.written}B in ${s.ms}ms (${s.mibPerSec} MiB/s) ${s.quotaError ?? ''} dl=${sec.bridges.opfs.search?.state ?? '?'} disk=${JSON.stringify(sec.bridges.opfs.disk)}`);
    }
    if (sec.bridges?.anchor) console.log(`  bridge anchor: ${JSON.stringify(sec.bridges.anchor.blob?.disk)} cross=${JSON.stringify(sec.bridges.anchor.cross)}`);
    if (sec.job) console.log(`  job: ${JSON.stringify(sec.job.terminal?.state?.state ?? null)} ${sec.job.terminal?.state?.meta ?? ''} file=${JSON.stringify(sec.job.file)}`);
    console.log(`  screenshot: ${sec.screenshot ?? '-'}`);
  }
}

// --- Brave (Chromium) ------------------------------------------------------

async function runBrave(opts) {
  const sec = { name: 'brave', videoId: opts.video, startedAt: new Date().toISOString() };
  const port = await freePort();
  const profileDir = await mkdtemp(path.join(TMP, 'broloader-spike-brave-'));
  const downloadDir = await mkdtemp(path.join(TMP, 'broloader-spike-dl-'));
  sec.port = port;

  const child = spawn('/usr/bin/brave', [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    `--load-extension=${path.join(DIST, 'chrome')}`,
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

  const state = { browserCdp: null, pageCdp: null, offCdp: null, prodCdp: null };
  try {
    const version = await waitForBrowser(port);
    if (!version) throw new Error('Brave не поднялся за 60 с');
    state.browserCdp = await connectWs(version.webSocketDebuggerUrl);
    sec.userAgent = version['User-Agent'] ?? null;
    await state.browserCdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });

    // Страница YouTube.
    const targets0 = await httpJson(port, '/json/list');
    const pageTarget = targets0.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!pageTarget) throw new Error('нет page-таргета');
    state.pageCdp = await connectWs(pageTarget.webSocketDebuggerUrl);
    await state.pageCdp.send('Page.enable');
    await state.pageCdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });

    // Контексты исполнения: main world + isolated world контент-скрипта.
    const contexts = [];
    state.pageCdp.on('Runtime.executionContextCreated', (p) => contexts.push(p.context ?? p));
    await state.pageCdp.send('Runtime.enable');
    const netPage = new Map();
    await state.pageCdp.send('Network.enable');
    attachNetwork(state.pageCdp, netPage);

    let lastLoadTs = -1;
    state.pageCdp.on('Page.loadEventFired', (p) => { lastLoadTs = p.timestamp ?? Date.now() / 1000; });
    const navigate = async (url, timeoutMs = 90000) => {
      const before = lastLoadTs;
      await state.pageCdp.send('Page.navigate', { url });
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (lastLoadTs > before) return true;
        await sleep(150);
      }
      return false;
    };

    const jsMain = makeEval(state.pageCdp);
    sec.pageReady = await openWatchPage({ js: jsMain, navigate, videoId: opts.video });
    if (!sec.pageReady) throw new Error('watch-страница не открылась');
    sec.userAgent = sec.userAgent ?? await jsMain('return navigator.userAgent').catch(() => null);

    // ID расширения: любой таргет chrome-extension://.
    const extId = await pollUntil(30000, async () => {
      const infos = (await state.browserCdp.send('Target.getTargets')).targetInfos ?? [];
      const found = infos.find((t) => t.url?.startsWith('chrome-extension://'));
      return found ? /chrome-extension:\/\/([\w-]+)/.exec(found.url)?.[1] ?? undefined : undefined;
    });
    sec.extId = extId;
    if (!extId) throw new Error('расширение не нашлось в таргетах');

    // Content world: контекст с chrome.runtime.id == id расширения.
    let contentCtxId = null;
    await sleep(600);
    for (const context of contexts) {
      if (context?.auxData?.isDefault) continue;
      const probe = await makeEval(state.pageCdp, context.id)(
        'const api = globalThis.chrome ?? globalThis.browser; return (api && api.runtime && api.runtime.id) || "";',
      ).catch(() => '');
      if (probe === extId) { contentCtxId = context.id; break; }
    }
    sec.contentContext = contentCtxId ? { found: true, id: contentCtxId } : { found: false, seen: contexts.length };
    const jsContent = makeEval(state.pageCdp, contentCtxId);

    // Extension-вкладка offscreen.html: тот же origin, что у offscreen-документа.
    const { targetId } = await state.browserCdp.send('Target.createTarget', {
      url: `chrome-extension://${extId}/offscreen.html`,
    });
    const offWsUrl = await pollUntil(20000, async () => {
      const list = await httpJson(port, '/json/list');
      const t = list.find((x) => x.id === targetId && x.webSocketDebuggerUrl);
      return t ? t.webSocketDebuggerUrl : undefined;
    });
    state.offCdp = await connectWs(offWsUrl);
    await state.offCdp.send('Runtime.enable');
    await state.offCdp.send('Network.enable');
    const netOff = new Map();
    attachNetwork(state.offCdp, netOff);
    const jsOff = makeEval(state.offCdp);
    sec.offContext = { href: await jsOff('return location.href') };

    // Кэш player: фон пишет его после PLAYER_FETCH из контент-скрипта.
    const { openList } = makeListTools({ js: jsMain });
    await openList('video');
    const session = await pollUntil(60000, async () => {
      const value = await jsOff(sessionProbe(opts.video)).catch(() => null);
      return value?.found ? value : undefined;
    });
    if (!session) throw new Error('кэш player не появился в storage.session');
    const picked = pickFromPlayer(session.player);
    sec.cache = picked;

    // ANDROID из страницы: noRange/muxed-путь; JAW — muxed заведомо
    // существующего короткого видео (у основного его может не быть).
    sec.innertubeAndroid = await jsMain(innertubeAndroidBody(opts.video));
    sec.innertubeJaw = await jsMain(innertubeAndroidBody(JAW_VIDEO));
    const battery = batterySetFromCache(picked, sec.innertubeAndroid, sec.innertubeJaw);

    // Продакшн-задача: клик по первому пункту → offscreen-документ → fetch.
    const beforeJob = await dirNames(downloadDir);
    let clicked = await jsMain(clickFirstItem(opts.click));
    if (!clicked) {
      // Портал мог закрыться за время подготовки (создание вкладки уводит фокус).
      await openList('video');
      clicked = await jsMain(clickFirstItem(opts.click));
    }
    sec.job = { clicked, offscreenSeen: null, series: [], terminal: null, file: null, probe: null };
    const netProd = new Map();
    sec.job.offscreenSeen = await pollUntil(20000, async () => {
      const infos = (await state.browserCdp.send('Target.getTargets')).targetInfos ?? [];
      const off = infos.find((t) => (t.url ?? '').includes('offscreen.html') && t.type !== 'page');
      if (!off) return undefined;
      if (!state.prodCdp) {
        const ws = await pollUntil(10000, async () => {
          const list = await httpJson(port, '/json/list');
          const t = list.find((x) => x.id === off.targetId && x.webSocketDebuggerUrl);
          return t ? t.webSocketDebuggerUrl : undefined;
        });
        if (ws) {
          state.prodCdp = await connectWs(ws);
          await state.prodCdp.send('Network.enable');
          attachNetwork(state.prodCdp, netProd);
        }
      }
      return { type: off.type, url: hostPath(off.url) };
    }) ?? null;
    const stateOf = makeStateOf(jsMain);
    sec.job.series = await jobSeries(stateOf, 45000);
    sec.job.terminal = sec.job.series.at(-1) ?? null;
    if (sec.job.terminal?.state?.state === 'done') {
      sec.job.file = await waitNewFile(downloadDir, beforeJob, 60000) ?? null;
      if (sec.job.file) sec.job.probe = await ffprobeInfo(path.join(downloadDir, sec.job.file.name)).catch(() => null);
    }

    // Battery: три контекста × набор ссылок.
    sec.battery = [];
    const contextsToRun = [
      ['main', jsMain],
      ['content', jsContent],
      ['off', jsOff],
    ];
    for (const item of battery) {
      for (const [label, js] of contextsToRun) {
        const body = probeBody({ url: item.url, range: item.range ?? null, abortAfter: item.abortAfter ?? 0 });
        let result;
        try {
          result = await js(body);
        } catch (error) {
          result = { error: String(error && error.message ? error.message : error) };
        }
        sec.battery.push({ name: item.name, context: label, url: hostPath(item.url), ...result });
        await sleep(200);
      }
    }

    // Пять последовательных чанков из content world + большой поток
    // (64 МиБ) из трёх контекстов: точка отрыва пользователя — тело потока.
    sec.consecutive = [];
    sec.bigReads = [];
    if (picked.videoUrl) {
      for (let i = 0; i < 5; i += 1) {
        const start = i * MIB;
        const result = await jsContent(
          probeBody({ url: picked.videoUrl, range: `bytes=${start}-${start + MIB - 1}` }),
        ).catch((error) => ({ error: String(error && error.message ? error.message : error) }));
        sec.consecutive.push(result);
      }
      const end = Math.min(BIG, (picked.video?.contentLength ?? BIG) - 1);
      for (const [label, js] of [['main', jsMain], ['off', jsOff], ['content', jsContent]]) {
        const result = await js(
          probeBody({ url: picked.videoUrl, range: `bytes=0-${Math.max(end, 0)}` }),
        ).catch((error) => ({ error: String(error && error.message ? error.message : error) }));
        sec.bigReads.push({ context: label, ...result });
      }
    }

    // Квоты: extension origin и page origin.
    sec.quota = {
      ext: await jsOff(quotaBody).catch((error) => ({ error: String(error && error.message ? error.message : error) })),
      page: await jsMain(quotaBody).catch((error) => ({ error: String(error && error.message ? error.message : error) })),
    };

    // Мост 1: blob на странице → downloads.download из extension-страницы.
    sec.bridges = {};
    const blob1 = await jsContent(blobProbeBody(16 * MIB));
    sec.bridges.blob = { created: blob1 };
    const beforeB1 = await dirNames(downloadDir);
    const dl1 = await jsOff(dlDownloadBody(blob1.blobUrl, 'spike-bridge1.bin'));
    sec.bridges.blob.downloadId = dl1;
    sec.bridges.blob.search = await pollUntil(60000, async () => {
      const value = await jsOff(dlSearchBody(dl1)).catch(() => null);
      return value && ['complete', 'interrupted'].includes(value.state) ? value : undefined;
    }) ?? null;
    sec.bridges.blob.disk = await waitNewFile(downloadDir, beforeB1, 30000) ?? null;
    // Отмена: второй blob, мгновенный cancel.
    const before2 = await dirNames(downloadDir);
    const blob2 = await jsContent(blobProbeBody(4 * MIB));
    const dl2 = await jsOff(dlDownloadBody(blob2.blobUrl, 'spike-bridge1-cancel.bin'));
    sec.bridges.blob.cancel = { id: dl2 };
    await jsOff(dlCancelBody(dl2)).catch(() => {});
    sec.bridges.blob.cancel.search = await pollUntil(20000, async () => {
      const value = await jsOff(dlSearchBody(dl2)).catch(() => null);
      return value && ['complete', 'interrupted'].includes(value.state) ? value : undefined;
    }) ?? null;
    await sleep(1000);
    sec.bridges.blob.cancel.residue = (await readdir(downloadDir)).filter(
      (name) => !before2.has(name) && !beforeJob.has(name),
    );
    await jsOff(dlEraseBody(dl1)).catch(() => {});
    await jsOff(dlEraseBody(dl2)).catch(() => {});
    await jsMain(`URL.revokeObjectURL(${JSON.stringify(blob1.blobUrl)}); return true;`).catch(() => {});
    await jsMain(`URL.revokeObjectURL(${JSON.stringify(blob2.blobUrl)}); return true;`).catch(() => {});

    // Мост 2: OPFS в контексте расширения → downloads.download.
    const before3 = await dirNames(downloadDir);
    const scale = await jsOff(opfsScaleBody()).catch((error) => ({ error: String(error && error.message ? error.message : error) }));
    sec.bridges.opfs = { scale };
    if (scale?.blobUrl) {
      const dl3 = await jsOff(dlDownloadBody(scale.blobUrl, 'spike-bridge2.bin'));
      sec.bridges.opfs.downloadId = dl3;
      sec.bridges.opfs.search = await pollUntil(150000, async () => {
        const value = await jsOff(dlSearchBody(dl3)).catch(() => null);
        return value && ['complete', 'interrupted'].includes(value.state) ? value : undefined;
      }) ?? null;
      sec.bridges.opfs.disk = await waitNewFile(downloadDir, before3, 120000) ?? null;
    }
    await jsOff(opfsCleanupBody(scale?.blobUrl ?? '')).catch(() => {});
    if (sec.bridges.opfs.downloadId !== undefined) {
      await jsOff(dlEraseBody(sec.bridges.opfs.downloadId)).catch(() => {});
    }

    // Мост 3: <a download> на странице (blob + cross-origin).
    const before4 = await dirNames(downloadDir);
    const blob3 = await jsMain(blobProbeBody(16 * MIB));
    sec.bridges.anchor = { blob: { created: blob3 } };
    await jsMain(anchorClickBody(blob3.blobUrl, 'spike-bridge3.bin'));
    sec.bridges.anchor.blob.disk = await waitNewFile(downloadDir, before4, 30000) ?? null;
    if (picked.audioUrl) {
      const hrefBefore = await jsMain('return location.href');
      const before5 = await dirNames(downloadDir);
      await jsMain(anchorClickBody(picked.audioUrl, 'spike-bridge3-cross.bin'));
      sec.bridges.anchor.cross = {
        disk: await waitNewFile(downloadDir, before5, 25000) ?? null,
      };
      await sleep(2000);
      const hrefAfter = await jsMain('return location.href').catch(() => hrefBefore);
      sec.bridges.anchor.cross.navigated = hrefAfter !== hrefBefore;
      if (hrefAfter !== hrefBefore) {
        await navigate(`https://www.youtube.com/watch?v=${opts.video}`, 60000);
        await pollUntil(20000, async () =>
          (await jsMain(`return document.documentElement.getAttribute('data-broloader')`)) === 'active' ? true : undefined,
        );
      }
    }
    await jsMain(`URL.revokeObjectURL(${JSON.stringify(blob3.blobUrl)}); return true;`).catch(() => {});

    // Состояние задачи после мостов: длинная загрузка могла завершиться
    // уже после окна jobSeries.
    sec.job.after = await stateOf('video').catch(() => null);

    // Кольцевой журнал: события задачи (ожидаем job.error с Failed to fetch).
    const ring = await readLogReport({ js: jsOff }).catch((error) => ({ error: String(error && error.message ? error.message : error) }));
    sec.ring = ring?.error ? { error: ring.error } : ringEntries(ring);

    sec.network = { off: drainNetwork(netOff), page: drainNetwork(netPage), prod: drainNetwork(netProd) };
    sec.downloadsDir = (await readdir(downloadDir)).sort();

    // Скриншот с оверлеем результатов.
    const overlay = overlayLines('brave', sec);
    await jsMain(overlayBody(overlay.join('\n')));
    const { data } = await state.pageCdp.send('Page.captureScreenshot', { format: 'png' });
    const shot = path.join(SHOTS, 'page-fetch-spike-brave.png');
    await mkdir(SHOTS, { recursive: true });
    await writeFile(shot, Buffer.from(data, 'base64'));
    sec.screenshot = path.relative(ROOT, shot);
  } finally {
    state.prodCdp?.close();
    state.offCdp?.close();
    state.pageCdp?.close();
    state.browserCdp?.close();
    child.kill('SIGTERM');
    await sleep(500);
    if (!opts.keepProfiles) {
      await rm(profileDir, { recursive: true, force: true }).catch(() => {});
      await rm(downloadDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  sec.finishedAt = new Date().toISOString();
  return sec;
}

// --- Firefox ---------------------------------------------------------------

async function runFirefox(opts) {
  const sec = { name: 'firefox', videoId: opts.video, startedAt: new Date().toISOString() };
  const ytUrl = `https://www.youtube.com/watch?v=${opts.video}`;

  // Копия dist/firefox с оценщиком в content.js.
  const extDir = await mkdtemp(path.join(TMP, 'broloader-spike-ff-'));
  await cp(path.join(DIST, 'firefox'), extDir, { recursive: true });
  await appendFile(path.join(extDir, 'content.js'), SPIKE_CONTENT_SNIPPET);

  const ctx = await launchFirefox({
    jobProfile: true,
    addonDir: extDir,
    shotPrefix: path.join(SHOTS, 'page-fetch-spike-firefox'),
  });
  sec.downloadDir = ctx.downloadDir;

  // execute/sync: main world, без await — kick в window.__spikeMain + опрос.
  const { js, navigate, saveShot } = ctx;
  let kickSeq = 0;
  const kick = async (body, { timeoutMs = 60000 } = {}) => {
    kickSeq += 1;
    const id = `k${kickSeq}`;
    await js(ffMainKick(id, body));
    return pollUntil(timeoutMs, async () =>
      (await js(`return window.__spikeMain[${JSON.stringify(id)}] ?? null`)) || undefined,
    ) ?? null;
  };
  const waitActive = () => pollUntil(30000, async () =>
    (await js(`return document.documentElement.getAttribute('data-broloader')`)) === 'active' ? true : undefined,
  );

  try {
    sec.pageReady = await openWatchPage({ js, navigate, videoId: opts.video });
    if (!sec.pageReady) throw new Error('watch-страница не открылась');
    sec.userAgent = await js('return navigator.userAgent');

    const { openList } = makeListTools({ js });
    await openList('video');

    // ANDROID InnerTube из страницы — пока ещё на YouTube (нужен ytcfg).
    sec.innertubeAndroid = await kick(innertubeAndroidBody(opts.video), { timeoutMs: 45000 });
    sec.innertubeJaw = await kick(innertubeAndroidBody(JAW_VIDEO), { timeoutMs: 45000 });

    // Кэш player — со страницы расширения (storage.session).
    const popupHref = await addonPageUrl({ profileDir: ctx.profileDir, addonId: ctx.addonId, js, navigate });
    sec.popupHref = popupHref;
    const uuid = popupHref.replace(/^moz-extension:\/\//, '').split('/')[0];
    const offUrl = `moz-extension://${uuid}/offscreen.html`;
    sec.offUrl = offUrl;
    const session = await pollUntil(60000, async () => {
      const r = await kick(sessionProbe(opts.video), { timeoutMs: 10000 });
      return r?.found ? r : undefined;
    });
    if (!session) throw new Error('кэш player не появился в storage.session');
    const picked = pickFromPlayer(session.player);
    sec.cache = picked;
    const battery = batterySetFromCache(picked, sec.innertubeAndroid, sec.innertubeJaw);

    // Extension-вкладка offscreen.html: её же квота, пробы и часть батареи.
    // В Firefox фон — страница, и fetch с неё — продакшн-путь: если что-то
    // ломается «в фоне», это видно здесь.
    await navigate(offUrl, 20000);
    await pollUntil(15000, async () =>
      String((await js('return location.href')) ?? '').includes('offscreen.html') ? true : undefined,
    );
    sec.offContext = { href: offUrl };
    sec.quota = { ext: await kick(quotaBody, { timeoutMs: 15000 }) };
    sec.offBattery = [];
    for (const item of battery) {
      const result = await kick(
        probeBody({ url: item.url, range: item.range ?? null, abortAfter: item.abortAfter ?? 0 }),
        { timeoutMs: 70000 },
      ).catch((error) => ({ error: String(error && error.message ? error.message : error) }));
      sec.offBattery.push({ name: item.name, context: 'off', url: hostPath(item.url), ...(result ?? {}) });
    }

    // Возврат на YouTube: main/content-пробы.
    await navigate(ytUrl, 90000);
    await waitActive();

    sec.battery = [];
    let probeSeq = 0;
    const kickMain = async (item) => {
      probeSeq += 1;
      const result = await kick(
        probeBody({ url: item.url, range: item.range ?? null, abortAfter: item.abortAfter ?? 0 }),
        { timeoutMs: 70000 },
      );
      sec.battery.push({ name: item.name, context: 'main', url: hostPath(item.url), ...(result ?? {}) });
    };
    const kickContent = async (item) => {
      probeSeq += 1;
      const id = `c${probeSeq}`;
      await js(ffContentKick(id, { url: item.url, range: item.range ?? null, abortAfter: item.abortAfter ?? 0 }));
      const result = await pollUntil(70000, async () =>
        (await js(`return window.__spikeResults[${JSON.stringify(id)}] ?? null`)) || undefined,
      ) ?? null;
      sec.battery.push({ name: item.name, context: 'content', url: hostPath(item.url), ...(result ?? {}) });
    };
    for (const item of battery) {
      await kickMain(item);
      await kickContent(item);
    }

    // Content world: blob-URL (создание + доступность API).
    probeSeq += 1;
    const blobId = `b${probeSeq}`;
    await js(ffContentBlobKick(blobId, 16 * MIB));
    sec.contentBlob = await pollUntil(30000, async () =>
      (await js(`return window.__spikeResults[${JSON.stringify(blobId)}] ?? null`)) || undefined,
    ) ?? null;

    // Пять последовательных чанков (content) + большой поток (main) + квота страницы.
    sec.consecutive = [];
    if (picked.videoUrl) {
      for (let i = 0; i < 5; i += 1) {
        const start = i * MIB;
        probeSeq += 1;
        const id = `q${probeSeq}`;
        await js(ffContentKick(id, { url: picked.videoUrl, range: `bytes=${start}-${start + MIB - 1}` }));
        const result = await pollUntil(45000, async () =>
          (await js(`return window.__spikeResults[${JSON.stringify(id)}] ?? null`)) || undefined,
        ) ?? null;
        sec.consecutive.push(result ?? {});
      }
      const end = Math.min(BIG, (picked.video?.contentLength ?? BIG) - 1);
      sec.bigReads = [];
      for (const [label, run] of [
        ['main', () => kick(probeBody({ url: picked.videoUrl, range: `bytes=0-${Math.max(end, 0)}` }), { timeoutMs: 100000 })],
      ]) {
        const result = await run().catch((error) => ({ error: String(error && error.message ? error.message : error) }));
        sec.bigReads.push({ context: label, ...(result ?? {}) });
      }
    }
    sec.quota.page = await kick(quotaBody, { timeoutMs: 15000 });

    // Продакшн-задача: клик по пункту (по умолчанию первый; для длинных
    // видео первый пункт может быть сверх лимита — задаём --click).
    await openList('video');
    const beforeJob = await dirNames(ctx.downloadDir);
    let clicked = await js(clickFirstItem(opts.click));
    if (!clicked) {
      await openList('video');
      clicked = await js(clickFirstItem(opts.click));
    }
    sec.job = { clicked, series: [], terminal: null, file: null, probe: null };
    const stateOf = makeStateOf(js);
    sec.job.series = await jobSeries(stateOf, 90000);
    sec.job.terminal = sec.job.series.at(-1) ?? null;
    if (sec.job.terminal?.state?.state === 'done') {
      sec.job.file = await pollUntil(20000, async () => {
        const best = await newestFile(ctx.downloadDir);
        return best && !beforeJob.has(best.name) ? best : undefined;
      }) ?? null;
      if (sec.job.file) sec.job.probe = await ffprobeInfo(sec.job.file.full).catch(() => null);
    }

    sec.bridges = {};

    // Extension-вкладка: мосты 1 и 2, отмена, кольца.
    await navigate(offUrl, 20000);
    await pollUntil(15000, async () =>
      String((await js('return location.href')) ?? '').includes('offscreen.html') ? true : undefined,
    );

    // Мост 1: blob, созданный на странице (content world) → downloads.download.
    const blob1 = sec.contentBlob?.blobUrl ?? null;
    sec.bridges.blob = { created: sec.contentBlob };
    if (blob1) {
      const before = await dirNames(ctx.downloadDir);
      const dl1 = await kick(dlDownloadBody(blob1, 'spike-bridge1.bin'), { timeoutMs: 20000 });
      sec.bridges.blob.downloadId = dl1;
      sec.bridges.blob.search = await pollUntil(60000, async () => {
        const r = await kick(dlSearchBody(dl1), { timeoutMs: 15000 });
        return r && ['complete', 'interrupted'].includes(r.state) ? r : undefined;
      }) ?? null;
      sec.bridges.blob.disk = await waitNewFile(ctx.downloadDir, before, 30000) ?? null;
      // Отмена: второй blob из content world.
      await navigate(ytUrl, 90000);
      await waitActive();
      probeSeq += 1;
      const blobId2 = `b${probeSeq}`;
      const before2 = await dirNames(ctx.downloadDir);
      await js(ffContentBlobKick(blobId2, 4 * MIB));
      const blob2 = await pollUntil(30000, async () =>
        (await js(`return window.__spikeResults[${JSON.stringify(blobId2)}] ?? null`)) || undefined,
      ) ?? null;
      await navigate(offUrl, 20000);
      await pollUntil(15000, async () =>
        String((await js('return location.href')) ?? '').includes('offscreen.html') ? true : undefined,
      );
      if (blob2?.blobUrl) {
        const dl2 = await kick(dlDownloadBody(blob2.blobUrl, 'spike-bridge1-cancel.bin'), { timeoutMs: 20000 });
        sec.bridges.blob.cancel = { id: dl2 };
        await kick(dlCancelBody(dl2), { timeoutMs: 15000 }).catch(() => {});
        sec.bridges.blob.cancel.search = await pollUntil(20000, async () => {
          const r = await kick(dlSearchBody(dl2), { timeoutMs: 15000 });
          return r && ['complete', 'interrupted'].includes(r.state) ? r : undefined;
        }) ?? null;
        await sleep(1000);
        sec.bridges.blob.cancel.residue = (await readdir(ctx.downloadDir)).filter(
          (name) => !before2.has(name) && !beforeJob.has(name),
        );
      }
      await kick(dlEraseBody(sec.bridges.blob.downloadId ?? 0), { timeoutMs: 15000 }).catch(() => {});
      if (sec.bridges.blob.cancel?.id !== undefined) {
        await kick(dlEraseBody(sec.bridges.blob.cancel.id), { timeoutMs: 15000 }).catch(() => {});
      }
      // Выживает ли blob после навигации страницы-создателя.
      await navigate(ytUrl, 90000);
      await waitActive();
      sec.bridges.blob.survival = await kick(blobAliveBody(blob1), { timeoutMs: 20000 });
    }

    // Мост 2: OPFS в контексте расширения → downloads.download.
    await navigate(offUrl, 20000);
    const before3 = await dirNames(ctx.downloadDir);
    const scale = await kick(opfsScaleBody(), { timeoutMs: 200000 });
    sec.bridges.opfs = { scale };
    if (scale?.blobUrl) {
      const dl3 = await kick(dlDownloadBody(scale.blobUrl, 'spike-bridge2.bin'), { timeoutMs: 20000 });
      sec.bridges.opfs.downloadId = dl3;
      sec.bridges.opfs.search = await pollUntil(150000, async () => {
        const r = await kick(dlSearchBody(dl3), { timeoutMs: 15000 });
        return r && ['complete', 'interrupted'].includes(r.state) ? r : undefined;
      }) ?? null;
      sec.bridges.opfs.disk = await waitNewFile(ctx.downloadDir, before3, 120000) ?? null;
      await kick(opfsCleanupBody(scale.blobUrl), { timeoutMs: 20000 }).catch(() => {});
      await kick(dlEraseBody(dl3), { timeoutMs: 15000 }).catch(() => {});
    }

    // Мост 3: <a download> на странице (blob + cross-origin).
    await navigate(ytUrl, 90000);
    await waitActive();
    probeSeq += 1;
    const blobId3 = `b${probeSeq}`;
    await js(ffContentBlobKick(blobId3, 16 * MIB));
    const blob3 = await pollUntil(30000, async () =>
      (await js(`return window.__spikeResults[${JSON.stringify(blobId3)}] ?? null`)) || undefined,
    ) ?? null;
    sec.bridges.anchor = { blob: { created: blob3 } };
    if (blob3?.blobUrl) {
      const before4 = await dirNames(ctx.downloadDir);
      await js(anchorClickBody(blob3.blobUrl, 'spike-bridge3.bin'));
      sec.bridges.anchor.blob.disk = await waitNewFile(ctx.downloadDir, before4, 30000) ?? null;
    }
    if (picked.audioUrl) {
      const hrefBefore = await js('return location.href');
      const before5 = await dirNames(ctx.downloadDir);
      await js(anchorClickBody(picked.audioUrl, 'spike-bridge3-cross.bin'));
      sec.bridges.anchor.cross = { disk: await waitNewFile(ctx.downloadDir, before5, 25000) ?? null };
      await sleep(2000);
      const hrefAfter = await js('return location.href').catch(() => hrefBefore);
      sec.bridges.anchor.cross.navigated = hrefAfter !== hrefBefore;
      if (hrefAfter !== hrefBefore) {
        await navigate(ytUrl, 60000);
        await waitActive();
      }
    }

    // Кольцевой журнал (после задачи) + скриншот с оверлеем.
    await navigate(offUrl, 20000);
    const ring = await readLogReport({ js }).catch((error) => ({ error: String(error && error.message ? error.message : error) }));
    sec.ring = ring?.error ? { error: ring.error } : ringEntries(ring);

    await navigate(ytUrl, 90000);
    await waitActive();
    await js(overlayBody(overlayLines('firefox', sec).join('\n')));
    sec.screenshot = await saveShot('overlay');

    sec.downloadsDir = (await readdir(ctx.downloadDir)).sort();
  } finally {
    await ctx.close({ keepProfile: opts.keepProfiles }).catch(() => {});
    await rm(extDir, { recursive: true, force: true }).catch(() => {});
  }
  sec.finishedAt = new Date().toISOString();
  return sec;
}

// --- Запуск ---------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  await mkdir(TMP, { recursive: true });
  await mkdir(SHOTS, { recursive: true });

  const report = { startedAt: new Date().toISOString(), videoId: opts.video, browsers: {} };
  const runners = [];
  if (opts.only !== 'firefox') runners.push(['brave', runBrave]);
  if (opts.only !== 'brave') runners.push(['firefox', runFirefox]);

  for (const [name, runner] of runners) {
    console.log(`\n--- ${name}: запуск ---`);
    try {
      report.browsers[name] = await runner(opts);
    } catch (error) {
      report.browsers[name] = { error: String(error && error.stack ? error.stack : error) };
    }
  }

  report.finishedAt = new Date().toISOString();
  await mkdir(path.dirname(opts.report), { recursive: true });
  await writeFile(opts.report, `${JSON.stringify(report, null, 2)}\n`);
  printSummary(report);
  console.log(`\nreport: ${opts.report}`);
  const failed = Object.values(report.browsers).some((sec) => sec.error);
  process.exitCode = failed ? 1 : 0;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});