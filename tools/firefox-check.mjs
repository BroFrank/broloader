#!/usr/bin/env node
// Проверка расширения в Firefox (стабильный или ESR) через geckodriver.
//
// Запускает браузер с одноразовым профилем, ставит dist/firefox временным
// аддоном тем же механизмом, что и web-ext run (RDP: getRoot →
// installTemporaryAddon), открывает видео и собирает состояние: маркер
// контент-скрипта, блок контролов, режим, пункты списков (цифры приходят
// из фона, поэтому проверка закрывает и цепочку controls → фон → InnerTube)
// и скриншоты. Фаза 8, CP8.
//
// Запуск:
//   node tools/firefox-check.mjs --binary /usr/bin/firefox --label stable
//   node tools/firefox-check.mjs --binary firefox-esr --label esr
//   node tools/firefox-check.mjs --binary firefox-esr --label esr --job audio
//
// Опции: --video <id>, --width, --height, --headed, --keep-profile,
//        --job <audio|video>, --shot-prefix <путь до docs/screenshots/имя-без-расширения>.
// --job запускает задачу до конца (audio — MP3 192, video — первый пункт списка):
// файл ищется в каталоге загрузок профиля и проверяется ffprobe, размер сверяется
// с подписью пункта; затем журнал читается с страницы расширения (bg.boot — число
// загрузок фона, bg.suspend, bg.keepalive). URL страницы расширения — случайный
// UUID временного аддона из имени каталога storage/default профиля, не addon.id.
// Таймаут простоя event page в профиле ставится 20 с вместо дефолтных 30:
// будильник keep-alive (период 15 с) обязан пережить его на всём протяжении задачи.
// Выход: 0 — проверки пройдены, 1 — провал.

import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { promisify as promisifyNode } from 'node:util';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_DIR = path.join(ROOT, 'dist', 'firefox');
const TMP = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
  const opts = {
    binary: 'firefox',
    label: null,
    video: 'dcKxYScvUsU',
    width: 1440,
    height: 900,
    headed: false,
    keepProfile: false,
    shotPrefix: null,
    job: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const next = () => argv[++i];
    switch (argv[i]) {
      case '--binary': opts.binary = next(); break;
      case '--label': opts.label = next(); break;
      case '--video': opts.video = next(); break;
      case '--width': opts.width = Number(next()); break;
      case '--height': opts.height = Number(next()); break;
      case '--headed': opts.headed = true; break;
      case '--keep-profile': opts.keepProfile = true; break;
      case '--shot-prefix': opts.shotPrefix = next(); break;
      case '--job': opts.job = next(); break;
      default: throw new Error(`неизвестный аргумент: ${argv[i]}`);
    }
  }
  if (opts.job && opts.job !== 'audio' && opts.job !== 'video') {
    throw new Error(`--job: нужно audio или video, получено «${opts.job}»`);
  }
  if (!opts.label) {
    opts.label = path.basename(opts.binary).replace(/[^a-z0-9-]+/gi, '-').toLowerCase();
  }
  if (!opts.shotPrefix) {
    opts.shotPrefix = path.join(ROOT, 'docs', 'screenshots', `phase8-firefox-${opts.label}-${opts.width}`);
  }
  return opts;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// Опрос с интервалом: fn возвращает значение, когда условие выполнено,
// иначе undefined. Ошибки fn гасятся (браузер может быть занят — один
// зависший execute/sync не должен ронять весь прогон). По истечении
// времени отдаёт undefined.
async function pollUntil(timeoutMs, fn, { interval = 500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let value;
    try {
      value = await fn();
    } catch {
      value = undefined;
    }
    if (value) return value;
    await sleep(interval);
  }
  return undefined;
}

// Минимальный клиент RDP (Remote Debugging Protocol): кадры «<длина байт>:<json>»,
// ответ сопоставляется по from == to запроса. Тот же протокол, через который
// web-ext run ставит временный аддон — скопирован сжатый вариант его rdp-client.
class RdpClient {
  #socket;
  #buffer = Buffer.alloc(0);
  #pending = new Map();

  static async connect(port, { retries = 200, interval = 150 } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await new Promise((resolve, reject) => {
          const socket = createConnection({ host: '127.0.0.1', port });
          const fail = (error) => { socket.destroy(); reject(error); };
          socket.once('error', fail);
          socket.once('connect', () => { socket.off('error', fail); resolve(new RdpClient(socket)); });
        });
      } catch (error) {
        lastError = error;
        await sleep(interval);
      }
    }
    throw lastError;
  }

  constructor(socket) {
    this.#socket = socket;
    socket.on('data', (chunk) => this.#feed(chunk));
  }

  request(request) {
    return new Promise((resolve, reject) => {
      this.#pending.set(request.to, { resolve, reject });
      const str = JSON.stringify(request);
      this.#socket.write(`${Buffer.byteLength(str, 'utf8')}:${str}`);
    });
  }

  #feed(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    for (;;) {
      const head = this.#buffer.toString('utf8', 0, Math.min(this.#buffer.length, 64));
      const sep = head.indexOf(':');
      if (sep < 1) return;
      const len = Number(head.slice(0, sep));
      if (!Number.isFinite(len) || this.#buffer.length < sep + 1 + len) return;
      const raw = this.#buffer.subarray(sep + 1, sep + 1 + len).toString('utf8');
      this.#buffer = this.#buffer.subarray(sep + 1 + len);
      let message;
      try {
        message = JSON.parse(raw);
      } catch {
        continue;
      }
      const deferred = this.#pending.get(message.from);
      if (!deferred) continue; // несогласованное событие (tabListChanged и прочее)
      this.#pending.delete(message.from);
      if (message.error) deferred.reject(new Error(`${message.error}: ${message.message ?? ''}`));
      else deferred.resolve(message);
    }
  }

  close() {
    this.#socket.end();
  }
}

// Обёртка над REST geckodriver: возвращает поле value, ошибки превращает в строку.
async function wd(port, method, endpoint, body, timeoutMs = 60000) {
  const response = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = json?.value?.message ?? json?.message ?? JSON.stringify(json);
    throw new Error(`geckodriver ${method} ${endpoint} → ${response.status}: ${detail}`);
  }
  return json?.value;
}

const execFileAsync = promisifyNode(execFile);

// ffprobe скачанного файла: кодек и длительность (AGENTS.md §11.4 —
// «загрузки: вывод ffprobe», без артефактов не принимается).
async function ffprobeInfo(file) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file,
  ]);
  const info = JSON.parse(stdout);
  return {
    format: info.format?.format_name ?? null,
    durationSec: Number(info.format?.duration ?? 0) || null,
    streams: (info.streams ?? []).map((s) => ({ type: s.codec_type ?? null, codec: s.codec_name ?? null })),
  };
}

// Свежайший файл каталога загрузок (downloads API пишет под конечным именем).
async function newestFile(dir) {
  let best = null;
  for (const name of await readdir(dir)) {
    try {
      const full = path.join(dir, name);
      const st = await stat(full);
      if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) {
        best = { name, full, size: st.size, mtimeMs: st.mtimeMs };
      }
    } catch {
      // Файл исчез между readdir и stat (промежуточный .part и прочее).
    }
  }
  return best;
}

// Размер из подписи пункта списка («MP3 192 · 5,4 МБ») → байты.
// База 1024, как в shared/bytes.js; допускаются МБ и ГБ.
function parseLabelSize(text) {
  const match = /·\s*([\d\s.,]+)\s*(МБ|ГБ)/i.exec(text ?? '');
  if (!match) return null;
  const value = Number(match[1].replace(/\s/g, '').replace(',', '.'));
  if (!Number.isFinite(value)) return null;
  return Math.round(value * (match[2].toUpperCase() === 'ГБ' ? 1024 ** 3 : 1024 ** 2));
}

// Сценарий --job: запуск задачи кликом по пункту и проверка до конца.
// доказательство «фон не засыпает»: в окне задачи (клик → терминальное
// состояние) в кольцевом журнале не должно быть ни bg.suspend, ни повторного
// bg.boot — заснула-проснулась страница всегда оставляет след bg.boot.
// Журнал читается со страницы расширения (moz-extension://<id>/popup.html):
// execute/sync geckodriver исполняется в main world, а `browser` есть только
// на страницах расширения — на вкладке YouTube его нет.
async function runJobScenario({ kind, js, stateOf, navigate, addonId, profileDir, downloadDir }) {
  const section = { kind, states: [], file: null, probe: null, sizeDelta: null, ring: null, ok: false };

  // Портал: клик по триггеру, дождаться пунктов, кликнуть целевой.
  // Audio — MP3 192 (эталон PLAN.md), video — первый пункт (максимальная высота).
  await js(`document.querySelector('[data-broloader="${kind}"] .broloader-trigger').click(); return true;`);
  const items = await pollUntil(20000, async () => {
    const list = await js(`
      const portal = document.getElementById('broloader-portal');
      if (!portal) return null;
      return [...portal.querySelectorAll('[role="option"]')].map((el) =>
        (el.querySelector('.broloader-item-label')?.textContent ?? el.textContent).trim());
    `);
    return list?.length ? list : undefined;
  });
  if (!items) {
    section.error = 'портал не открылся';
    return section;
  }
  section.items = items;
  const label = (kind === 'audio' ? items.find((text) => /192/.test(text)) : items[0]) ?? items[0];
  section.label = label;
  const expectedBytes = parseLabelSize(label);
  const clicked = await js(`
    const portal = document.getElementById('broloader-portal');
    const el = [...(portal?.querySelectorAll('[role="option"]') ?? [])].find((item) => {
      // Подпись — из .broloader-item-label: в textContent пункта входит
      // и галочка активного пункта («✓»).
      const text = (item.querySelector('.broloader-item-label')?.textContent ?? item.textContent).trim();
      return text === ${JSON.stringify(label)};
    });
    el?.click();
    return Boolean(el);
  `);
  if (!clicked) {
    section.error = `пункт «${label}» не найден в портале`;
    return section;
  }

  // Состояние до терминального. Video (склейка 1080p) идёт медленнее audio.
  const t0 = Date.now();
  const timeoutMs = kind === 'audio' ? 240000 : 900000;
  const terminal = await pollUntil(timeoutMs, async () => {
    const value = await stateOf(kind);
    if (!value) return undefined;
    if (value.state !== section.states.at(-1)) section.states.push(value.state);
    return value.state === 'done' || value.state === 'error' ? value : undefined;
  }, { interval: 2000 });
  section.elapsedMs = Date.now() - t0;
  if (!terminal || terminal.state !== 'done') {
    section.error = section.error ?? `состояние не «done»: ${terminal?.state ?? 'нет ответа'}`;
    section.title = terminal?.title ?? '';
    return section;
  }

  // Файл: появился в каталоге загрузок, непустой, проходит ffprobe;
  // размер сверяется с подписью пункта (оценка в списке ± 3 %).
  const file = await pollUntil(15000, async () => {
    const newest = await newestFile(downloadDir);
    return newest && newest.size > 0 ? newest : undefined;
  });
  if (!file) {
    section.error = 'файл не появился в каталоге загрузок';
    return section;
  }
  section.file = { name: file.name, bytes: file.size };
  const probe = await ffprobeInfo(file.full);
  section.probe = probe;
  const codecs = probe.streams.map((s) => s.codec).join('+');
  section.codecOk = kind === 'audio' ? codecs === 'mp3' : /h264/.test(codecs) && /aac/.test(codecs);
  section.durationOk = (probe.durationSec ?? 0) > 30;
  if (expectedBytes) {
    section.sizeDelta = Math.abs(file.size - expectedBytes) / expectedBytes;
    section.sizeOk = section.sizeDelta <= 0.03;
  }

  // Журнал фона: окно задачи. Ожидаем arm будильника (bg.keepalive),
  // ноль bg.suspend и ноль повторных bg.boot — страница не засыпала
  // посреди задачи. Читается со страницы расширения: `browser` есть только
  // на её страницах (execute/sync geckodriver исполняется в main world
  // текущей вкладки), поэтому вкладка переводится на popup.html. Сбой
  // чтения не фатален — данные файла и ffprobe должны остаться в отчёте.
  // Пошагово: если какой-то шаг geckodriver подвиснет, в отчёте будет видно,
  // какой именно. Перед чтением ждём цепочку флаша: очередь log.js (500 мс)
  // → LOG_APPEND → дебаунс log-store (500 мс) → storage.local; flushLogs
  // внутри getLogReport дожимает только writeChain, очередь ещё в пути.
  await sleep(1500);
  const stages = [];
  let stage = 'uuid';
  const mark = () => stages.push([stage, Date.now() - t0]);
  try {
    // URL временного аддона — не addon.id (broloader@local), а случайный
    // UUID: moz-extension://<uuid>/popup.html. С чужим id навигация не
    // завершается — Marionette ждёт load-события до таймаута и забивает
    // очередь команд (проверено пробой). UUID лежит в имени каталога
    // storage/default профиля; он появляется после первой записи фона
    // в storage.local (bg.boot при старте страницы).
    stage = 'uuid';
    const uuid = await pollUntil(15000, async () => {
      const dirs = await readdir(path.join(profileDir, 'storage', 'default'));
      const match = dirs.find((dir) => dir.startsWith('moz-extension+++'));
      return match ? match.replace(/^moz-extension\+\+\+/, '').split('^')[0] : undefined;
    });
    mark();
    stage = 'navigate';
    await navigate(`moz-extension://${uuid ?? addonId}/popup.html`, 15000).catch(() => undefined);
    mark();
    stage = 'href';
    const href = await pollUntil(15000, async () => {
      const value = String((await js('return location.href')) ?? '');
      return value.startsWith('moz-extension://') ? value : undefined;
    });
    if (!href) {
      const current = await js('return location.href').catch(() => '?');
      throw new Error(`вкладка не ушла на popup.html, href: ${current}`);
    }
    mark();
    stage = 'send';
    await js(`
      window.__broReport = null;
      browser.runtime.sendMessage({ type: 'get_log_report', payload: {} })
        .then((r) => { window.__broReport = r ?? null; })
        .catch((e) => { window.__broReport = { error: String(e) }; });
      return true;
    `);
    mark();
    stage = 'report';
    const raw = await pollUntil(15000, async () => (await js('return window.__broReport ?? null')) || undefined);
    mark();
    const payload = raw?.data ?? raw;
    const entries = Array.isArray(payload?.entries) ? payload.entries : [];
    const inWindow = entries.filter((entry) => (entry.t ?? 0) >= t0 - 2000);
    const count = (scope, event) => inWindow.filter((entry) => entry.scope === scope && entry.event === event).length;
    // Первый bg.boot в окне — пробуждение от выгрузки по простою ДО задачи
    // (event page успела уснуть между установкой и кликом — это норма).
    // Boot'ы после него — выгрузка посреди задачи; bg.suspend (который при
    // выгрузке может потеряться) лишь подтверждает.
    const WAKE_TOLERANCE_MS = 3000;
    const bootsIn = inWindow.filter((entry) => entry.scope === 'bg' && entry.event === 'boot');
    const wakeIdx = bootsIn.findIndex((entry) => (entry.t ?? 0) <= t0 + WAKE_TOLERANCE_MS);
    const laterBoots = wakeIdx === -1 ? bootsIn.length : bootsIn.length - wakeIdx - 1;
    section.ring = {
      entries: entries.length,
      boots: count('bg', 'boot'),
      wakeBootMs: wakeIdx === -1 ? null : (bootsIn[wakeIdx].t ?? 0) - t0,
      laterBoots,
      keepalive: count('bg', 'keepalive'),
      suspends: inWindow
        .filter((entry) => entry.scope === 'bg' && entry.event === 'suspend')
        .map((entry) => entry.data?.jobs ?? null),
      stalls: count('job', 'stalled'),
      timeline: inWindow.map((entry) => `${entry.scope}.${entry.event}@${(entry.t ?? 0) - t0}`),
      stages,
    };
  } catch (error) {
    section.ring = { stage, stages, error: String(error?.message ?? error) };
  }
  const ring = section.ring ?? {};
  section.slept = (ring.laterBoots ?? 0) > 0 || (ring.suspends?.length ?? 0) > 0;
  section.ok = !section.error
    && section.codecOk === true
    && section.durationOk === true
    && section.sizeOk !== false
    && !section.slept
    && (ring.keepalive ?? 0) >= 1
    && !ring.error;
  return section;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const report = {
    binary: opts.binary,
    videoId: opts.video,
    viewport: { width: opts.width, height: opts.height },
    checks: {},
    errors: [],
  };

  const gdPort = await freePort();
  const rdpPort = await freePort();
  const profileDir = await mkdtemp(path.join(TMP, 'broloader-ff-'));
  // Для --job: тихий каталог загрузок (файл ищем по нему) и ужесточённый
  // таймаут простоя event page — 20 с вместо дефолтных 30, чтобы проверка
  // keep-alive была строже дефолта: будильник (период 15 с) обязан пережить
  // и его на всём протяжении задачи.
  const downloadDir = opts.job ? await mkdtemp(path.join(TMP, 'broloader-dl-')) : null;
  // RDP-сервер стартует только при обоих префах remote-enabled и
  // chrome.enabled (DevToolsStartup.sys.mjs::_isRemoteDebuggingEnabled),
  // иначе --start-debugger-server молча игнорируется.
  await writeFile(path.join(profileDir, 'user.js'), [
    'user_pref("devtools.debugger.remote-enabled", true);',
    'user_pref("devtools.chrome.enabled", true);',
    'user_pref("devtools.debugger.prompt-connection", false);',
    'user_pref("xpinstall.signatures.required", false);',
    ...(downloadDir ? [
      'user_pref("browser.download.folderList", 2);',
      `user_pref("browser.download.dir", ${JSON.stringify(downloadDir)});`,
      'user_pref("browser.download.useDownloadDir", true);',
      'user_pref("extensions.background.idle.timeout", 20000);',
    ] : []),
    '',
  ].join('\n'));

  // MOZ_REMOTE_ALLOW_SYSTEM_ACCESS разрешает Marionette навигацию в
  // «системные» URL (moz-extension://, about:): без него navigateTo на
  // страницу расширения падает с UnsupportedOperationError (см.
  // remote/shared/BrowsingContextUtils.sys.mjs — в safe-схемы входят лишь
  // blob/file/http/https). Переменная читается при старте браузера,
  // geckodriver наследует окружение.
  const gecko = spawn('geckodriver', ['--port', String(gdPort)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
  });
  const geckoLog = [];
  gecko.stderr.on('data', (chunk) => geckoLog.push(String(chunk)));

  let rdp = null;
  let sessionId = null;

  try {
    await pollUntil(15000, async () => {
      try { await wd(gdPort, 'GET', '/status'); return true; } catch { return undefined; }
    });

    const session = await wd(gdPort, 'POST', '/session', {
      capabilities: {
        alwaysMatch: {
          browserName: 'firefox',
          // Профиль передаётся аргументом --profile: capability «profile»
          // у geckodriver ждёт base64-zip, а не путь к каталогу.
          'moz:firefoxOptions': {
            binary: opts.binary,
            args: [
              '--profile', profileDir,
              '--start-debugger-server', String(rdpPort),
              '-width', String(opts.width), '-height', String(opts.height),
              ...(opts.headed ? [] : ['-headless']),
            ],
          },
        },
        firstMatch: [{}],
      },
    }, 120000);
    sessionId = session?.sessionId ?? session?.id;

    const js = (script, args = []) => wd(gdPort, 'POST', `/session/${sessionId}/execute/sync`, { script, args });
    const navigate = (url, timeoutMs = 60000) =>
      wd(gdPort, 'POST', `/session/${sessionId}/url`, { url }, timeoutMs);
    const saveShot = async (stage) => {
      const data = await wd(gdPort, 'GET', `/session/${sessionId}/screenshot`, undefined, 60000);
      const file = `${opts.shotPrefix}-${stage}.png`;
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, Buffer.from(data, 'base64'));
      return file;
    };

    // Аддон ставим через RDP — тем же способом, что web-ext run.
    rdp = await RdpClient.connect(rdpPort);
    const root = await rdp.request({ to: 'root', type: 'getRoot' });
    const addonsActor = root?.addonsActor ?? (await rdp.request({ to: 'root', type: 'listTabs' }))?.addonsActor;
    if (!addonsActor) throw new Error('Firefox не отдал addonsActor');
    const installed = await rdp.request({ to: addonsActor, type: 'installTemporaryAddon', addonPath: EXT_DIR });
    report.addon = { id: installed?.addon?.id ?? null };
    rdp.close();

    // Открываем видео.Fresh-профиль может увести на consent.youtube.com — жмём «Принять все».
    // Навигация может занять долго (цепочка редиректов consent), запас 120 с.
    await navigate(`https://www.youtube.com/watch?v=${opts.video}`, 120000);

    const content = await pollUntil(90000, async () => {
      const href = String(await js('return location.href') ?? '');
      if (/consent\.youtube\.com/.test(href)) {
        await js(`
          const button = [...document.querySelectorAll('button')]
            .find((el) => /принять все|accept all/i.test(el.textContent ?? ''));
          button?.click();
          return button?.textContent?.trim() ?? null;
        `).catch(() => null);
        return undefined;
      }
      const marker = await js(`return document.documentElement.getAttribute('data-broloader')`);
      const block = await js(`return Boolean(document.getElementById('broloader-actions'))`);
      return marker === 'active' && block === true ? { href, marker } : undefined;
    });
    report.checks.marker = content?.marker ?? null;
    report.checks.block = Boolean(content);

    // Состояния триггеров: idle с размером означает, что цепочка
    // controls → фон → InnerTube отработала; unavailable — причина в title.
    const stateOf = (kind) => js(`
      const trigger = document.querySelector('[data-broloader="${kind}"] .broloader-trigger');
      if (!trigger) return null;
      return {
        state: trigger.dataset.state,
        mode: trigger.dataset.mode,
        meta: trigger.querySelector('.broloader-meta')?.textContent ?? '',
        title: trigger.title ?? '',
        ariaLabel: trigger.getAttribute('aria-label') ?? '',
      };
    `);
    report.video = await pollUntil(90000, async () => {
      const value = await stateOf('video');
      return value && value.state !== 'loading' ? value : undefined;
    }) ?? await stateOf('video').catch(() => null);
    report.audio = await pollUntil(45000, async () => {
      const value = await stateOf('audio');
      return value && value.state !== 'loading' ? value : undefined;
    }) ?? await stateOf('audio').catch(() => null);

    // Контракт вёрстки (AGENTS.md §11.2) + геометрия блока.
    report.layout = await js(`
      const block = document.getElementById('broloader-actions');
      if (!block) return null;
      const container = block.parentElement;
      const topButtons = container.querySelector('#top-level-buttons-computed');
      const blockRect = block.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();
      const topRect = topButtons?.getBoundingClientRect();
      return {
        container: container.localName,
        controls: block.querySelectorAll('[data-broloader]').length,
        total: block.scrollWidth,
        free: topRect ? Math.round(topRect.left - containerRect.left) : null,
        slack: topRect ? Math.round(topRect.left - containerRect.left - block.scrollWidth) : null,
        wrapped: containerRect.height > 60,
        containerHeight: Math.round(containerRect.height),
        leftOfButtons: topRect ? blockRect.left < topRect.left : null,
      };
    `);

    report.shots = { closed: await saveShot('closed') };

    // Списки: портал в body, пункты с размерами, флип/клэмп по вьюпорту.
    const openList = async (kind) => {
      await js(`document.querySelector('[data-broloader="${kind}"] .broloader-trigger').click(); return true;`);
      return pollUntil(20000, async () => {
        const list = await js(`
          const portal = document.getElementById('broloader-portal');
          if (!portal) return null;
          const rect = portal.getBoundingClientRect();
          return {
            inBody: portal.parentElement === document.body,
            insideViewport: rect.left >= 0 && rect.top >= 0
              && rect.right <= innerWidth && rect.bottom <= innerHeight,
            rect: { x: Math.round(rect.left), y: Math.round(rect.top), w: Math.round(rect.width), h: Math.round(rect.height) },
            items: [...portal.querySelectorAll('[role="option"]')].map((el) => ({
              text: (el.querySelector('.broloader-item-label')?.textContent ?? el.textContent).trim(),
              selected: el.getAttribute('aria-selected') === 'true',
            })),
          };
        `);
        return list && list.items.length > 0 ? list : undefined;
      }) ?? null;
    };
    // Портал появляется с transition opacity .15s — без паузы скриншот
    // ловит прозрачное состояние.
    const openAndShoot = async (kind, stage) => {
      const list = await openList(kind);
      if (list) {
        await sleep(400);
        report.shots[stage] = await saveShot(stage);
      }
      return list;
    };
    // Закрытие — Escape на триггере: слушатель на window (capture) ищет
    // комбобокс по event.target, на document его нет. Портал при закрытии
    // не удаляется, а очищается и получает data-open="false" (portal.js),
    // поэтому ждём именно data-open, а не исчезновения элемента.
    const closeList = async (kind) => {
      await js(`
        const trigger = document.querySelector('[data-broloader="${kind}"] .broloader-trigger');
        trigger?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return true;
      `);
      await pollUntil(5000, async () => {
        const closed = await js(`
          const portal = document.getElementById('broloader-portal');
          return portal === null || portal.dataset.open !== 'true' ? true : undefined;
        `);
        return closed === true ? true : undefined;
      });
    };

    report.videoList = await openAndShoot('video', 'list');
    await closeList('video');
    report.audioList = await openAndShoot('audio', 'audio-list');
    await closeList('audio');

    report.title = await js('return document.title');
    report.userAgent = await js('return navigator.userAgent');

    // Задача до конца (--job): клик по пункту, состояние до терминального,
    // ffprobe файла, сверка размера с подписью и журнал фона (окно от клика
    // до терминального состояния: bg.boot/bg.suspend внутри окна = страница
    // засыпала посреди задачи).
    if (opts.job) {
      report.job = await runJobScenario({
        kind: opts.job,
        js,
        stateOf,
        navigate,
        addonId: report.addon?.id,
        profileDir,
        downloadDir,
      });
    }

    const ok = Boolean(content)
      && report.layout?.controls === 2
      && report.video?.state === 'idle'
      && report.audio?.state === 'idle'
      && (opts.job ? report.job?.ok === true : true);
    report.ok = ok;
  } catch (error) {
    report.errors.push(String(error?.stack ?? error));
    report.ok = false;
    if (geckoLog.length) report.errors.push('geckodriver stderr: ' + geckoLog.join('').slice(-2000));
  } finally {
    if (sessionId) await wd(gdPort, 'DELETE', `/session/${sessionId}`, undefined, 10000).catch(() => {});
    rdp?.close();
    gecko.kill('SIGTERM');
    if (!opts.keepProfile) {
      await rm(profileDir, { recursive: true, force: true }).catch(() => {});
      if (downloadDir) await rm(downloadDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.ok ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});