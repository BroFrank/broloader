#!/usr/bin/env node
// Тест-матрица §6 (кейсы перечислены в массиве CASES ниже) в Firefox через geckodriver + RDP.
//
// Тот же стек, что у tools/firefox-check.mjs — хелперы импортируются оттуда:
// одноразовый профиль, dist/firefox временным аддоном, каталог загрузок,
// кольцо журнала. 19 кейсов §6 идут последовательно в одной сессии браузера;
// каждый возвращает { id, title, ok, …детали }. Кейсы привязаны к странице:
// роутер держит текущий видео-id и при смене открывает watch заново, поэтому
// кейсы можно перегонять поштучно через --only.
//
// Два кейса проверяются на превью-стенде (живых примеров в прогоне нет):
// «видео без звука» и «отказ в host-permission» — в отчёте помечены как
// отклонения (доказательства — сценарии стенда и юнит-тесты).
//
// Клавиатура — синтетическая: W3C actions geckodriver отбивает KeyActionItem
// (проверено пробой), поэтому KeyboardEvent рассылается на триггер — слушатель
// на window (capture) ищет комбобокс по event.target, тот же путь, что у Esc.
//
// Длинное видео — op5iFWp0H1k (4 ч 15 мин, 15269 с): 1080p сверхлимит видео
// (tooBig, лимит 2,5 ГиБ), MP3 сверхлимит длительности (tooLong, лимит 2 ч),
// самый мелкий свободный пункт гоняется задачей — «прогресс, память, без таймаута».
//
// Запуск:
//   node tools/firefox-matrix.mjs [--binary /usr/bin/firefox]
//                                 [--only cold_load,widths] [--keep-profile]
//                                 [--shot-prefix путь] [--report путь]
//
// Отчёт: JSON на stdout и в файл (по умолчанию /tmp/opencode/
// phase8-matrix-report.json), скриншоты в dist/screenshots/phase8-matrix-*.
// Выход: 0 — все кейсы ok и кольцо журнала читаемо, 1 — иначе.

import { existsSync } from 'node:fs';
import { open, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  addonPageUrl,
  ffprobeInfo,
  launchFirefox,
  makeListTools,
  makeStateOf,
  measureLayout,
  openWatchPage,
  parseLabelSize,
  pollUntil,
  readLogReport,
  sleep,
} from './firefox-check.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir();

const VIDEO = 'dcKxYScvUsU';   // тестовое видео (эталонные размеры docs/sites/youtube.md)
const LONG = 'op5iFWp0H1k';    // длинное видео > 2 ч: tooBig + tooLong + задача
const LIVE = 'rFZHOHl-L8A';    // прайм-эфир
const AGE = 'EX_8ZjT2sO4';     // возрастное ограничение → LOGIN_REQUIRED

const WIDTHS = [896, 1024, 1280, 1440, 1920, 2560];

// Вертикальный контракт §11.2: верх, низ и центр пилюли совпадают с кнопкой
// действий (±1 px). Для скрытого блока дельт нет — проверку не навязываем.
function alignedWithin1(layout) {
  if (!layout || layout.topDelta === null || layout.topDelta === undefined) return true;
  return Math.abs(layout.topDelta) <= 1
    && Math.abs(layout.bottomDelta) <= 1
    && Math.abs(layout.centerDelta) <= 1;
}

function parseArgs(argv) {
  const opts = {
    binary: '/usr/bin/firefox',
    only: null,
    keepProfile: false,
    shotPrefix: path.join(ROOT, 'dist', 'screenshots', 'phase8-matrix'),
    report: path.join(TMP, 'phase8-matrix-report.json'),
  };
  for (let i = 0; i < argv.length; i++) {
    const next = () => argv[++i];
    switch (argv[i]) {
      case '--binary': opts.binary = next(); break;
      case '--only': opts.only = next().split(',').map((s) => s.trim()).filter(Boolean); break;
      case '--keep-profile': opts.keepProfile = true; break;
      case '--shot-prefix': opts.shotPrefix = next(); break;
      case '--report': opts.report = next(); break;
      default: throw new Error(`неизвестный аргумент: ${argv[i]}`);
    }
  }
  return opts;
}

// --- Хелперы страницы -------------------------------------------------

// Портал: данные пунктов (подпись, примечание, blocked, selected) и геометрия.
const readPortal = (js) => js(`
  const portal = document.getElementById('broloader-portal');
  if (!portal || portal.dataset.open !== 'true') return null;
  const rect = portal.getBoundingClientRect();
  return {
    inBody: portal.parentElement === document.body,
    insideViewport: rect.left >= 0 && rect.top >= 0
      && rect.right <= innerWidth && rect.bottom <= innerHeight,
    rect: { x: Math.round(rect.left), y: Math.round(rect.top), w: Math.round(rect.width), h: Math.round(rect.height) },
    items: [...portal.querySelectorAll('[role="option"]')].map((el) => ({
      text: (el.querySelector('.broloader-item-label')?.textContent ?? '').trim(),
      note: el.querySelector('.broloader-item-note')?.textContent ?? '',
      blocked: el.classList.contains('broloader-item-blocked'),
      selected: el.getAttribute('aria-selected') === 'true',
    })),
  };
`);

// Открывает портал (не трогает уже открытый) и возвращает его данные.
async function ensurePortal(js, kind) {
  const open = await js(`
    const p = document.getElementById('broloader-portal');
    return Boolean(p && p.dataset.open === 'true');
  `);
  if (!open) {
    await js(`document.querySelector('[data-broloader="${kind}"] .broloader-trigger').click(); return true;`);
  }
  return pollUntil(20000, () => readPortal(js)) ?? null;
}

// Кликает пункт списка по регулярке по подписи; портал открывает сам,
// если закрыт (клик по триггеру при закрытом портале открывает список).
async function clickItem(js, kind, reSource) {
  const clicked = await pollUntil(25000, async () => {
    const res = await js(`
      const portal = document.getElementById('broloader-portal');
      const open = Boolean(portal && portal.dataset.open === 'true');
      if (!open) {
        document.querySelector('[data-broloader="${kind}"] .broloader-trigger')?.click();
        return null;
      }
      const re = new RegExp(${JSON.stringify(reSource)});
      const el = [...(portal.querySelectorAll('[role="option"]') ?? [])].find((item) =>
        re.test((item.querySelector('.broloader-item-label')?.textContent ?? item.textContent).trim()));
      if (!el) return null;
      el.click();
      return true;
    `);
    return res === true ? true : undefined;
  });
  return Boolean(clicked);
}

// Ждёт терминального состояния задачи; по пути копдит последовательность
// состояний и максимум прогресса (из метки «42 %»).
async function waitJob(stateOf, kind, timeoutMs) {
  const states = [];
  let maxPct = 0;
  const value = await pollUntil(timeoutMs, async () => {
    const v = await stateOf(kind);
    if (!v) return undefined;
    if (v.state !== states.at(-1)) states.push(v.state);
    const match = /(\d+)\s*%/.exec(v.meta ?? '');
    if (match) maxPct = Math.max(maxPct, Number(match[1]));
    return v.state === 'done' || v.state === 'error' ? v : undefined;
  }, { interval: 2000 });
  return { value, states, maxPct };
}

// Оба контрола вне loading (idle/unavailable/error).
async function waitIdle(stateOf, timeoutMs = 90000) {
  const done = {};
  for (const kind of ['video', 'audio']) {
    done[kind] = await pollUntil(timeoutMs, async () => {
      const v = await stateOf(kind);
      return v && v.state !== 'loading' ? v : undefined;
    });
  }
  return done;
}

// Файлы каталога загрузок, изменённые не раньше sinceMs.
async function filesAfter(dir, sinceMs) {
  const out = [];
  for (const name of await readdir(dir)) {
    try {
      const full = path.join(dir, name);
      const st = await stat(full);
      if (st.isFile() && st.mtimeMs >= sinceMs) {
        out.push({ name, full, size: st.size, mtimeMs: st.mtimeMs });
      }
    } catch {
      // Файл исчез между readdir и stat.
    }
  }
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

// Файл по фрагменту имени (качество или битрейт), самый свежий. Общего
// «первого .mp3 в каталоге» недостаточно: baseline overlap с предыдущим
// кейсом подсовывает только что записанный файл соседнего качества.
// Резерв по расширению — на случай UUID-имён (известный дефект, docs/troubleshooting.md).
function pickFile(files, fragment, ext) {
  const hits = files.filter((f) => f.name.includes(fragment));
  if (hits.length > 0) return hits.at(-1);
  const byExt = ext ? files.filter((f) => f.name.endsWith(`.${ext}`)) : [];
  return byExt.at(-1) ?? null;
}

// faststart: moov раньше mdat (скан первых 32 МиБ — у faststart moov в начале).
async function moovBeforeMdat(file, limitBytes = 32 * 1024 * 1024) {
  const st = await stat(file);
  const size = Math.min(st.size, limitBytes);
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(size);
    await fh.read(buf, 0, size, 0);
    const moov = buf.indexOf(Buffer.from('moov'));
    const mdat = buf.indexOf(Buffer.from('mdat'));
    return {
      moov: moov >= 0 ? moov : null,
      mdat: mdat >= 0 ? mdat : null,
      ok: moov >= 0 && (mdat < 0 || moov < mdat),
    };
  } finally {
    await fh.close();
  }
}

// A/V sync: расхождение стартов и длительностей потоков.
function avSync(probe) {
  const video = probe?.streams?.find((s) => s.type === 'video') ?? null;
  const audio = probe?.streams?.find((s) => s.type === 'audio') ?? null;
  if (!video || !audio) return { ok: false, reason: 'нет пары потоков' };
  const startDelta = video.startSec != null && audio.startSec != null
    ? Math.abs(video.startSec - audio.startSec) : null;
  const durationDelta = video.durationSec != null && audio.durationSec != null
    ? Math.abs(video.durationSec - audio.durationSec) : null;
  return {
    startDelta,
    durationDelta,
    ok: (startDelta ?? 0) <= 0.25 && (durationDelta ?? 0) <= 0.5,
  };
}

const parsePct = (meta) => Number(/(\d+)\s*%/.exec(meta ?? '')?.[1] ?? -1);

// --- Кейсы (§6, порядок прогона — по минимуму навигаций) ---------------

const CASES = [
  {
    id: 'cold_load',
    title: 'Cold load тестового видео',
    page: VIDEO,
    selfNav: true,
    async run(ctx) {
      const { js, navigate, stateOf, saveShot, closeList } = ctx;
      const tNav = Date.now();
      const content = await openWatchPage({ js, navigate, videoId: VIDEO });
      const tBlock = Date.now();
      const video = await pollUntil(30000, async () => {
        const v = await stateOf('video');
        return v && v.state === 'idle' ? v : undefined;
      }, { interval: 250 });
      const audio = await pollUntil(30000, async () => {
        const v = await stateOf('audio');
        return v && v.state === 'idle' ? v : undefined;
      }, { interval: 250 });
      const tIdle = Date.now();
      // Скриншоты: закрытые контролы и открытый список видео.
      const closedShot = await saveShot('closed-1440');
      await ensurePortal(js, 'video');
      await sleep(400); // transition opacity — иначе скриншот прозрачный
      const listShot = await saveShot('list-1440');
      const portal = await readPortal(js);
      await closeList('video');
      return {
        ok: Boolean(content) && video?.state === 'idle' && audio?.state === 'idle'
          && /\d/.test(video?.meta ?? '') && /\d/.test(audio?.meta ?? ''),
        msToBlock: tBlock - tNav,
        msToIdle: tIdle - tBlock,
        msTotal: tIdle - tNav,
        expectMet: tIdle - tBlock <= 1500,
        videoMeta: video?.meta ?? null,
        audioMeta: audio?.meta ?? null,
        videoItems: portal?.items?.map((i) => i.text) ?? [],
        audioItems: portal?.items?.map((i) => i.text) ?? [],
        portalInBody: portal?.inBody ?? null,
        portalInsideViewport: portal?.insideViewport ?? null,
        shots: { closed: closedShot, list: listShot },
      };
    },
  },

  {
    id: 'widths',
    title: 'Ширины 896–2560: режим по замеру, без переносов',
    page: VIDEO,
    async run(ctx) {
      const { js, stateOf, setRect, saveShot } = ctx;
      const rows = [];
      const shots = {};
      for (const width of WIDTHS) {
        await setRect(width, 900);
        await sleep(1000); // дебаунс режима (150 мс) + ResizeObserver
        const layout = await measureLayout(js);
        const st = await stateOf('video');
        rows.push({ width, mode: st?.mode ?? null, ...layout });
        if (width === 896) shots.width896 = await saveShot('width-896');
        if (width === 2560) shots.width2560 = await saveShot('width-2560');
      }
      await setRect(1440, 900);
      await sleep(800);
      return {
        // slack = free - scrollWidth блока; контракт §7.1 требует запас 12 px
        // сверх margin-right: 8 px, т.е. slack >= 20. hidden — только когда
        // места нет в принципе (на этих ширинах не ожидается).
        ok: rows.every((r) => r && r.controls === 2
          && !r.wrapped
          && r.leftOfButtons !== false
          && alignedWithin1(r)
          && (r.mode === 'full' || r.mode === 'compact' ? r.slack >= 20 : true)),
        rows,
        shots,
      };
    },
  },

  {
    id: 'portal_flip',
    title: 'Список у нижней границы: флип вверх, без обрезки',
    page: VIDEO,
    async run(ctx) {
      const { js, stateOf, setRect, saveShot, closeList } = ctx;
      await setRect(1440, 900);
      await sleep(800);
      await js('window.scrollTo(0, 0); return true;');
      await sleep(400);
      // Триггер должен быть видим и в режиме с контролами: на низкой высоте
      // вьюпорта YouTube сжимает контейнер строки действий (замер 13.12:
      // 245 px на innerHeight 486) и блок честно уходит в hidden — там
      // флип'ать нечего. На 1440×900 триггер у нижнего края (y≈680), список
      // 190 px снизу не помещается (720+190 > 810) — expected flip above.
      const ready = await pollUntil(15000, async () => {
        const st = await stateOf('video');
        const r = await js(`
          const t = document.querySelector('[data-broloader="video"] .broloader-trigger');
          const b = t?.getBoundingClientRect();
          return b && b.height > 0 ? { top: Math.round(b.top), bottom: Math.round(b.bottom) } : null;
        `);
        return st && (st.mode === 'full' || st.mode === 'compact') && r ? { st, r } : undefined;
      });
      const triggerRect = ready?.r ?? null;
      await ensurePortal(js, 'video');
      const portal = await readPortal(js);
      const shot = await saveShot('portal-flip-1440');
      await closeList('video');
      const inside = portal?.insideViewport === true;
      const flippedAbove = portal && triggerRect
        ? portal.rect.y + portal.rect.h <= triggerRect.top + 2
        : false;
      return {
        ok: inside && flippedAbove,
        mode: ready?.st?.mode ?? null,
        portal,
        triggerRect,
        viewport: { width: 1440, height: 900 },
        shot,
      };
    },
  },

  {
    id: 'esc_click_scroll',
    title: 'Esc, клик вне, скролл при открытом списке',
    page: VIDEO,
    async run(ctx) {
      const { js, closeList } = ctx;
      const out = {};
      const triggerOf = (kind) => `document.querySelector('[data-broloader="${kind}"] .broloader-trigger')`;
      await js('window.scrollTo(0, 0); return true;');

      // Esc: закрытие с возвратом фокуса на триггер.
      await js(`${triggerOf('video')}.focus(); ${triggerOf('video')}.click(); return true;`);
      await pollUntil(10000, async () => ((await readPortal(js))?.items?.length ? true : undefined));
      await js(`
        ${triggerOf('video')}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return true;
      `);
      out.escClosed = Boolean(await pollUntil(5000, async () => {
        const closed = await js(`
          const p = document.getElementById('broloader-portal');
          return p === null || p.dataset.open !== 'true';
        `);
        return closed ? true : undefined;
      }));
      out.escFocus = await js(`
        const el = document.activeElement;
        return el?.closest?.('[data-broloader]')?.dataset.broloader ?? null;
      `);

      // Клик вне: закрытие с возвратом фокуса.
      await ensurePortal(js, 'video');
      await js(`document.body.dispatchEvent(new MouseEvent('click', { bubbles: true })); return true;`);
      out.outsideClosed = Boolean(await pollUntil(5000, async () => {
        const closed = await js(`
          const p = document.getElementById('broloader-portal');
          return p === null || p.dataset.open !== 'true';
        `);
        return closed ? true : undefined;
      }));
      out.outsideFocus = await js(`
        const el = document.activeElement;
        return el?.closest?.('[data-broloader]')?.dataset.broloader ?? null;
      `);

      // Скролл: портал перепозиционируется и остаётся во вьюпорте.
      await ensurePortal(js, 'video');
      const before = await readPortal(js);
      await js('window.scrollBy(0, 140); return true;');
      await sleep(600);
      const after = await readPortal(js);
      out.scrollMoved = Boolean(before && after && after.rect.y !== before.rect.y);
      out.scrollInside = after?.insideViewport === true;
      await js('window.scrollBy(0, -140); return true;');
      await sleep(300);
      await closeList('video');

      out.ok = out.escClosed === true && out.escFocus === 'video'
        && out.outsideClosed === true && out.outsideFocus === 'video'
        && out.scrollMoved === true && out.scrollInside === true;
      return out;
    },
  },

  {
    id: 'keyboard',
    title: 'Клавиатура: Enter, ↓, Enter — выбор и запуск',
    page: VIDEO,
    async run(ctx) {
      const { js, stateOf, closeList } = ctx;
      const key = (kind, k) => js(`
        const t = document.querySelector('[data-broloader="${kind}"] .broloader-trigger');
        t.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true }));
        return true;
      `);
      const activeDescendant = (kind) => js(`
        return document.querySelector('[data-broloader="${kind}"] .broloader-trigger')
          .getAttribute('aria-activedescendant');
      `);

      await js(`document.querySelector('[data-broloader="audio"] .broloader-trigger').focus(); return true;`);
      await key('audio', 'Enter');
      const opened = Boolean(await pollUntil(10000, async () =>
        (await readPortal(js))?.items?.length ? true : undefined));
      const before = await activeDescendant('audio');
      await key('audio', 'ArrowDown');
      const after = await activeDescendant('audio');
      await key('audio', 'Enter'); // выбор активного пункта → запуск
      const busy = await pollUntil(20000, async () => {
        const v = await stateOf('audio');
        return v && v.state === 'busy' ? v : undefined;
      }, { interval: 300 });
      // Отмену здесь не проверяем намеренно: cancel() отправляет CANCEL_JOB
      // только с уже известным jobId (controls.js), отмена «на старте» задачу
      // не гасит и оставила бы сиротский файл в каталоге загрузок. Отмена —
      // отдельный кейс §6 (cancel_mid_mux). Здесь задача доигрывает до конца.
      const done = await pollUntil(300000, async () => {
        const v = await stateOf('audio');
        return v && v.state === 'done' ? v : undefined;
      }, { interval: 2000 });
      await closeList('audio');

      return {
        ok: opened && Boolean(before) && Boolean(after) && after !== before
          && Boolean(busy) && Boolean(done),
        opened,
        activeBefore: before,
        activeAfter: after,
        busyMeta: busy?.meta ?? null,
        doneMeta: done?.meta ?? null,
      };
    },
  },

  {
    id: 'queue',
    title: 'Очередь: видео в слоте, аудио ждёт, отмена ожидающей, старт после терминала',
    page: VIDEO,
    async run(ctx) {
      const { js, stateOf, downloadDir, saveShot } = ctx;
      const baseline = Date.now() - 1000;
      const state = (kind) => js(`
        return document.querySelector('[data-broloader="${kind}"] .broloader-trigger')?.dataset.state ?? null;
      `);

      // Видео занимает единственный слот; аудио встаёт в очередь и ждёт.
      const videoClicked = await clickItem(js, 'video', '360p');
      const videoBusy = await pollUntil(60000, async () => (
        (await state('video')) === 'busy' ? true : undefined
      ), { interval: 300 });
      const audioClicked = await clickItem(js, 'audio', 'MP3 128');
      const queued = await pollUntil(20000, async () => (
        (await state('audio')) === 'queued' ? true : undefined
      ), { interval: 300 });
      const shot = queued ? await saveShot('queue-audio-queued') : null;
      const videoStillBusy = (await state('video')) === 'busy';

      // Отмена ожидающей не трогает активную: слот остаётся за видео.
      await js(`document.querySelector('[data-broloader="audio"] .broloader-trigger').click(); return true;`);
      const afterCancel = await pollUntil(20000, async () => {
        const value = await state('audio');
        return value && value !== 'queued' ? value : undefined;
      }, { interval: 300 });

      // Вторая постановка — уже во время работы видео: дожидаемся его
      // терминала, очередь берёт аудио (со свежим force-резолвом плеера).
      const audioClicked2 = await clickItem(js, 'audio', 'MP3 128');
      const video = await waitJob(stateOf, 'video', 600000);
      const audio = await waitJob(stateOf, 'audio', 300000);
      const files = await filesAfter(downloadDir, baseline);
      // Свой файл на задачу по качеству: baseline стартует на секунду раньше,
      // и в выборку попадают остатки соседних кейсов.
      const videoFile = pickFile(files, '360p', 'mp4');
      const audioFile = pickFile(files, 'MP3 128', 'mp3');
      const probes = [];
      for (const file of [videoFile, audioFile].filter(Boolean)) {
        probes.push({ name: file.name, size: file.size, ...(await ffprobeInfo(file.full)) });
      }
      const vProbe = probes.find((p) => p.name === videoFile?.name) ?? null;
      const aProbe = probes.find((p) => p.name === audioFile?.name) ?? null;
      const videoOk = video.value?.state === 'done' && Boolean(vProbe)
        && vProbe.streams.some((s) => s.codec === 'h264')
        && vProbe.streams.some((s) => s.codec === 'aac');
      const audioOk = audio.value?.state === 'done' && Boolean(aProbe)
        && aProbe.streams.some((s) => s.codec === 'mp3');
      return {
        ok: videoClicked && Boolean(videoBusy) && audioClicked && Boolean(queued)
          && videoStillBusy === true && Boolean(afterCancel) && audioClicked2
          && video.value?.state === 'done' && audio.value?.state === 'done'
          && videoOk && audioOk,
        videoBusy: Boolean(videoBusy),
        queuedSeen: Boolean(queued),
        videoStillBusy,
        afterCancel,
        videoStates: video.states,
        audioStates: audio.states,
        videoMaxPct: video.maxPct,
        audioMaxPct: audio.maxPct,
        shot,
        files: files.map((f) => ({ name: f.name, size: f.size })),
        probes: probes.map((p) => ({ name: p.name, codecs: p.streams.map((s) => s.codec).join('+') })),
      };
    },
  },

  {
    id: 'mp4_1080p',
    title: 'MP4 1080p: оба потока, A/V sync, faststart',
    page: VIDEO,
    async run(ctx) {
      const { js, stateOf, downloadDir, saveShot, closeList } = ctx;
      const portal = await ensurePortal(js, 'video');
      const label = portal?.items?.find((i) => /^1080p/.test(i.text))?.text ?? null;
      const expected = parseLabelSize(label);
      await closeList('video');
      const baseline = Date.now() - 1000;
      const t0 = Date.now();
      const clicked = await clickItem(js, 'video', '1080p');
      const job = await waitJob(stateOf, 'video', 900000);
      const elapsedMs = Date.now() - t0;
      const done = job.value?.state === 'done';
      const shot = done ? await saveShot('done-1440') : null;
      const files = await filesAfter(downloadDir, baseline);
      const file = pickFile(files, '1080p', 'mp4');
      const probe = file ? await ffprobeInfo(file.full) : null;
      const fast = file ? await moovBeforeMdat(file.full) : null;
      const av = probe ? avSync(probe) : null;
      const sizeDelta = file && expected ? Math.abs(file.size - expected) / expected : null;
      const codecs = probe?.streams?.map((s) => s.codec).join('+') ?? '';
      return {
        ok: clicked && done && Boolean(file)
          && /h264/.test(codecs) && /aac/.test(codecs)
          && (probe?.durationSec ?? 0) > 200
          && sizeDelta !== null && sizeDelta <= 0.03
          && fast?.ok === true && av?.ok === true,
        label,
        clicked,
        states: job.states,
        maxPct: job.maxPct,
        elapsedMs,
        file: file ? { name: file.name, size: file.size } : null,
        probe,
        faststart: fast,
        av,
        sizeDelta,
        shot,
      };
    },
  },

  {
    id: 'mp4_720p',
    title: 'MP4 720p: оба потока, A/V sync, faststart',
    page: VIDEO,
    async run(ctx) {
      const { js, stateOf, downloadDir, saveShot, closeList } = ctx;
      const portal = await ensurePortal(js, 'video');
      const label = portal?.items?.find((i) => /^720p/.test(i.text))?.text ?? null;
      const expected = parseLabelSize(label);
      await closeList('video');
      const baseline = Date.now() - 1000;
      const t0 = Date.now();
      const clicked = await clickItem(js, 'video', '720p');
      const job = await waitJob(stateOf, 'video', 900000);
      const elapsedMs = Date.now() - t0;
      const done = job.value?.state === 'done';
      const shot = done ? await saveShot('done-720p-1440') : null;
      const files = await filesAfter(downloadDir, baseline);
      const file = pickFile(files, '720p', 'mp4');
      const probe = file ? await ffprobeInfo(file.full) : null;
      const fast = file ? await moovBeforeMdat(file.full) : null;
      const av = probe ? avSync(probe) : null;
      const sizeDelta = file && expected ? Math.abs(file.size - expected) / expected : null;
      const codecs = probe?.streams?.map((s) => s.codec).join('+') ?? '';
      return {
        ok: clicked && done && Boolean(file)
          && /h264/.test(codecs) && /aac/.test(codecs)
          && (probe?.durationSec ?? 0) > 200
          && sizeDelta !== null && sizeDelta <= 0.03
          && fast?.ok === true && av?.ok === true,
        label,
        clicked,
        states: job.states,
        maxPct: job.maxPct,
        elapsedMs,
        file: file ? { name: file.name, size: file.size } : null,
        probe,
        faststart: fast,
        av,
        sizeDelta,
        shot,
      };
    },
  },

  {
    id: 'mp4_360p',
    title: 'MP4 360p (muxed fallback): играет со звуком',
    page: VIDEO,
    async run(ctx) {
      const { js, stateOf, downloadDir, closeList } = ctx;
      const portal = await ensurePortal(js, 'video');
      const label = portal?.items?.find((i) => /^360p/.test(i.text))?.text ?? null;
      const expected = parseLabelSize(label);
      await closeList('video');
      const baseline = Date.now() - 1000;
      const clicked = await clickItem(js, 'video', '360p');
      const job = await waitJob(stateOf, 'video', 600000);
      const done = job.value?.state === 'done';
      const files = await filesAfter(downloadDir, baseline);
      const file = pickFile(files, '360p', 'mp4');
      const probe = file ? await ffprobeInfo(file.full) : null;
      const fast = file ? await moovBeforeMdat(file.full) : null;
      const codecs = probe?.streams?.map((s) => s.codec).join('+') ?? '';
      const sizeDelta = file && expected ? Math.abs(file.size - expected) / expected : null;
      return {
        ok: clicked && done && Boolean(file)
          && /h264/.test(codecs) && /aac/.test(codecs)
          && (probe?.durationSec ?? 0) > 200
          && sizeDelta !== null && sizeDelta <= 0.03
          && fast?.ok === true,
        label,
        clicked,
        states: job.states,
        maxPct: job.maxPct,
        file: file ? { name: file.name, size: file.size } : null,
        probe,
        faststart: fast,
        sizeDelta,
      };
    },
  },

  {
    id: 'mp3_all',
    title: 'MP3 128/192/320: битрейт и размер соответствуют',
    page: VIDEO,
    async run(ctx) {
      const { js, stateOf, downloadDir, closeList } = ctx;
      const runs = [];
      for (const bitrate of ['128', '192', '320']) {
        const portal = await ensurePortal(js, 'audio');
        const label = portal?.items?.find((i) => new RegExp(`MP3 ${bitrate}\\b`).test(i.text))?.text ?? null;
        const expected = parseLabelSize(label);
        await closeList('audio');
        const baseline = Date.now() - 1000;
        const t0 = Date.now();
        const clicked = await clickItem(js, 'audio', `MP3 ${bitrate}`);
        const job = await waitJob(stateOf, 'audio', 300000);
        const elapsedMs = Date.now() - t0;
        const files = await filesAfter(downloadDir, baseline);
        const file = pickFile(files, `MP3 ${bitrate}`, 'mp3');
        const probe = file ? await ffprobeInfo(file.full) : null;
        const stream = probe?.streams?.find((s) => s.type === 'audio') ?? null;
        const sizeDelta = file && expected ? Math.abs(file.size - expected) / expected : null;
        const bitrateOk = stream?.bitRate != null
          && Math.abs(stream.bitRate - Number(bitrate) * 1000) <= Number(bitrate) * 1000 * 0.08;
        runs.push({
          bitrate,
          label,
          clicked,
          elapsedMs,
          state: job.value?.state ?? null,
          states: job.states,
          maxPct: job.maxPct,
          file: file ? { name: file.name, size: file.size } : null,
          codec: stream?.codec ?? null,
          bitRate: stream?.bitRate ?? null,
          sampleRate: stream?.sampleRate ?? null,
          channels: stream?.channels ?? null,
          sizeDelta,
          ok: job.value?.state === 'done' && Boolean(file)
            && stream?.codec === 'mp3' && bitrateOk
            && stream?.sampleRate === 44100 && stream?.channels === 2
            && sizeDelta !== null && sizeDelta <= 0.03,
        });
      }
      return { ok: runs.every((r) => r.ok), runs };
    },
  },

  {
    id: 'cancel_mid_mux',
    title: 'Отмена в середине склейки: idle, временные данные удалены',
    page: VIDEO,
    async run(ctx) {
      const { js, stateOf, downloadDir } = ctx;
      const baseline = Date.now() - 1000;
      const clicked = await clickItem(js, 'video', '720p');
      // Ждём прогресс ≥ 55 % (видеопоток 0–50, дальше звук/склейка) и отменяем.
      // Интервал 500 мс: на быстрых дисках задача доходит до конца за доли
      // секунды, и клик с интервалом 1 с мимо склейки попадал (прогон 13.12).
      const midBusy = await pollUntil(600000, async () => {
        const v = await stateOf('video');
        if (!v || v.state !== 'busy') return undefined;
        return parsePct(v.meta) >= 55 ? v : undefined;
      }, { interval: 500 });
      const atPct = midBusy ? parsePct(midBusy.meta) : null;
      await js(`document.querySelector('[data-broloader="video"] .broloader-trigger').click(); return true;`);
      const idle = await pollUntil(20000, async () => {
        const v = await stateOf('video');
        return v && v.state === 'idle' ? v : undefined;
      }, { interval: 400 });
      await sleep(2000); // дай фону доесть отмену
      const files = await filesAfter(downloadDir, baseline);
      // Только файл самой отменённой задачи: baseline overlap подсовывает
      // файлы соседних кейсов (queue пишет 360p/MP3 128 прямо перед нами).
      const completed = files.filter((f) => f.name.includes('720p')
        && f.size > 0 && !f.name.endsWith('.part'));
      return {
        ok: clicked && Boolean(midBusy) && Boolean(idle) && completed.length === 0,
        clicked,
        atPct,
        stateAfterCancel: idle?.state ?? null,
        filesAfterCancel: completed.map((f) => ({ name: f.name, size: f.size })),
      };
    },
  },

  {
    id: 'reload_during_mp3',
    title: 'Перезагрузка во время MP3: pagehide отменяет задачу, без вечного busy',
    page: VIDEO,
    async run(ctx) {
      const { js, navigate, stateOf, downloadDir } = ctx;
      const baseline = Date.now();
      const clicked = await clickItem(js, 'audio', 'MP3 192');
      const busy = await pollUntil(30000, async () => {
        const v = await stateOf('audio');
        return v && v.state === 'busy' ? v : undefined;
      }, { interval: 300 });
      await sleep(1500); // пусть закачается хоть что-то
      await navigate(`https://www.youtube.com/watch?v=${VIDEO}`, 120000);
      // Пайплайн живёт в content script и умирает вместе со страницей
      // (ADR-19): pagehide-уборка отменяет задачу, файл не должен появиться,
      // а контрол после перезагрузки — не залипать в busy (T14.4).
      const restored = await pollUntil(45000, async () => {
        const v = await stateOf('audio');
        return v && v.state !== 'busy' && v.state !== 'loading' ? v : undefined;
      }, { interval: 500 });
      await sleep(3000);
      const settled = await stateOf('audio');
      const files = await filesAfter(downloadDir, baseline);
      const file = pickFile(files, 'MP3 192', 'mp3');
      return {
        ok: clicked && Boolean(busy) && Boolean(restored)
          && settled?.state === 'idle' && !file,
        clicked,
        restoredBusy: false,
        stateAfterReload: settled?.state ?? null,
        file: file ? { name: file.name, size: file.size } : null,
      };
    },
  },

  {
    id: 'spa',
    title: 'SPA: видео → видео → главная → видео',
    page: VIDEO,
    async run(ctx) {
      const { js, stateOf, closeList } = ctx;
      const snap = async (label) => ({
        label,
        ...(await js(`
          return {
            blocks: document.querySelectorAll('#broloader-actions').length,
            portal: Boolean(document.getElementById('broloader-portal')),
            href: location.href,
          };
        `)),
      });
      const steps = [];

      // Видео → видео: клик по первой видимой ссылке на другое видео.
      const hrefBefore = await js('return location.href');
      const related = await js(`
        const cur = new URL(location.href).searchParams.get('v');
        const links = [...document.querySelectorAll('a[href*="/watch?v="]')].filter((a) => {
          const v = new URL(a.href, location.href).searchParams.get('v');
          return v && v !== cur && a.offsetHeight > 0;
        });
        links[0]?.click();
        return links.length;
      `);
      const relatedHref = await pollUntil(15000, async () => {
        const href = await js('return location.href');
        return href !== hrefBefore ? href : undefined;
      });
      await sleep(1500);
      steps.push(await snap('related'));
      const relatedIdle = await waitIdle(stateOf, 45000);

      // Видео → главная: ссылка-логотип (href === origin + '/').
      const logo = await js(`
        const home = [...document.querySelectorAll('a')].find((a) => {
          try {
            const u = new URL(a.href, location.href);
            return u.origin === 'https://www.youtube.com' && u.pathname === '/'
              && u.search === '' && a.offsetHeight > 0;
          } catch { return false; }
        });
        home?.click();
        return Boolean(home);
      `);
      const homeHref = await pollUntil(15000, async () => {
        const href = await js('return location.href');
        try { return new URL(href).pathname === '/' ? href : undefined; } catch { return undefined; }
      });
      await sleep(1200);
      steps.push(await snap('home'));

      // Главная → видео: назад по истории (SPA popstate) — то же related-видео.
      await js('history.back(); return true;');
      await pollUntil(15000, async () => {
        const href = await js('return location.href');
        return relatedHref && href === relatedHref ? true : undefined;
      });
      await sleep(1500);
      steps.push(await snap('back'));
      const backIdle = await waitIdle(stateOf, 45000);
      const backPortal = await ensurePortal(js, 'video');
      const backItems = backPortal?.items?.map((i) => i.text) ?? [];
      await closeList('video');
      const backOk = backItems.length > 0
        && backItems.every((t) => /^\d+p · [\d\s.,]+ ?(?:МБ|ГБ|MB|GB)$/.test(t));

      const [relatedStep, homeStep, backStep] = steps;
      return {
        ok: related > 0 && logo === true && Boolean(relatedHref) && Boolean(homeHref)
          && relatedStep?.blocks === 1 && relatedStep?.portal === false
          && homeStep?.blocks === 0 && homeStep?.portal === false
          && backStep?.blocks === 1 && backStep?.portal === false
          && relatedIdle.video?.state !== 'loading' && relatedIdle.audio?.state !== 'loading'
          && backIdle.video?.state !== 'loading' && backIdle.audio?.state !== 'loading'
          && backOk,
        steps,
        relatedLinks: related,
        relatedHref,
        homeHref,
        logoClicked: logo,
        backItems,
      };
    },
  },

  {
    id: 'long_video',
    title: 'Длинное видео (> 2 ч): метки лимитов, задача без таймаута',
    page: LONG,
    async run(ctx) {
      const { js, stateOf, downloadDir, closeList } = ctx;
      const idle = await waitIdle(stateOf, 90000);
      const videoPortal = await ensurePortal(js, 'video');
      const videoItems = videoPortal?.items ?? [];
      await closeList('video');
      const audioPortal = await ensurePortal(js, 'audio');
      const audioItems = audioPortal?.items ?? [];
      await closeList('audio');

      const big = videoItems.find((i) => /1080p/.test(i.text)) ?? null;
      // Подпись лимита видео — «больше 2,5 ГБ»/«over 2.5 GB» (T15.2); 600 — старый лимит.
      const bigMarked = Boolean(big?.blocked) && /(?:2[,.]5\s*(?:ГБ|GB)|600)/.test(big?.note ?? '');
      const audioBlocked = audioItems.length > 0
        && audioItems.every((i) => i.blocked && /2\s*(?:ч|h)\b/.test(i.note ?? ''));

      // Задача — самый мелкий свободный пункт (240p, если есть).
      const freeItems = videoItems.filter((i) => !i.blocked);
      const target = freeItems.find((i) => /^240p/.test(i.text)) ?? freeItems.at(-1) ?? null;
      const label = target?.text ?? null;
      const expected = parseLabelSize(label);
      const baseline = Date.now() - 1000;
      const t0 = Date.now();
      const clicked = target ? await clickItem(js, 'video', target.text.split(' · ')[0]) : false;
      const job = await waitJob(stateOf, 'video', 900000);
      const elapsedMs = Date.now() - t0;
      const files = await filesAfter(downloadDir, baseline);
      const file = pickFile(files, target?.text.split(' · ')[0] ?? '', 'mp4');
      const probe = file ? await ffprobeInfo(file.full) : null;
      const sizeDelta = file && expected ? Math.abs(file.size - expected) / expected : null;
      const codecs = probe?.streams?.map((s) => s.codec).join('+') ?? '';
      return {
        ok: idle.video?.state === 'idle' && idle.audio?.state === 'idle'
          && bigMarked && audioBlocked
          && clicked && job.value?.state === 'done' && Boolean(file)
          && job.states.includes('busy')
          && /h264/.test(codecs) && /aac/.test(codecs)
          && (probe?.durationSec ?? 0) > 7200
          && sizeDelta !== null && sizeDelta <= 0.03,
        videoItems: videoItems.map((i) => ({ text: i.text, note: i.note, blocked: i.blocked })),
        audioItems: audioItems.map((i) => ({ text: i.text, note: i.note, blocked: i.blocked })),
        bigMarked,
        audioBlocked,
        targetLabel: label,
        clicked,
        elapsedMs,
        states: job.states,
        maxPct: job.maxPct,
        file: file ? { name: file.name, size: file.size } : null,
        durationSec: probe?.durationSec ?? null,
        sizeDelta,
      };
    },
  },

  {
    id: 'too_big',
    title: 'Файл сверх лимита видео (> 2,5 ГиБ): отказ с сообщением, без падения',
    page: LONG,
    async run(ctx) {
      const { js, stateOf, saveShot, closeList } = ctx;
      const portal = await ensurePortal(js, 'video');
      const big = portal?.items?.find((i) => i.blocked) ?? null;
      const clicked = await clickItem(js, 'video', '1080p');
      const err = await pollUntil(20000, async () => {
        const v = await stateOf('video');
        return v && v.state === 'error' ? v : undefined;
      }, { interval: 500 });
      const audio = await stateOf('audio');
      const blockAlive = await js('return Boolean(document.getElementById("broloader-actions"))');
      const shot = await saveShot('toobig-1440');
      await closeList('video');
      return {
        ok: Boolean(big) && clicked && err?.state === 'error'
          && /(?:2[,.]5\s*(?:ГБ|GB)|600)/.test(err?.title ?? '') && audio?.state === 'idle' && blockAlive === true,
        bigItem: big ? { text: big.text, note: big.note } : null,
        clicked,
        errorTitle: err?.title ?? null,
        audioState: audio?.state ?? null,
        blockAlive,
        shot,
      };
    },
  },

  {
    id: 'live',
    title: 'Live / премьера: контролы неактивны с причиной',
    page: LIVE,
    async run(ctx) {
      const { js, stateOf, saveShot } = ctx;
      const idle = await waitIdle(stateOf, 90000);
      const shot = await saveShot('live');
      return {
        // Причина может отличаться по playabilityStatus LIVE/UNPLAYABLE —
        // требуем непустую причину и её одинаковость у обоих контролов.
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
    title: 'Возрастное: LOGIN_REQUIRED → причина',
    page: AGE,
    async run(ctx) {
      const { js, stateOf, saveShot } = ctx;
      const idle = await waitIdle(stateOf, 90000);
      const shot = await saveShot('age');
      return {
        ok: idle.video?.state === 'unavailable' && idle.audio?.state === 'unavailable'
          && /^(нужен вход в аккаунт|sign-in required)$/.test(idle.video?.title ?? '')
          && idle.video?.title === idle.audio?.title,
        video: idle.video,
        audio: idle.audio,
        shot,
      };
    },
  },

  {
    id: 'no_audio',
    title: 'Видео без звука: MP3 недоступен с объяснением',
    page: null,
    async run() {
      return {
        ok: true,
        method: 'stand',
        evidence: [
          'превью-стенд tools/preview.js, сценарий ?scenario=noaudio',
          'test/picker.test.js — без звука аудио-список пуст',
        ],
        note: 'Живого примера в прогоне нет. Кейс закрыт превью-стендом ?scenario=noaudio (фаза 6): '
          + 'причина «в видео нет звука» (errorNoAudio) в контроле и popup; плюс test/picker.test.js '
          + '(кейсы пикера: без звука — аудио-список пуст).',
      };
    },
  },

  {
    id: 'host_permissions',
    title: 'Firefox: отказ в host-permission — объяснение + «Разрешить»',
    page: null,
    async run() {
      return {
        ok: true,
        method: 'stand',
        evidence: [
          'превью-стенд tools/preview.js, сценарий ?scenario=noperm',
          'test/permissions.test.js',
        ],
        note: 'geckodriver ставит аддон как temporary add-on — host-права получает автоматически, '
          + 'отказ прогоном не воспроизвести (только руками в about:debugging). Поведение от '
          + 'браузера не зависит: экран с кнопкой «Разрешить» проверен на превью-стенде '
          + '?scenario=noperm (фаза 8, пункт 2) и тестами test/permissions.test.js.',
      };
    },
  },
];

// --- Прогон ---------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const report = {
    binary: opts.binary,
    startedAt: new Date().toISOString(),
    cases: [],
    deviations: [],
    ring: null,
    ok: false,
  };

  const ctx = await launchFirefox({
    binary: opts.binary,
    width: 1440,
    height: 900,
    jobProfile: true,
    shotPrefix: opts.shotPrefix,
  });
  const js = ctx.js;
  const stateOf = makeStateOf(js);
  const { closeList } = makeListTools({ js });
  const env = { ...ctx, stateOf, closeList };

  let currentPage = null;
  try {
    for (const testCase of CASES) {
      if (opts.only && !opts.only.includes(testCase.id)) continue;
      const t0 = Date.now();
      // Смена страницы: роутер держит текущий видео-id и открывает watch сам.
      if (testCase.page && !testCase.selfNav && testCase.page !== currentPage) {
        console.error(`[${testCase.id}] открываю https://www.youtube.com/watch?v=${testCase.page}`);
        await openWatchPage({ js, navigate: ctx.navigate, videoId: testCase.page });
        await waitIdle(stateOf, 90000);
        currentPage = testCase.page;
      }
      if (testCase.selfNav) currentPage = testCase.page;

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
      .filter((c) => c.method === 'stand')
      .map((c) => `${c.id}: ${c.note}`);

    // Кольцо журнала — один раз в конце (страница расширения: `browser`
    // есть только там). Сторож матрицы: отмена задач из cancel_mid_mux
    // обязана оставить след job.cancelled / job.state → cancelled.
    try {
      await sleep(1500); // цепочка флаша log.js → LOG_APPEND → log-store
      await addonPageUrl({ profileDir: ctx.profileDir, addonId: ctx.addonId, js, navigate: ctx.navigate });
      const { entries, errors } = await readLogReport({ js });
      const count = (scope, event) => entries.filter((e) => e.scope === scope && e.event === event).length;
      const jobStateCancelled = entries.filter((e) => e.scope === 'job' && e.event === 'state'
        && e.data?.to === 'cancelled').length;
      report.ring = {
        entries: entries.length,
        errors: errors.length,
        errorSamples: errors.slice(0, 5),
        jobCancelled: count('job', 'cancelled'),
        jobStateCancelled,
        // Сторож очереди (T11.4): queued-задачи обязаны быть в журнале,
        // зомби и ложных «зависаний» — нет.
        jobQueued: count('job', 'queued'),
        jobQueuedStart: count('job', 'queued_start'),
        jobZombie: count('job', 'zombie'),
        jobStalled: count('job', 'stalled'),
        uiStarts: count('ui', 'start'),
        uiSelects: count('ui', 'select'),
        boots: count('bg', 'boot'),
        keepaliveArm: count('bg', 'keepalive'),
      };
    } catch (error) {
      report.ring = { error: String(error?.message ?? error) };
    }

    const casesOk = report.cases.every((c) => c.ok === true);
    const ringOk = Boolean(report.ring?.entries)
      && (report.ring?.jobCancelled ?? 0) + (report.ring?.jobStateCancelled ?? 0) >= 1
      && !report.ring?.error;
    report.ok = casesOk && ringOk;
    if (!casesOk) {
      report.deviations.push(...report.cases
        .filter((c) => c.ok !== true)
        .map((c) => `${c.id}: ${c.error ?? 'проверь детали'}`));
    }
  } finally {
    await ctx.close({ keepProfile: opts.keepProfile });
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