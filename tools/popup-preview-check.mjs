#!/usr/bin/env node
// T3.6: DOM-проверка popup на превью-стенде (http://localhost:8923/popup).
// Стенд поднимает сам (или берёт уже запущенный `npm run preview`): заглушка
// chrome.* отдаёт watch-страницу и форматы, clipboard пишёт в __previewCopied.
// Покрывает ворота T3.6: fallback-скачивание, донат-экран (открыть/копировать/
// QR/назад/Esc), клавиатура, ширины 320/360/400, светлая/тёмная тема,
// отсутствие настроек в разметке. T11.3 добавляет сценарий очереди:
// «видео в слоте → аудио в очереди → отмена ожидающей → новая постановка в
// очередь → reload → восстановление GET_JOBS → queued → прогресс → done».
// Запуск:
//   node tools/popup-preview-check.mjs [--binary /usr/bin/chromium] [--port 9435]
//   [--report /tmp/opencode/popup-preview-check.json] [--keep-preview]
// Скриншоты — dist/screenshots/ (в git не попадают). Выход 0/1 по ok.
//
// Клавиатура: в headless Chromium активация кнопки по Enter идёт через
// последовательность keyDown → char → keyUp, и только когда таргет активен —
// отсюда Target.activateTarget + Page.bringToFront перед Input.dispatch*.

import { spawn, execSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WALLETS } from '../src/shared/wallets.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SHOTS = path.join(ROOT, 'dist', 'screenshots');
const STAND_PORT = 8923;
const STAND_URL = `http://localhost:${STAND_PORT}/popup`;
const EXPECTED = WALLETS.map((w) => w.address);

function parseArgs(argv) {
  const opts = {
    binary: '/usr/bin/chromium',
    port: 9435,
    report: null,
    keepPreview: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === '--binary') opts.binary = next();
    else if (arg === '--port') opts.port = Number(next());
    else if (arg === '--report') opts.report = next();
    else if (arg === '--keep-preview') opts.keepPreview = true;
    else {
      console.error(`Неизвестный аргумент: ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv);

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
      if (message.id !== undefined && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
  }
  close() {
    try { this.ws.close(); } catch { /* уже закрыт */ }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pollUntil(timeoutMs, fn, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== undefined && value !== null) return value;
    if (Date.now() >= deadline) return undefined;
    await sleep(intervalMs);
  }
}

async function httpJson(port, endpoint, timeoutMs = 3000) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, { signal: AbortSignal.timeout(timeoutMs) });
    return await res.json();
  } catch {
    return undefined;
  }
}

async function waitForBrowser(port, timeoutMs = 30000) {
  return pollUntil(timeoutMs, async () => {
    const info = await httpJson(port, '/json/version');
    return info?.webSocketDebuggerUrl ? info : undefined;
  }, 400);
}

const connectWs = (url) => new Promise((resolve, reject) => {
  const ws = new WebSocket(url);
  ws.addEventListener('open', () => resolve(new CDP(ws)), { once: true });
  ws.addEventListener('error', () => reject(new Error('websocket: ошибка соединения')), { once: true });
});

// Стенд: если /popup не отвечает — поднимаем `node tools/preview.js` сами
// (он же пересобирает dist), иначе берём чужой. Своего убиваем на выходе.
async function ensureStand() {
  const probe = await pollUntil(2000, async () => {
    try {
      const res = await fetch(STAND_URL, { signal: AbortSignal.timeout(1500) });
      return res.ok ? true : undefined;
    } catch { return undefined; }
  }, 400);
  if (probe === true) return { child: null };
  const child = spawn('node', ['tools/preview.js'], { cwd: ROOT, stdio: 'ignore' });
  const ready = await pollUntil(90000, async () => {
    try {
      const res = await fetch(STAND_URL, { signal: AbortSignal.timeout(1500) });
      return res.ok ? true : undefined;
    } catch { return undefined; }
  }, 700);
  if (ready !== true) {
    child.kill('SIGTERM');
    throw new Error('превью-стенд не поднялся (порт 8923) — проверьте npm run build');
  }
  return { child };
}

const profileDir = await mkdtemp(path.join(os.tmpdir(), 'popup-preview-'));
const report = { steps: {}, shots: [], ok: false };
let browserCdp = null;
let pageCdp = null;
let standChild = null;
let chromium = null;

try {
  // Перед прогоном — свежая сборка, чтобы стенд отдавал актуальный dist.
  execSync('node build.mjs', { cwd: ROOT, stdio: 'ignore' });
  ({ child: standChild } = await ensureStand());

  chromium = spawn(opts.binary, [
    '--headless=new',
    `--remote-debugging-port=${opts.port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--force-device-scale-factor=1',
    '--lang=ru-RU',
    'about:blank',
  ], { stdio: 'ignore' });

  const version = await waitForBrowser(opts.port);
  browserCdp = await connectWs(version.webSocketDebuggerUrl);
  const { targetId } = await browserCdp.send('Target.createTarget', { url: STAND_URL });
  const wsUrl = await pollUntil(10000, async () => {
    const list = await httpJson(opts.port, '/json/list');
    const target = Array.isArray(list) ? list.find((t) => t.id === targetId && t.webSocketDebuggerUrl) : undefined;
    return target ? target.webSocketDebuggerUrl : undefined;
  });
  pageCdp = await connectWs(wsUrl);
  await pageCdp.send('Runtime.enable');
  await pageCdp.send('Page.enable');

  const exceptions = [];
  pageCdp.ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') {
      exceptions.push(message.params?.exceptionDetails?.exception?.description
        ?? message.params?.exceptionDetails?.text ?? 'exception');
    }
  });

  const js = async (script) => {
    const res = await pageCdp.send('Runtime.evaluate', {
      expression: `(async () => {\n${script}\n})()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    }
    return res.result?.value ?? null;
  };
  const shot = async (name) => {
    const { data } = await pageCdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const file = path.join(SHOTS, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, Buffer.from(data, 'base64'));
    report.shots.push(path.relative(ROOT, file));
  };

  // Ждём живой popup.js: список сайтов отрендерен.
  report.steps.ready = await pollUntil(15000, async () => {
    const count = await js(`return document.querySelectorAll('#site-list .popup__site').length;`);
    return count > 0 ? count : undefined;
  });

  // --- Ворота: fallback-скачивание ---
  const downloads = await pollUntil(15000, async () => {
    const value = await js(`
      const section = document.getElementById('downloads');
      const video = document.getElementById('video-quality');
      const audio = document.getElementById('audio-quality');
      if (!section || section.hidden || !video || !audio) return undefined;
      return {
        video: [...video.options].filter((o) => o.value).map((o) => o.textContent),
        audio: [...audio.options].filter((o) => o.value).map((o) => o.textContent),
        disabled: [...video.options].filter((o) => o.disabled && o.value).length,
      };
    `);
    return value ?? undefined;
  });
  report.steps.downloads = downloads;

  // T15.2: сверхлимитный пункт подписан лимитом своего типа — у видео
  // (заглушка стенда) это «больше 2,5 ГБ»; у аудио лимит «больше 1,5 ГБ» и
  // сверхлимитных пунктов в заглушке нет вовсе.
  report.steps.limitNotes = {
    videoHasNote: Boolean(downloads?.video?.some((t) => /больше 2,5 ГБ/.test(t))),
    audioHasNote: Boolean(downloads?.audio?.some((t) => /больше 1,5 ГБ/.test(t))),
  };

  // --- Ворота T11.3: очередь в popup ---
  // Видео занимает единственный слот и стартует сразу; аудио, выбранное пока
  // видео качается, встаёт в очередь: статус «В очереди», оба селекта
  // заблокированы (заглушка стенда имитирует один слот и FIFO, как фон).
  const pickOption = (selectId, value) => js(`
    const select = document.getElementById('${selectId}');
    select.value = '${value}';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  `);

  await pickOption('video-quality', '720p');
  await pickOption('audio-quality', 'mp3_128');
  const queueState = await pollUntil(8000, async () => {
    const state = await js(`
      const status = document.getElementById('download-status')?.textContent?.trim() ?? '';
      const video = document.getElementById('video-quality');
      const audio = document.getElementById('audio-quality');
      return {
        status,
        videoDisabled: video.disabled, videoValue: video.value,
        audioDisabled: audio.disabled, audioValue: audio.value,
      };
    `);
    return state && /(В очереди|Queued)/.test(state.status)
      && state.audioDisabled && state.audioValue === 'mp3_128'
      && state.videoDisabled && state.videoValue === '720p'
      ? state
      : undefined;
  });
  report.steps.queued = queueState ?? null;
  await shot('t11.3-popup-queued.png');

  // Отмена ожидающей задачи (её отменяют с контролов страницы — popup лишь
  // отражает терминальный «cancelled»): статус «Отменена», селект разблокирован.
  // Статус читаем сразу в том же прогоне: следующий тик видео перепишет его.
  report.steps.queuedCancel = await js(`
    let audioJobId = null;
    for (const [jobId, meta] of globalThis.__previewJobs) {
      if (meta.kind === 'audio') audioJobId = jobId;
    }
    const audio = document.getElementById('audio-quality');
    const response = audioJobId
      ? await new Promise((resolve) => {
          globalThis.chrome.runtime.sendMessage(
            { type: 'cancel_job', payload: { jobId: audioJobId } },
            resolve,
          );
        })
      : null;
    return {
      jobId: audioJobId,
      cancelled: response?.data?.cancelled ?? null,
      status: document.getElementById('download-status')?.textContent?.trim() ?? '',
      audioDisabled: audio.disabled,
      audioValue: audio.value,
    };
  `);

  // Вторая постановка в очередь (уже после отмены) — для проверки восстановления.
  await pickOption('audio-quality', 'mp3_320');

  // Перезагрузка страницы: заглушка переживает её через sessionStorage, а
  // popup восстанавливает активную и ожидающую задачи из GET_JOBS.
  await pageCdp.send('Page.reload');
  report.steps.restoredReady = await pollUntil(15000, async () => {
    const count = await js(`return document.querySelectorAll('#site-list .popup__site').length;`);
    return count > 0 ? count : undefined;
  });
  const restored = await pollUntil(15000, async () => {
    const state = await js(`
      const status = document.getElementById('download-status')?.textContent?.trim() ?? '';
      const video = document.getElementById('video-quality');
      const audio = document.getElementById('audio-quality');
      return {
        status,
        videoDisabled: video.disabled, videoValue: video.value,
        audioDisabled: audio.disabled, audioValue: audio.value,
      };
    `);
    return state && /(В очереди|Queued)/.test(state.status)
      && state.videoDisabled && state.videoValue === '720p'
      && state.audioDisabled && state.audioValue === 'mp3_320'
      ? state
      : undefined;
  });
  report.steps.restored = restored ?? null;
  await shot('t11.3-popup-restored.png');

  // Переход queued → прогресс: терминал видео освобождает слот, ожидающая
  // аудио-задача стартует (её первый прогресс переписывает статус).
  const audioStarted = await pollUntil(40000, async () => {
    const state = await js(`
      const status = document.getElementById('download-status')?.textContent?.trim() ?? '';
      const video = document.getElementById('video-quality');
      const audio = document.getElementById('audio-quality');
      return {
        status,
        videoDisabled: video.disabled,
        audioDisabled: audio.disabled,
      };
    `);
    return state && !state.videoDisabled && /(Загрузка|Downloading)/.test(state.status)
      ? state
      : undefined;
  });
  report.steps.audioStarted = audioStarted ?? null;

  // Финал: обе задачи терминальны, статусы «Готово», селекты разблокированы.
  const downloadDone = await pollUntil(40000, async () => {
    const state = await js(`
      const status = document.getElementById('download-status')?.textContent?.trim() ?? '';
      const video = document.getElementById('video-quality');
      const audio = document.getElementById('audio-quality');
      return {
        status,
        videoDisabled: video.disabled, videoValue: video.value,
        audioDisabled: audio.disabled, audioValue: audio.value,
      };
    `);
    return state && /(Готово|Done)/.test(state.status)
      && !state.videoDisabled && !state.audioDisabled
      && state.videoValue === '' && state.audioValue === ''
      ? state
      : undefined;
  });
  report.steps.downloadDone = downloadDone ?? null;
  await shot('t3.6-popup-main.png');

  // --- Шины/тем: 320/360/400 × light/dark, без горизонтального переполнения ---
  for (const [width, theme] of [
    [320, 'light'], [360, 'light'], [400, 'light'],
    [320, 'dark'], [360, 'dark'], [400, 'dark'],
  ]) {
    await pageCdp.send('Emulation.setDeviceMetricsOverride', {
      width, height: 720, deviceScaleFactor: 1, mobile: false,
    });
    await pageCdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: theme }],
    });
    await sleep(300);
    report.steps[`w${width}${theme}`] = await js(`
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        background: getComputedStyle(document.body).backgroundColor,
        color: getComputedStyle(document.body).color,
      };
    `);
    await shot(`t3.6-popup-${width}-${theme}.png`);
  }

  // --- Ворота: донат-экран открывается/закрывается ---
  await pageCdp.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 720, deviceScaleFactor: 1, mobile: false });
  await pageCdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: 'dark' }],
  });
  // Клавиатура: фокус на кнопку доната + Enter (нативная активация button).
  await browserCdp.send('Target.activateTarget', { targetId }).catch(() => {});
  await pageCdp.send('Page.bringToFront').catch(() => {});
  await js(`document.getElementById('donate').focus(); return true;`);
  await pageCdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  });
  await pageCdp.send('Input.dispatchKeyEvent', {
    type: 'char', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r',
    windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  });
  await pageCdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  });
  await sleep(300);
  report.steps.donateOpen = await js(`
    const screen = document.getElementById('donate-screen');
    const rows = [...document.querySelectorAll('#wallet-list .popup__wallet')];
    return {
      screenVisible: screen ? !screen.hidden : false,
      mainHidden: document.getElementById('screen-main')?.hidden === true,
      focus: document.activeElement?.id ?? '',
      wallets: rows.length,
      titles: rows.map((r) => r.querySelector('.popup__wallet-address')?.title ?? ''),
      shorts: rows.map((r) => r.querySelector('.popup__wallet-address')?.textContent ?? ''),
      qrImgs: rows.map((r) => r.querySelector('.popup__wallet-qr img')?.getAttribute('src') ?? ''),
    };
  `);

  // Копирование Solana: заглушка стенда пишет в __previewCopied.
  await js(`
    document.querySelectorAll('.popup__wallet')[0]
      ?.querySelector('.popup__wallet-actions .popup__button')?.click();
    return true;
  `);
  const copyStatus = await pollUntil(5000, async () => {
    const text = await js(`return document.getElementById('donate-status')?.textContent?.trim() ?? '';`);
    return text ? text : undefined;
  });
  report.steps.copy = {
    status: copyStatus ?? null,
    values: await js(`return globalThis.__previewCopied ?? [];`),
  };

  // QR: первый открывается и грузится, открытие второго закрывает первый.
  const qrState = `
    const boxes = [...document.querySelectorAll('.popup__wallet .popup__wallet-qr')];
    return {
      open: boxes.map((b) => !b.hidden),
      loaded: boxes.map((b) => (b.querySelector('img')?.naturalWidth ?? 0) > 0),
    };
  `;
  const clickQr = (index) => js(`
    document.querySelectorAll('.popup__wallet')[${index}]
      ?.querySelectorAll('.popup__wallet-actions .popup__button')[1]?.click();
    return true;
  `);
  await clickQr(0);
  const qr1 = await pollUntil(5000, async () => {
    const state = await js(qrState);
    return state?.open?.[0] === true && state.loaded[0] ? state : undefined;
  });
  await clickQr(1);
  const qr2 = await pollUntil(5000, async () => {
    const state = await js(qrState);
    return state?.open?.[1] === true && state.loaded[1] && state.open[0] === false ? state : undefined;
  });
  report.steps.qr = { first: qr1 ?? null, second: qr2 ?? null };
  await shot('t3.6-popup-donate.png');

  // Esc: возврат на основной экран, фокус на кнопку доната.
  await pageCdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
  });
  await pageCdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
  });
  report.steps.esc = await js(`
    return {
      screenHidden: document.getElementById('donate-screen')?.hidden === true,
      mainVisible: document.getElementById('screen-main')?.hidden === false,
      focus: document.activeElement?.id ?? '',
    };
  `);

  // --- Ворота: release-вид без диагностики и настроек ---
  // Настроек в разметке нет вовсе; диагностика живёт только в #diagnostics-slot
  // (полное разделение entry — фаза 4, здесь проверяется текущий вид).
  const html = await readFile(path.join(ROOT, 'dist', 'chrome', 'popup.html'), 'utf8');
  report.steps.releaseView = {
    htmlNoSettings: !html.includes('popup__settings') && !html.includes('popupSettings'),
    htmlHasSlot: html.includes('diagnostics-slot'),
    htmlNoInnerHTML: !html.includes('innerHTML'),
    domNoSettings: await js(`return document.querySelector('.popup__settings') === null;`),
    domSlotExists: await js(`return !!document.getElementById('diagnostics-slot');`),
  };
  report.steps.exceptions = exceptions;

  const widthOk = [320, 360, 400].every((width) => ['light', 'dark'].every((theme) => {
    const measure = report.steps[`w${width}${theme}`];
    return measure && measure.scrollWidth <= measure.innerWidth;
  }));
  const open = report.steps.donateOpen;
  const queuedCancel = report.steps.queuedCancel;
  report.ok = Boolean(
    report.steps.ready > 0
    && downloads?.video?.length > 0 && downloads?.audio?.length > 0
    && report.steps.limitNotes.videoHasNote === true
    && report.steps.limitNotes.audioHasNote === false
    // T11.3: очередь в popup.
    && report.steps.queued?.audioValue === 'mp3_128'
    && report.steps.queued?.audioDisabled === true
    && queuedCancel?.cancelled === true
    && /(отменена|cancelled)/i.test(queuedCancel?.status ?? '')
    && queuedCancel?.audioDisabled === false
    && report.steps.restored?.audioValue === 'mp3_320'
    && report.steps.restored?.audioDisabled === true
    && report.steps.audioStarted && /(Загрузка|Downloading)/.test(report.steps.audioStarted.status)
    && downloadDone?.status
    && downloadDone?.videoValue === '' && downloadDone?.audioValue === ''
    && widthOk
    && open?.screenVisible === true && open.mainHidden === true && open.focus === 'donate-back'
    && open.wallets === WALLETS.length
    && open.titles.join('|') === EXPECTED.join('|')
    && open.shorts.every((s, i) => s.length > 0 && s.length < EXPECTED[i].length)
    && open.qrImgs.join('|') === WALLETS.map((w) => w.qr).join('|')
    && /^(Скопировано|Copied)/.test(report.steps.copy?.status ?? '')
    && report.steps.copy?.values?.[0] === EXPECTED[0]
    && qr1?.open?.[0] === true && qr1.loaded[0] === true
    && qr2?.open?.[1] === true && qr2.loaded[1] === true && qr2.open[0] === false
    && report.steps.esc?.screenHidden === true && report.steps.esc?.mainVisible === true
    && report.steps.esc?.focus === 'donate'
    && Object.values(report.steps.releaseView).every(Boolean)
    && exceptions.length === 0,
  );
} catch (error) {
  report.error = String(error?.stack ?? error);
} finally {
  browserCdp?.close();
  pageCdp?.close();
  chromium?.kill('SIGTERM');
  await sleep(500);
  if (chromium && chromium.exitCode === null) chromium.kill('SIGKILL');
  if (standChild && !opts.keepPreview) {
    standChild.kill('SIGTERM');
    await sleep(300);
    if (standChild.exitCode === null) standChild.kill('SIGKILL');
  }
  await rm(profileDir, { recursive: true, force: true }).catch(() => {});
}

const text = `${JSON.stringify(report, null, 2)}\n`;
process.stdout.write(text);
if (opts.report) await writeFile(opts.report, text);
process.exit(report.ok ? 0 : 1);