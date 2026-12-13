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
//
// Опции: --video <id>, --width, --height, --headed, --keep-profile,
//        --shot-prefix <путь до docs/screenshots/имя-без-расширения>.
// Выход: 0 — проверки пройдены, 1 — провал.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
      default: throw new Error(`неизвестный аргумент: ${argv[i]}`);
    }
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
  // RDP-сервер стартует только при обоих префах remote-enabled и
  // chrome.enabled (DevToolsStartup.sys.mjs::_isRemoteDebuggingEnabled),
  // иначе --start-debugger-server молча игнорируется.
  await writeFile(path.join(profileDir, 'user.js'), [
    'user_pref("devtools.debugger.remote-enabled", true);',
    'user_pref("devtools.chrome.enabled", true);',
    'user_pref("devtools.debugger.prompt-connection", false);',
    'user_pref("xpinstall.signatures.required", false);',
    '',
  ].join('\n'));

  const gecko = spawn('geckodriver', ['--port', String(gdPort)], { stdio: ['ignore', 'ignore', 'pipe'] });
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
    await wd(gdPort, 'POST', `/session/${sessionId}/url`, {
      url: `https://www.youtube.com/watch?v=${opts.video}`,
    });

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
    const closeList = async () => {
      await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true;`);
      await pollUntil(5000, async () => {
        const gone = await js(`return document.getElementById('broloader-portal') === null`);
        return gone === true ? true : undefined;
      });
    };

    report.videoList = await openAndShoot('video', 'list');
    await closeList();
    report.audioList = await openAndShoot('audio', 'audio-list');
    await closeList();

    report.title = await js('return document.title');
    report.userAgent = await js('return navigator.userAgent');

    const ok = Boolean(content)
      && report.layout?.controls === 2
      && report.video?.state === 'idle'
      && report.audio?.state === 'idle';
    report.ok = ok;
  } catch (error) {
    report.errors.push(String(error?.stack ?? error));
    report.ok = false;
    if (geckoLog.length) report.errors.push('geckodriver stderr: ' + geckoLog.join('').slice(-2000));
  } finally {
    if (sessionId) await wd(gdPort, 'DELETE', `/session/${sessionId}`, undefined, 10000).catch(() => {});
    rdp?.close();
    gecko.kill('SIGTERM');
    if (!opts.keepProfile) await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }

  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.ok ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});