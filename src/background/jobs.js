// Очередь задач: состояние в storage.session, прогресс в content script.
// Тяжёлый медиа-пайплайн (fetch/mux/mp3) исполняется в content script вкладки
// (ADR-19, T14.3); offscreen в Chrome остаётся только мостом сохранения
// (OPFS+blob:-URL), в Firefox его обязанности несёт background page.
// Слот загрузки один (MAX_RUNNING_JOBS, T11.1): вторая задача встаёт в
// FIFO-очередь (queue.js) и стартует после терминала первой.
import { formatDataSize } from '../shared/bytes.js';
import { DEFAULT_SITE_ID, MAX_AUDIO_BYTES, MAX_RUNNING_JOBS, MAX_VIDEO_BYTES, MESSAGE, STORAGE_KEYS } from '../shared/constants.js';
import { BroLoaderError, ERROR_CODES, fromErrorPayload, toErrorPayload } from '../shared/errors.js';
import { buildFilename } from '../shared/filename.js';
import { logErrorFrom, logInfo, logWarn } from '../shared/log.js';
import { broadcastToTabs, sendToTab } from '../shared/messaging.js';
import { api, isFirefox } from '../shared/platform.js';
import { cancelDownload, saveFile } from './download.js';
import { clearKeepAlive, syncKeepAlive } from './keep-alive.js';
import { runMp3 } from './mp3.js';
import { runFetch, runMux } from './mux.js';
import { QUEUED_STATE, canEnqueue, isQueued, nextQueued, queuedCount } from './queue.js';
import { getBackgroundSite } from './sites.js';
import { pruneStaleStaging, removeStagedFile, stagedKeysForJob } from './staging.js';
import { getSiteForUrl } from '../sites/index.js';

// Состояния, в которых задача занимает слот загрузки (T11.1: слот один).
// 'resolving' — от создания задачи (или взятия ждущей задачи со слотом в
// pumpQueue) до первого байта загрузки.
const RUNNING_STATES = new Set(['resolving', 'downloading', 'processing', 'saving']);
// Живые задачи: выполняются или ждут слота. Их snapshot живёт в
// storage.session и доезжает до UI через GET_JOBS (T11.1).
const LIVE_STATES = new Set([...RUNNING_STATES, QUEUED_STATE]);
const STALL_MS = 25000;
const STALL_CHECK_MS = 10000;
// Зомби — восстановленная из storage.session running-задача без контроллера
// (T11.4): её конвейер мог умереть вместе с прежней страницей/фоном (сон SW,
// выгрузка background page, перезапуск браузера), а слот она держит — очередь
// за ней стоит вечно. Окно щедрее STALL_MS: живой пайплайн страницы может
// доиграть задачу и отдать результат позже (оживляет handlePipelineDone),
// так что молчание длиннее этого окна — уже приговор, и задачу снимает сторож.
const ZOMBIE_GRACE_MS = 60000;
// Offscreen-мост сохранения закрывается через 10 с простоя (Chrome): между
// задачами очереди документ держать дешевле, чем пересоздавать его на каждый produce.
const OFFSCREEN_CLOSE_MS = 10000;
// Терминальная задача остаётся в карте 5 с: UI ещё читает её через GET_JOBS.
const TERMINAL_KEEP_MS = 5000;
// Тайминги в одном объекте: продакшен их не меняет, а юнит-тесту (T11.4)
// не хочется ждать минуту тишины. Правит только конечные положительные числа.
const timings = {
  stallMs: STALL_MS,
  checkMs: STALL_CHECK_MS,
  zombieMs: ZOMBIE_GRACE_MS,
  offscreenCloseMs: OFFSCREEN_CLOSE_MS,
};

/**
 * Тайминги сторожа и закрытия offscreen. Нужен тестам (T11.4): прожить
 * минуту тишины в юнит-тесте нельзя, а сам сторож — часть контракта
 * очереди. Продакшен не вызывает.
 * @param {Partial<{ stallMs: number, checkMs: number, zombieMs: number, offscreenCloseMs: number }>} patch
 */
export function setJobTimings(patch) {
  for (const key of Object.keys(timings)) {
    const value = patch?.[key];
    if (Number.isFinite(value) && value > 0) timings[key] = value;
  }
}
const jobs = new Map();
const pendingTasks = new Map();
const lastBroadcast = new Map();
const PROGRESS_BROADCAST_MS = 250;
let loadPromise = null;
let saveTimer = null;
let closeTimer = null;
let offscreenPromise = null;
let stallTimer = null;
let sequence = 0;
let tabGuardsInstalled = false;

// Состояние задачи по стадии раннера и прогресса (docs/architecture.md §3):
// скачивание потоков — downloading, декодирование/склейка — processing.
// mux: 0–75 — video+audio fetch, 75–95 — заголовок faststart и копия payload;
// mp3: 0–40 — fetch, 40–95 — decodeAudioData + lamejs.
function stateForProgress(job, progress) {
  if (job.state === 'saving') return 'saving';
  if (job.stage === 'mux' && progress >= 75) return 'processing';
  if (job.stage === 'mp3' && progress >= 40) return 'processing';
  return 'downloading';
}

function abortError() {
  return new BroLoaderError(ERROR_CODES.CANCELLED, 'загрузка отменена');
}

// Фоновый адаптер сайта задачи. Прямых импортов sites/youtube/* здесь больше
// нет: фон знает про сайт только через getBackgroundSite (контракт — T2.2/T2.3).
function siteFor(siteId) {
  const site = getBackgroundSite(siteId ?? DEFAULT_SITE_ID);
  if (!site) {
    throw new BroLoaderError(ERROR_CODES.UNKNOWN, `неизвестный сайт: ${siteId}`);
  }
  return site;
}

const sessionGet = api?.storage?.session
  ? (defaults) => api.storage.session.get(defaults)
  : null;
const sessionSet = api?.storage?.session
  ? (value) => api.storage.session.set(value)
  : null;

function sendMessageSafe(message) {
  try {
    const result = api.runtime.sendMessage(message);
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch {
    // Получателя может не быть: вкладка закрыта, offscreen ещё не создан.
  }
}

function snapshot(job) {
  const out = {
    id: job.id,
    siteId: job.siteId ?? DEFAULT_SITE_ID,
    videoId: job.videoId,
    title: job.title ?? '',
    kind: job.kind,
    optionId: job.optionId,
    label: job.label,
    state: job.state,
    progress: job.progress,
    bytes: job.bytes,
    stage: job.stage ?? null,
    error: job.error ?? null,
    createdAt: job.createdAt,
    // Порядок FIFO в очереди переживает сон SW: без sequence два восстановленных
    // queued-задачи с одинаковым createdAt неопределённо перепутались бы.
    sequence: job.sequence ?? null,
    tabId: job.tabId ?? null,
    downloadId: job.downloadId ?? null,
    blobUrl: job.blobUrl ?? null,
    // Ключ staged-файла на диске (ADR-18): переживает сон SW, чтобы чистка
    // (prune, T9.6) знала, какие файлы принадлежат живым задачам.
    stagingKey: job.stagingKey ?? null,
  };
  // Один force-резолв после FORBIDDEN — тоже часть состояния: после сна SW
  // повтор не должен выдавать второй шанс сверх лимита.
  if (job.forbiddenRetried) out.forbiddenRetried = true;
  return out;
}

// В журнал не попадают ссылки: только itag, кодек и размеры.
function optionLog(option) {
  if (!option) return null;
  return {
    id: option.id,
    label: option.label,
    muxed: Boolean(option.muxed),
    sizeBytes: option.sizeBytes ?? null,
    tooBig: Boolean(option.tooBig),
    tooLong: Boolean(option.tooLong),
    bitrateKbps: option.bitrateKbps ?? null,
    video: option.video
      ? {
          itag: option.video.itag,
          height: option.video.height,
          codec: option.video.codec,
          container: option.video.container,
          contentLength: option.video.contentLength,
        }
      : null,
    audio: option.audio
      ? {
          itag: option.audio.itag,
          codec: option.audio.codec,
          container: option.audio.container,
          contentLength: option.audio.contentLength,
        }
      : null,
  };
}

function broadcast(job) {
  const payload = {
    jobId: job.id,
    kind: job.kind,
    progress: Math.max(0, Math.min(100, Math.round(job.progress ?? 0))),
    state: job.state,
    bytes: job.bytes ?? 0,
  };
  if (job.error) payload.error = job.error;

  // Прогресс приходит на каждый мегабайт: 4 обновления в секунду достаточно,
  // а смена состояния (downloading → processing, done/error/cancelled) уходит
  // всегда, даже если предыдущий процент был меньше 250 мс назад.
  const now = Date.now();
  const last = lastBroadcast.get(job.id);
  const throttled =
    job.state === 'downloading' || job.state === 'processing' || job.state === 'saving';
  if (throttled && last?.state === job.state && now - (last.at ?? 0) < PROGRESS_BROADCAST_MS) {
    return;
  }
  lastBroadcast.set(job.id, { at: now, state: job.state });

  void broadcastToTabs({ type: MESSAGE.JOB_PROGRESS, payload });
  // Попап тоже слушает прогресс, а он не вкладка YouTube.
  sendMessageSafe({ type: MESSAGE.JOB_PROGRESS, payload });
}

function scheduleSave() {
  if (!sessionSet || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const active = [...jobs.values()].filter((job) => LIVE_STATES.has(job.state));
    patchSession({ [STORAGE_KEYS.JOBS]: active.map(snapshot) }).catch(() => {});
  }, 400);
}

async function patchSession(value) {
  if (!sessionSet) return;
  try {
    await sessionSet(value);
  } catch {
    // storage.session — подсказка для UI, не источник истины.
  }
}

async function flushSave() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const active = [...jobs.values()].filter((job) => LIVE_STATES.has(job.state));
  await patchSession({ [STORAGE_KEYS.JOBS]: active.map(snapshot) });
}

async function loadJobs() {
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    let restored = 0;
    if (sessionGet) {
      try {
        const stored = await sessionGet({ [STORAGE_KEYS.JOBS]: [] });
        for (const raw of stored?.[STORAGE_KEYS.JOBS] ?? []) {
          if (!raw?.id || !LIVE_STATES.has(raw.state)) continue;
          jobs.set(raw.id, {
            ...raw,
            // Задачи из старых сессий siteId не имеют: считаем youtube.
            siteId: raw.siteId ?? DEFAULT_SITE_ID,
            controller: null,
            inFlightRun: false,
            interruptError: null,
            // После сна service worker реальное время последнего прогресса неизвестно:
            // отсчёт сторожа начинается заново, чтобы не дать ложную тревогу.
            lastProgressAt: Date.now(),
            lastProgressValue: raw.progress ?? 0,
            stalledKey: null,
          });
          restored += 1;
          // Счётчик sequence не начинается заново: иначе новая задача получила
          // бы меньший sequence, чем восстановленная, и тай-брейк FIFO в
          // queue.js перепутал бы их при совпавшем createdAt.
          sequence = Math.max(sequence, Number.isInteger(raw.sequence) ? raw.sequence : 0);
          logInfo('job', 'resumed', {
            jobId: raw.id,
            kind: raw.kind,
            state: raw.state,
            progress: raw.progress ?? 0,
            stage: raw.stage ?? null,
          });
        }
      } catch {
        // пустое хранилище — нормальный старт
      }
    }

    // Чистка сирот при старте фона (T9.6, ADR-18): файлы задач, не доживших
    // до терминального состояния (сон SW, убийство браузера, отмена в окне
    // сохранения). Await намеренно: startJob создаёт первый staged-файл уже
    // после loadJobs, поэтому prune не может гонка с записью. Файлы идущих
    // задач держим по id задачи — ключ известен только после finish.
    try {
      const keep = new Set();
      for (const job of jobs.values()) {
        if (job.stagingKey) keep.add(job.stagingKey);
        for (const key of stagedKeysForJob(job.id)) keep.add(key);
      }
      await pruneStaleStaging({ keep });
    } catch {
      // OPFS недоступен или каталог не читается — не фатально: задачи работают.
    }

    // Очередь переживает сон service worker: восстановленным queued-задача
    // получают слот, если он свободен (T11.1).
    pumpQueue();

    // Сторож нужен и восстановленным задачам (T11.4): у running-зомби нет ни
    // finally, ни прогресса, а слот они держат — без первого тика проверка
    // никогда бы не началась, и очередь за ними стояла бы вечно.
    if (restored > 0) scheduleStallCheck();
  })();
  return loadPromise;
}

function updateJob(job, patch, { save = true, emit = true } = {}) {
  const previousState = job.state;
  const previousProgress = job.progress ?? 0;
  Object.assign(job, patch);
  if (job.state === 'done') {
    job.progress = 100;
    // После завершения стадия больше не имеет смысла: «done, стадия=saving»
    // путало отчёт и подсказку в storage.session (разбор лога 10.12, §5).
    job.stage = null;
  }

  if (previousState !== job.state) {
    job.lastProgressAt = Date.now();
    job.lastProgressValue = job.progress ?? 0;
    job.stalledKey = null;
    logInfo('job', 'state', {
      jobId: job.id,
      kind: job.kind,
      optionId: job.optionId ?? null,
      videoId: job.videoId,
      from: previousState ?? null,
      to: job.state,
      progress: Math.round(job.progress ?? 0),
      stage: job.stage ?? null,
      code: job.error?.code ?? null,
    });
  } else if ((job.progress ?? 0) > previousProgress) {
    job.lastProgressAt = Date.now();
    job.lastProgressValue = job.progress ?? 0;
    job.stalledKey = null;
  }

  if (save) scheduleSave();
  if (emit) broadcast(job);
  // Сторож — только у выполняющихся: ждущая задача в очереди может ждать
  // долго, это не «зависание» (T11.1).
  if (RUNNING_STATES.has(job.state)) scheduleStallCheck();
  syncKeepAlive(hasPendingWork());
}

// Сторож зависшей задачи: 25 с без роста прогресса при активном состоянии.
// Это ловит сон service worker, зависший Range-запрос и молчащий пайплайн.
// Задача без контроллера (зомби, T11.4) живёт по своему окну: её снимает
// retireZombie, иначе слот и вся очередь за ней застревают навсегда.
function checkStalled() {
  const now = Date.now();
  for (const job of jobs.values()) {
    if (!RUNNING_STATES.has(job.state)) continue;
    const lastAt = job.lastProgressAt ?? job.createdAt ?? now;
    const silentMs = now - lastAt;
    if (!job.controller) {
      if (silentMs < timings.zombieMs) continue;
      retireZombie(job, silentMs);
      continue;
    }
    if (silentMs < timings.stallMs) continue;
    const key = `${job.state}:${job.stage ?? ''}:${Math.round(job.progress ?? 0)}`;
    if (job.stalledKey === key) continue;
    job.stalledKey = key;
    logWarn('job', 'stalled', {
      jobId: job.id,
      kind: job.kind,
      videoId: job.videoId,
      state: job.state,
      stage: job.stage ?? null,
      progress: Math.round(job.progress ?? 0),
      silentMs: Math.round(silentMs / 1000) * 1000,
      bytes: job.bytes ?? null,
      downloadId: job.downloadId ?? null,
    });
  }
  if (runningCount() > 0) scheduleStallCheck();
}

// Снимает зомби: терминал INTERRUPTED, слот свободен, очередь пошла (T11.4).
// Конвейера у задачи уже нет (его убила выгрузка страницы), поэтому всё, что
// обычно делает finally в runJob, здесь своё: staged-файл, ключи рассылки,
// снимок в storage.session. Из карты задача уходит не сразу — UI ещё
// TERMINAL_KEEP_MS читает терминал через GET_JOBS.
function retireZombie(job, silentMs) {
  logWarn('job', 'zombie', {
    jobId: job.id,
    kind: job.kind,
    videoId: job.videoId,
    state: job.state,
    stage: job.stage ?? null,
    progress: Math.round(job.progress ?? 0),
    silentMs: Math.round(silentMs / 1000) * 1000,
    bytes: job.bytes ?? null,
    downloadId: job.downloadId ?? null,
  });
  updateJob(job, {
    state: 'error',
    progress: 0,
    error: toErrorPayload(
      new BroLoaderError(
        ERROR_CODES.INTERRUPTED,
        `фон перезапустился, задач молчал ${Math.round(silentMs / 1000)} с`,
      ),
    ),
  });
  lastBroadcast.delete(job.id);
  // Blob URL прежней страницы всё равно не живёт после её выгрузки, а
  // опоздавший результат пайплайна уберёт себя сам (handlePipelineDone).
  job.controller = null;
  job.downloadId = null;
  void dropJobStaged(job);
  void flushSave();
  scheduleOffscreenClose();
  setTimeout(() => jobs.delete(job.id), TERMINAL_KEEP_MS);
  pumpQueue();
}

// Причина, по которой вкладка перестала вести задачу (T14.5): закрытие,
// перезагрузка/полная навигация и SPA-переход на другое видео. Пайплайн
// страницы умирает вместе со страницей, поэтому задача не может продолжать
// качать/кодировать — её терминал INTERRUPTED, слот освобождается, очередь
// стартует следующей. Сохранение (saving) не прерываем: downloads API живёт
// в фоне и доводит запись на диск даже после ухода страницы.
const TAB_INTERRUPT_REASON = Object.freeze({
  removed: 'вкладка закрыта',
  reload: 'страница перезагружена',
  navigate: 'вкладка ушла с видео',
});

function interruptJob(job, reason, { pump = true } = {}) {
  if (!LIVE_STATES.has(job.state) || job.state === 'saving') return false;
  const error = toErrorPayload(new BroLoaderError(ERROR_CODES.INTERRUPTED, reason));
  logWarn('job', 'interrupted', {
    jobId: job.id,
    kind: job.kind,
    videoId: job.videoId,
    tabId: job.tabId ?? null,
    state: job.state,
    stage: job.stage ?? null,
    progress: Math.round(job.progress ?? 0),
    reason,
  });

  // Ожидавшая задача ещё не держала слот: убираем её из очереди, как отмену.
  if (isQueued(job)) {
    updateJob(job, { state: 'error', progress: 0, error });
    jobs.delete(job.id);
    void flushSave();
    return true;
  }

  job.interruptError = error;
  updateJob(job, { state: 'error', error });
  // Ждущий PIPELINE_* промис (startPipelineTask) обязан очнуться сразу:
  // иначе runJob остался бы навсегда в await и его finally не убрал бы
  // staged-файл, не освободил слот и не запустил очередь.
  const pending = pendingTasks.get(job.id);
  if (pending) {
    pendingTasks.delete(job.id);
    pending.reject(new BroLoaderError(ERROR_CODES.INTERRUPTED, reason));
  }
  job.controller?.abort();
  if (Number.isInteger(job.tabId)) {
    void sendToTab(job.tabId, MESSAGE.PIPELINE_CANCEL, { jobId: job.id }, { timeoutMs: 3000 }).catch(() => {});
  }
  // У задачи в runJob уборку (staged, blob, flushSave, таймер удаления) и
  // pumpQueue доведёт finally; у resolving/зомби finally нет — убираем здесь.
  if (!job.inFlightRun) {
    job.controller = null;
    job.downloadId = null;
    revokeBlob(job);
    void dropJobStaged(job);
    void flushSave();
    scheduleOffscreenClose();
    setTimeout(() => jobs.delete(job.id), TERMINAL_KEEP_MS);
  }
  // Слот уже свободен (state !== running) — следующая задача стартует сейчас,
  // не дожидаясь асинхронной уборки старой. При пакетном снятии вкладки
  // (handleTabEvent) pump делает вызывающий после обхода всех задач, иначе
  // очередь успела бы поднять задачу с той же уходящей вкладки.
  if (pump) pumpQueue();
  return true;
}

// Метка задачи принадлежит ли вкладке: смена URL допустима, только если это
// тот же медиа-идентификатор сайта (например, YouTube добавил параметр к
// watch-URL). Уход на главную/другое видео или перезагрузка — вкладка ушла.
function changeTouchesJob(job, changeInfo) {
  if (changeInfo?.status === 'loading') return true;
  if (typeof changeInfo?.url !== 'string') return false;
  const site = getSiteForUrl(changeInfo.url);
  if (!site || site.id !== (job.siteId ?? DEFAULT_SITE_ID)) return true;
  return site.parsePage(changeInfo.url) !== job.videoId;
}

async function handleTabEvent(tabId, reason, changeInfo = null) {
  await loadJobs();
  let interrupted = false;
  for (const job of [...jobs.values()]) {
    if (job.tabId !== tabId) continue;
    if (!LIVE_STATES.has(job.state) || job.state === 'saving') continue;
    if (changeInfo && !changeTouchesJob(job, changeInfo)) continue;
    if (interruptJob(job, reason, { pump: false })) interrupted = true;
  }
  if (interrupted) pumpQueue();
}

// Слушатели вкладок (T14.5): onRemoved ловит закрытие, onUpdated — reload
// (status loading) и SPA/полную навигацию (url). Это страховка от потерянного
// pagehide, а также конец queued-задач, привязанных к ушедшей вкладке; если
// pagehide успел отправить PIPELINE_FAILED(CANCELLED), задача уже не running
// и повторно не трогается.
function installTabGuards() {
  if (tabGuardsInstalled || !api?.tabs) return;
  tabGuardsInstalled = true;
  api.tabs.onRemoved?.addListener?.((tabId) => {
    void handleTabEvent(tabId, TAB_INTERRUPT_REASON.removed).catch(() => {});
  });
  api.tabs.onUpdated?.addListener?.((tabId, changeInfo) => {
    if (!changeInfo) return;
    if (changeInfo.status !== 'loading' && typeof changeInfo.url !== 'string') return;
    const reason =
      changeInfo.status === 'loading' ? TAB_INTERRUPT_REASON.reload : TAB_INTERRUPT_REASON.navigate;
    if (changeInfo.status === 'loading' && typeof changeInfo.url !== 'string') {
      void handleTabEvent(tabId, reason).catch(() => {});
      return;
    }
    void handleTabEvent(tabId, reason, changeInfo).catch(() => {});
  });
}

function scheduleStallCheck() {
  if (stallTimer) return;
  stallTimer = setTimeout(() => {
    stallTimer = null;
    checkStalled();
  }, timings.checkMs);
}

function runningCount() {
  return [...jobs.values()].filter((job) => RUNNING_STATES.has(job.state)).length;
}

// Задача «ведётся» этим экземпляром страницы, пока у неё есть живой контроллер.
// Зомби, восстановленный из storage.session после выгрузки страницы (loadJobs),
// контроллера не имеет: вести его некому, и будильник его не спасёт — его
// снимает сторож (retireZombie).
export function isJobDriven(job) {
  return RUNNING_STATES.has(job?.state) && Boolean(job?.controller);
}

function hasDrivenJob() {
  for (const job of jobs.values()) {
    if (isJobDriven(job)) return true;
  }
  return false;
}

// Есть ли работа, ради которой страницу держат живой (T11.4): выполняющаяся
// задача с контроллером ИЛИ непустая очередь. Между задачами очереди
// контроллера ещё нет (pump → резолв плеера → runJob), но выгрузка страницы
// здесь стоила бы ожидающей задачи старта — и зомби, за которым стоит
// очередь, оставалась бы на слоте навсегда. Экспорт — под тест предиката:
// будильник живёт только у Firefox (isFirefox && api.alarms), в Node-harness'е
// syncKeepAlive — no-op, поэтому предикат читают напрямую.
export function hasPendingWork() {
  if (hasDrivenJob()) return true;
  return queuedCount(jobs.values()) > 0;
}

export async function ensureOffscreen() {
  if (isFirefox || !api.offscreen) return;
  if (offscreenPromise) return offscreenPromise;

  offscreenPromise = (async () => {
    try {
      if (typeof api.offscreen.hasDocument === 'function') {
        const exists = await api.offscreen.hasDocument();
        if (exists) return;
      }
      // Offscreen — только хост staged-файла: OPFS и URL.createObjectURL
      // должны жить в контексте расширения (content script видит OPFS страницы,
      // а его blob:-URL не читается downloads в Firefox — ADR-19).
      await api.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['BLOBS'],
        justification: 'Хранение staged-файла и blob-URL для сохранения без блокировки интерфейса',
      });
    } catch (error) {
      // Документ уже создан параллельной задачей.
      if (!/single offscreen/i.test(String(error?.message ?? ''))) {
        throw new BroLoaderError(ERROR_CODES.MUX_FAILED, `offscreen: ${error?.message ?? error}`);
      }
    }
  })().finally(() => {
    offscreenPromise = null;
  });

  return offscreenPromise;
}

function scheduleOffscreenClose() {
  if (isFirefox || !api.offscreen) return;
  clearTimeout(closeTimer);
  closeTimer = setTimeout(async () => {
    // Пока идёт очередь — документ не закрываем (T11.4): следующая задача
    // стартует сразу, а пересоздание документа стоило бы ей первого produce.
    // Проверка повторная: пока ждали таймер, могла закончиться и своя задача.
    if (runningCount() > 0 || queuedCount(jobs.values()) > 0) return;
    try {
      await api.offscreen.closeDocument();
    } catch {
      // документа уже нет
    }
  }, timings.offscreenCloseMs);
}

function waitForTask(jobId, signal) {
  return new Promise((resolve, reject) => {
    const entry = { resolve: null, reject: null };
    const onAbort = () => {
      pendingTasks.delete(jobId);
      reject(abortError());
    };
    entry.resolve = (value) => {
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    entry.reject = (error) => {
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    };
    pendingTasks.set(jobId, entry);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Пайплайн вкладки отвечает сразу ({ started: true }), а прогресс и итог
// приходят отдельными сообщениями PIPELINE_*: так фон не держит долгий
// message-канал, а service worker может уснуть. Ожидание регистрируется
// ДО отправки PIPELINE_RUN: быстрый PIPELINE_FAILED с пустым payload не должен
// обогнать подписку и потеряться.
async function startPipelineTask(job, kind, payload) {
  const signal = job.controller?.signal;
  if (signal?.aborted) throw abortError();
  await ensureOffscreen();
  if (signal?.aborted) throw abortError();
  const waiter = waitForTask(job.id, signal);
  // Страховка от unhandled rejection: при сбое sendToTab промис ожидания
  // отклоняется до того, как до него дойдёт await.
  waiter.catch(() => {});
  try {
    const ack = await sendToTab(
      job.tabId,
      MESSAGE.PIPELINE_RUN,
      { jobId: job.id, kind, payload },
      { timeoutMs: 8000 },
    );
    if (!ack?.started) {
      throw new BroLoaderError(ERROR_CODES.MUX_FAILED, 'вкладка не запустила пайплайн');
    }
    return await waiter;
  } catch (error) {
    const pending = pendingTasks.get(job.id);
    if (pending) {
      pendingTasks.delete(job.id);
      pending.reject(error);
    }
    throw error;
  }
}

function directOptions(job) {
  return {
    signal: job.controller?.signal,
    onProgress: (progress) => {
      const nextProgress = Math.max(job.progress ?? 0, progress);
      updateJob(job, {
        state: stateForProgress(job, nextProgress),
        progress: nextProgress,
      });
    },
  };
}

async function produce(job, kind, payload, direct) {
  // Без вкладки и в Node-харнессах (нет offscreen API) раннеры идут локально:
  // это тестовый/аварийный путь, в реальных Chrome/Firefox работает пайплайн
  // content script. В Firefox background page сам умеет OPFS и blob:-URL, но
  // при живой вкладке всё равно выбирается пайплайн.
  const canUseTab = Number.isInteger(job.tabId) && (isFirefox || Boolean(api?.offscreen));
  if (!canUseTab) {
    return direct(payload, directOptions(job));
  }
  return startPipelineTask(job, kind, payload);
}

function jobFilename(job) {
  // Токены имени (title/videoId/quality/ext) даёт адаптер сайта; шаблон —
  // дефолтный (AGENTS.md §10), настройка шаблона удалена в T3.4.
  return buildFilename(siteFor(job.siteId).filenameTokens(job));
}

// Best-effort удаление staged-файла (T9.6): сбой уходит в журнал и не
// прерывает задачу — файл уже удалён (NotFoundError — не ошибка) или его
// подберёт prune при следующем старте фона. Идемпотентно: повторное
// удаление той же ключи просто не находит файл.
async function dropStaged(key) {
  if (!key) return false;
  try {
    return await removeStagedFile(key);
  } catch (error) {
    logWarn('staging', 'drop_failed', { key, message: String(error?.message ?? error) });
    return false;
  }
}

// Убирает все staged-файлы задачи: финальный (если finish уже был) и
// производные ключи раннеров (payload склейки, fetch/mp3). На pagehide
// фон получает PIPELINE_FAILED раньше, чем раннер успевает отменить
// дескрипторы, поэтому ключи задачи — единственный надёжный ориентир.
async function dropJobStaged(job) {
  const keys = new Set(stagedKeysForJob(job.id));
  if (job.stagingKey) keys.add(job.stagingKey);
  let removed = false;
  for (const key of keys) {
    if (await dropStaged(key)) removed = true;
  }
  job.stagingKey = null;
  return removed;
}

function revokeUrl(url) {
  if (!url) return;
  if (isFirefox || !api?.offscreen) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // уже отозван
    }
  } else {
    // В Chrome blob:-URL создан в offscreen-документе: отзывать его нужно там.
    sendMessageSafe({
      type: MESSAGE.OFFSCREEN_REVOKE,
      payload: { url },
    });
  }
}

function revokeBlob(job) {
  if (!job.blobUrl) return;
  revokeUrl(job.blobUrl);
  job.blobUrl = null;
}

async function retryPlan(job) {
  const site = siteFor(job.siteId);
  const player = await site.resolvePlayer(job.videoId, { force: true, tabId: job.tabId });
  const options = site.buildFormatOptions(player);
  const list = job.kind === 'video' ? options.video : options.audio;
  // Выбранный пункт остаётся тем же: качество не подменяется меньшим при
  // сетевом сбое; если формат исчез после резолва — понятная ошибка.
  const fresh = site.findOption(list, job.optionId);
  if (!fresh) throw new BroLoaderError(ERROR_CODES.NO_FORMATS, 'формат исчез после повтора');
  job.title = player.title;
  return fresh;
}

async function produceOption(job, option) {
  if (job.kind === 'video') {
    if (option.muxed) {
      job.stage = 'fetch';
      return produce(
        job,
        'fetch',
        {
          url: option.video.url,
          contentLength: option.video.contentLength,
          noRange: option.video.noRange === true,
        },
        runFetch,
      );
    }
    job.stage = 'mux';
    return produce(
      job,
      'mux',
      {
        video: {
          url: option.video.url,
          contentLength: option.video.contentLength,
          noRange: option.video.noRange === true,
        },
        audio: {
          url: option.audio.url,
          contentLength: option.audio.contentLength,
          noRange: option.audio.noRange === true,
        },
      },
      runMux,
    );
  }
  job.stage = 'mp3';
  return produce(
    job,
    'mp3',
    {
      audio: {
        url: option.audio.url,
        contentLength: option.audio.contentLength,
        noRange: option.audio.noRange === true,
      },
      bitrateKbps: option.bitrateKbps,
      durationSec: option.durationSec ?? null,
    },
    runMp3,
  );
}

async function runJob(job, option) {
  const controller = new AbortController();
  job.controller = controller;
  job.inFlightRun = true;
  job.stage = 'prepare';
  syncKeepAlive(hasPendingWork());

  logInfo('job', 'run', {
    jobId: job.id,
    kind: job.kind,
    videoId: job.videoId,
    option: optionLog(option),
    tabId: job.tabId,
  });
  updateJob(job, { state: 'downloading', progress: Math.max(1, job.progress ?? 0) });

  try {
    let currentOption = option;
    let output;
    try {
      output = await produceOption(job, currentOption);
    } catch (error) {
      if (controller.signal.aborted || error?.code !== ERROR_CODES.FORBIDDEN
        || job.forbiddenRetried) throw error;
      job.forbiddenRetried = true;
      // Ссылка googlevideo истекла: один force-резолв и продолжение того же
      // выбранного пункта (AGENTS.md §8.3). Сетевой сбой/таймаут сюда не
      // попадает: его уже отыграли повторы чанка, а качество не снижается.
      logWarn('job', 'retry', {
        jobId: job.id,
        kind: job.kind,
        stage: job.stage,
        attempt: 0,
        code: error.code,
        progress: Math.round(job.progress ?? 0),
        option: optionLog(currentOption),
      });
      currentOption = await retryPlan(job);
      logInfo('job', 'retry_plan', { jobId: job.id, option: optionLog(currentOption) });
      updateJob(job, { state: 'downloading', progress: Math.max(1, job.progress ?? 0) });
      output = await produceOption(job, currentOption);
    }

    if (!output?.blobUrl) {
      throw new BroLoaderError(ERROR_CODES.DOWNLOAD_FAILED, 'не удалось подготовить файл');
    }

    job.blobUrl = output.blobUrl;
    // Ключ staged-файла на диске (ADR-18): все три раннера его отдают.
    job.stagingKey = output.key ?? null;
    job.stage = 'saving';
    logInfo('job', 'blob_ready', {
      jobId: job.id,
      kind: job.kind,
      sizeBytes: output.sizeBytes ?? null,
    });
    updateJob(job, { state: 'saving', progress: 96 });

    await saveFile({
      url: output.blobUrl,
      filename: jobFilename(job),
      sizeBytes: output.sizeBytes,
      signal: controller.signal,
      onStarted: (downloadId) => {
        job.downloadId = downloadId;
        scheduleSave();
      },
      onProgress: ({ received, total }) => {
        if (controller.signal.aborted) return;
        const ratio = total > 0 ? Math.min(1, received / total) : 0;
        updateJob(job, { state: 'saving', progress: 96 + 3 * ratio });
      },
    });

    updateJob(job, { state: 'done', progress: 100 });
  } catch (error) {
    if (job.interruptError) {
      // Терминал INTERRUPTED уже выставлен обработчиком вкладки (T14.5):
      // отмена контроллера/сетевой сбой не должны перезаписать причину.
    } else if (controller.signal.aborted || error?.code === ERROR_CODES.CANCELLED) {
      logInfo('job', 'cancelled', { jobId: job.id, kind: job.kind, stage: job.stage });
      updateJob(job, { state: 'cancelled', progress: 0, error: null });
    } else {
      logErrorFrom('job', 'error', error, {
        jobId: job.id,
        kind: job.kind,
        videoId: job.videoId,
        optionId: job.optionId,
        stage: job.stage ?? null,
        progress: Math.round(job.progress ?? 0),
        bytes: job.bytes ?? null,
      });
      updateJob(job, { state: 'error', error: toErrorPayload(error) });
    }
  } finally {
    job.inFlightRun = false;
    pendingTasks.delete(job.id);
    lastBroadcast.delete(job.id);
    revokeBlob(job);
    // Staged-файл больше не нужен на любом исходе (done/error/cancelled):
    // сохранение уже завершено или отменено (T9.6). Отменённая через
    // cancelJob ключи удалена — removeStagedFile её просто не найдёт.
    await dropJobStaged(job);
    job.controller = null;
    job.downloadId = null;
    void flushSave();
    scheduleOffscreenClose();
    // Слот освободился: стартует следующая задача очереди (T11.1).
    pumpQueue();
    setTimeout(() => {
      jobs.delete(job.id);
    }, TERMINAL_KEEP_MS);
  }
}

// Запуск следующей задачи из очереди (T11.1). Вызывается после каждого
// терминала активной задачи (runJob/cancel/offscreen-ветки) и при
// восстановлении очереди после сна service worker. Слот занимается
// синхронно (state → 'resolving' до первого await), иначе два pump-вызова
// могли бы стартовать две задачи. Зомби — восстановленная running-задача
// без контроллера — слот занимает тоже; его снимает сторож (retireZombie)
// и зовёт pump заново, здесь разбирать его не нужно.
function pumpQueue() {
  if (runningCount() >= MAX_RUNNING_JOBS) return;
  const next = nextQueued(jobs.values());
  if (!next) return;
  updateJob(next, { state: 'resolving' });
  void startQueued(next);
}

// Ожидавшая задача стартует со свежим плеером: ссылки за время ожидания
// могли истечь, формат — исчезнуть или вырасти сверх лимита. Ошибка этой
// задачи не блокирует очередь: она уходит в терминальный error, а pump
// продолжается со следующей.
async function startQueued(job) {
  const site = siteFor(job.siteId);
  try {
    const player = await site.resolvePlayer(job.videoId, { force: true, tabId: job.tabId });
    // Отмена/уход вкладки могли придти во время резолва: задача уже не живая.
    if (jobs.get(job.id) !== job || !RUNNING_STATES.has(job.state)) return;
    const options = site.buildFormatOptions(player);
    const list = job.kind === 'video' ? options.video : options.audio;
    const option = site.findOption(list, job.optionId);
    if (!option) throw new BroLoaderError(ERROR_CODES.NO_FORMATS, 'формат исчез из списка');
    job.title = player.title;
    job.bytes = option.sizeBytes;
    // Лимиты повторяются (T10.1/T10.2): за время ожидания player мог
    // поменяться, а список в UI — устареть.
    if (site.isTooBig(option.sizeBytes, job.kind)) {
      const limitBytes = job.kind === 'audio' ? MAX_AUDIO_BYTES : MAX_VIDEO_BYTES;
      throw new BroLoaderError(ERROR_CODES.TOO_BIG, `файл больше ${formatDataSize(limitBytes)}`);
    }
    if (job.kind === 'audio' && site.isMp3TooLong(option.durationSec)) {
      throw new BroLoaderError(ERROR_CODES.TOO_LONG, 'длительность больше лимита MP3');
    }
    if (job.kind === 'video' && !option.muxed && (!option.video?.url || !option.audio?.url)) {
      throw new BroLoaderError(ERROR_CODES.NO_FORMATS, 'нет пары потоков для склейки');
    }
    if (job.kind === 'audio' && !option.audio?.url) {
      throw new BroLoaderError(ERROR_CODES.NO_AUDIO, 'в видео нет звука');
    }
    logInfo('job', 'queued_start', {
      jobId: job.id,
      kind: job.kind,
      videoId: job.videoId,
      option: optionLog(option),
    });
    await runJob(job, option);
  } catch (error) {
    // Задача могла быть отменена или прервана уходом вкладки во время
    // резолва: её терминал уже выставлен, ошибку резолва не накатываем.
    if (jobs.get(job.id) === job && RUNNING_STATES.has(job.state)) {
      logErrorFrom('job', 'error', error, {
        jobId: job.id,
        kind: job.kind,
        videoId: job.videoId,
        optionId: job.optionId,
        stage: job.stage ?? null,
        bytes: job.bytes ?? null,
        via: 'queue',
      });
      updateJob(job, { state: 'error', error: toErrorPayload(error) });
    }
  } finally {
    pumpQueue();
  }
}

/**
 * @param {{ siteId?: string, videoId: string, kind: 'video'|'audio', id: string, tabId?: number|null }} request
 */
export async function startJob({ videoId, kind, id, tabId = null, siteId = DEFAULT_SITE_ID }) {
  // Адаптер сайта нужен до создания задачи: неизвестный siteId отклоняется
  // сразу, а не после resolvePlayer.
  const site = siteFor(siteId);
  await loadJobs();
  if (kind !== 'video' && kind !== 'audio') {
    logWarn('job', 'reject', { videoId, kind, id, code: ERROR_CODES.UNKNOWN });
    throw new BroLoaderError(ERROR_CODES.UNKNOWN, `неизвестный тип: ${kind}`);
  }
  for (const job of jobs.values()) {
    // Занят и выполняющийся, и ожидающий: повторный выбор того же пункта
    // того же контрола отклоняется, пока задача жива (T11.1).
    if (LIVE_STATES.has(job.state) && job.videoId === videoId && job.kind === kind) {
      logWarn('job', 'reject', { videoId, kind, id, code: ERROR_CODES.BUSY, busyJobId: job.id });
      throw new BroLoaderError(ERROR_CODES.BUSY, 'этот контрол уже занят задачей');
    }
  }
  // Слот загрузки один (T11.1): пока выполняется задача, новая встаёт в
  // очередь; хвост ограничен MAX_QUEUED_JOBS, дальше — отказ TOO_MANY_JOBS.
  // Считаем по всем задачам, а не только по тому же видео: контролы разных
  // видео и вкладки не должны образовывать бесконечную очередь (AGENTS.md §6.2).
  if (runningCount() >= MAX_RUNNING_JOBS && !canEnqueue(jobs.values())) {
    const queued = queuedCount(jobs.values());
    logWarn('job', 'reject', {
      videoId,
      kind,
      id,
      code: ERROR_CODES.TOO_MANY_JOBS,
      running: runningCount(),
      queued,
    });
    throw new BroLoaderError(
      ERROR_CODES.TOO_MANY_JOBS,
      `очередь полна: выполняется ${runningCount()}, в очереди ${queued}`,
    );
  }

  let player;
  try {
    player = await site.resolvePlayer(videoId, { tabId });
  } catch (error) {
    logErrorFrom('job', 'resolve_error', error, { videoId, kind, id, tabId });
    throw error;
  }
  const options = site.buildFormatOptions(player);
  const list = kind === 'video' ? options.video : options.audio;
  const option = site.findOption(list, id);
  if (!option) {
    logWarn('job', 'reject', { videoId, kind, id, code: ERROR_CODES.NO_FORMATS });
    throw new BroLoaderError(ERROR_CODES.NO_FORMATS, `нет пункта ${id}`);
  }
  // Лимит по типу файла (T15.1): видео — 2,5 ГиБ, аудио — 1,5 ГиБ. Сообщение и
  // журнал содержат актуальный лимит; UI показывает текст по коду и типу
  // файла (errorTooBigVideo/errorTooBigAudio, T10.2).
  if (site.isTooBig(option.sizeBytes, kind)) {
    const limitBytes = kind === 'audio' ? MAX_AUDIO_BYTES : MAX_VIDEO_BYTES;
    logWarn('job', 'reject', { videoId, kind, id, code: ERROR_CODES.TOO_BIG, sizeBytes: option.sizeBytes, limitBytes });
    throw new BroLoaderError(ERROR_CODES.TOO_BIG, `файл больше ${formatDataSize(limitBytes)}`);
  }
  // Защита, хотя список уже помечает сверхлимитные пункты: сюда можно
  // попасть из popup или по устаревшему списку (разбор лога 10.12, пункт 6).
  if (kind === 'audio' && site.isMp3TooLong(option.durationSec)) {
    logWarn('job', 'reject', { videoId, kind, id, code: ERROR_CODES.TOO_LONG, durationSec: option.durationSec });
    throw new BroLoaderError(ERROR_CODES.TOO_LONG, 'длительность больше лимита MP3');
  }
  if (kind === 'video' && !option.muxed && (!option.video?.url || !option.audio?.url)) {
    logWarn('job', 'reject', { videoId, kind, id, code: ERROR_CODES.NO_FORMATS, reason: 'no-mux-pair' });
    throw new BroLoaderError(ERROR_CODES.NO_FORMATS, 'нет пары потоков для склейки');
  }
  if (kind === 'audio' && !option.audio?.url) {
    logWarn('job', 'reject', { videoId, kind, id, code: ERROR_CODES.NO_AUDIO });
    throw new BroLoaderError(ERROR_CODES.NO_AUDIO, 'в видео нет звука');
  }

  sequence += 1;
  // Слот перепроверяем после resolvePlayer (там await): два быстрых клика
  // не должны оба увидеть пустой слот и запустить параллельную загрузку;
  // хвост очереди мог заполниться пока ждали страницу.
  const immediate = runningCount() < MAX_RUNNING_JOBS;
  if (!immediate && !canEnqueue(jobs.values())) {
    logWarn('job', 'reject', {
      videoId,
      kind,
      id,
      code: ERROR_CODES.TOO_MANY_JOBS,
      queued: queuedCount(jobs.values()),
    });
    throw new BroLoaderError(ERROR_CODES.TOO_MANY_JOBS, 'очередь полна');
  }
  const job = {
    id: `job-${Date.now()}-${sequence}`,
    siteId,
    videoId,
    title: player.title,
    kind,
    optionId: option.id,
    label: option.label,
    state: immediate ? 'resolving' : QUEUED_STATE,
    progress: 0,
    bytes: option.sizeBytes,
    createdAt: Date.now(),
    sequence,
    tabId: Number.isInteger(tabId) ? tabId : null,
    controller: null,
    downloadId: null,
    blobUrl: null,
    stagingKey: null,
    stage: 'prepare',
    lastProgressAt: Date.now(),
    lastProgressValue: 0,
    stalledKey: null,
    inFlightRun: false,
    interruptError: null,
  };
  logInfo('job', 'start', {
    jobId: job.id,
    videoId,
    kind,
    optionId: option.id,
    label: option.label,
    sizeBytes: option.sizeBytes,
    tabId: job.tabId,
    client: player.client,
    state: job.state,
    queued: job.state === QUEUED_STATE ? queuedCount(jobs.values()) : null,
    option: optionLog(option),
  });
  jobs.set(job.id, job);
  scheduleSave();

  if (job.state === QUEUED_STATE) {
    // Слот занят: задача ждёт своей очереди. UI узнаёт о ней из ответа
    // START_JOB (state) и из GET_JOBS; порядок старта — FIFO (queue.js).
    logInfo('job', 'queued', {
      jobId: job.id,
      videoId,
      kind,
      optionId: option.id,
      queued: queuedCount(jobs.values()),
    });
    return { jobId: job.id, bytes: option.sizeBytes, state: QUEUED_STATE };
  }
  scheduleStallCheck();

  // Даём ответу START_JOB уйти в content script раньше первого прогресса.
  setTimeout(() => {
    void runJob(job, option);
  }, 0);

  return { jobId: job.id, bytes: option.sizeBytes, state: job.state };
}

export async function resolveFormats(videoId, tabId = null, siteId = DEFAULT_SITE_ID) {
  const site = siteFor(siteId);
  logInfo('formats', 'request', { videoId, tabId, siteId: siteId ?? DEFAULT_SITE_ID });
  try {
    const player = await site.resolvePlayer(videoId, { tabId });
    const options = site.buildFormatOptions(player);
    logInfo('formats', 'options', {
      videoId,
      siteId: siteId ?? DEFAULT_SITE_ID,
      client: player.client,
      durationMs: player.durationMs,
      player: site.describeFormats(player),
      video: options.video.map(optionLog),
      audio: options.audio.map(optionLog),
    });
    return {
      title: player.title,
      durationMs: player.durationMs,
      video: site.publicOptions(options.video),
      audio: site.publicOptions(options.audio),
    };
  } catch (error) {
    logErrorFrom('formats', 'error', error, { videoId, tabId });
    throw error;
  }
}

export async function getJobs(videoId, siteId = DEFAULT_SITE_ID) {
  await loadJobs();
  return [...jobs.values()]
    .filter(
      (job) =>
        (job.siteId ?? DEFAULT_SITE_ID) === (siteId ?? DEFAULT_SITE_ID) &&
        job.videoId === videoId &&
        // Ожидающие задачи доезжают до UI вместе с выполняющимися (T11.1).
        LIVE_STATES.has(job.state),
    )
    .map((job) => ({
      jobId: job.id,
      kind: job.kind,
      optionId: job.optionId,
      label: job.label,
      state: job.state,
      progress: Math.round(job.progress ?? 0),
      bytes: job.bytes ?? 0,
    }));
}

export async function cancelJob(jobId) {
  await loadJobs();
  const job = jobs.get(jobId);
  if (!job) return { cancelled: false };

  // Отмена ожидающей задачи (T11.1): убираем её из очереди, активную не
  // трогаем. Слот не освобождается, поэтому pump не нужен — следующая
  // стартует после терминала текущей активной.
  if (isQueued(job)) {
    logInfo('job', 'queued_cancel', { jobId: job.id, kind: job.kind, videoId: job.videoId });
    updateJob(job, { state: 'cancelled', progress: 0, error: null });
    jobs.delete(jobId);
    void flushSave();
    return { cancelled: true };
  }

  const pending = pendingTasks.get(jobId);
  if (pending) {
    pendingTasks.delete(jobId);
    pending.reject(abortError());
  }
  job.controller?.abort();
  // Отмена в окне сохранения: staged-файл уже готов (ключ на месте), но
  // скачивание отменяется — убираем файл до/вместе с downloads.cancel
  // (T9.6). Тот же файл finally задачи попробует удалить снова — идемпотентно.
  await dropJobStaged(job);
  if (job.downloadId) await cancelDownload(job.downloadId);
  if (Number.isInteger(job.tabId)) {
    // Пайплайн живёт в content script вкладки: без адресной отмены он
    // продолжил бы качать/кодировать впустую, а его STAGED_* заняли бы мост.
    void sendToTab(job.tabId, MESSAGE.PIPELINE_CANCEL, { jobId }, { timeoutMs: 3000 }).catch(() => {});
  }
  updateJob(job, { state: 'cancelled', progress: 0, error: null });
  jobs.delete(jobId);
  void flushSave();
  // Обычно слот освобождает finally задачи (runJob) — но у зомби его нет:
  // отмена здесь единственная точка, где он освобождается (T11.1).
  pumpQueue();
  return { cancelled: true };
}

export async function handlePipelineProgress(payload) {
  await loadJobs();
  const job = jobs.get(payload?.jobId);
  if (!job) return { ignored: true };
  // Опоздавший прогресс зомби, снятого сторожем (T11.4): задача уже в
  // терминале, оживлять её нельзя — progress вернулся бы в storage.session.
  if (!RUNNING_STATES.has(job.state)) return { ignored: true };
  if (Number.isFinite(payload.progress)) {
    const nextProgress = Math.max(job.progress ?? 0, payload.progress);
    updateJob(job, {
      state: stateForProgress(job, nextProgress),
      progress: nextProgress,
    });
  }
  return { updated: true };
}

export async function handlePipelineDone(payload) {
  const pending = pendingTasks.get(payload?.jobId);
  if (pending) {
    pendingTasks.delete(payload.jobId);
    pending.resolve({
      blobUrl: payload.blobUrl,
      sizeBytes: payload.sizeBytes,
      key: payload.key ?? null,
    });
    return { delivered: true };
  }

  // Service worker перезапустился: задача ещё жива, но ждать её больше некому.
  // Файл уже готов, поэтому можно сразу сохранить его по данным из storage.
  await loadJobs();
  const job = jobs.get(payload?.jobId);
  // Живая задача — выполняющаяся (resume) либо терминальная/ожидающая: последним
  // файл некому достаться — отозываем и удаляем (queued в offscreen не работал,
  // так что это устаревшее сообщение прежнего экземпляра).
  if (!job || !payload?.blobUrl || !LIVE_STATES.has(job.state)) {
    revokeUrl(payload?.blobUrl);
    // Файл некому принять (задачи нет в памяти — SW спал или её отменили):
    // удаляем по ключу из payload и производным ключам задачи, иначе он
    // переживёт всех (T9.6).
    await dropStaged(payload?.key);
    if (payload?.jobId) {
      for (const key of stagedKeysForJob(payload.jobId)) await dropStaged(key);
    }
    return { ignored: true };
  }
  job.blobUrl = payload.blobUrl;
  job.stagingKey = payload.key ?? null;
  const controller = new AbortController();
  job.controller = controller;
  logInfo('job', 'pipeline_resume', {
    jobId: job.id,
    kind: job.kind,
    stage: job.stage ?? null,
    sizeBytes: payload.sizeBytes ?? null,
  });
  job.stage = 'saving';
  updateJob(job, { state: 'saving', progress: 96 });
  try {
    await saveFile({
      url: payload.blobUrl,
      filename: jobFilename(job),
      signal: controller.signal,
      onStarted: (downloadId) => {
        job.downloadId = downloadId;
        scheduleSave();
      },
      onProgress: ({ received, total }) => {
        const ratio = total > 0 ? Math.min(1, received / total) : 0;
        updateJob(job, { state: 'saving', progress: 96 + 3 * ratio });
      },
    });
    updateJob(job, { state: 'done', progress: 100 });
  } catch (error) {
    logErrorFrom('job', 'error', error, {
      jobId: job.id,
      kind: job.kind,
      videoId: job.videoId,
      optionId: job.optionId,
      stage: job.stage ?? null,
      progress: Math.round(job.progress ?? 0),
      resumed: true,
    });
    updateJob(job, { state: 'error', error: toErrorPayload(error) });
  } finally {
    revokeBlob(job);
    // Восстановление после сна SW доведено до терминального состояния —
    // staged-файл больше не нужен (T9.6).
    await dropJobStaged(job);
    job.controller = null;
    job.downloadId = null;
    void flushSave();
    scheduleOffscreenClose();
    // Слот освободился: стартует следующая задача очереди (T11.1).
    pumpQueue();
  }
  return { resumed: true };
}

export async function handlePipelineFailed(payload) {
  const error = fromErrorPayload(payload?.error);
  const pending = pendingTasks.get(payload?.jobId);
  if (pending) {
    pendingTasks.delete(payload.jobId);
    pending.reject(error);
    return { delivered: true };
  }
  await loadJobs();
  const job = jobs.get(payload?.jobId);
  // Провал опоздал до терминала этой страницы (зомби снят сторожем, отмена,
  // очередь) — состояние не трогаем (T11.4).
  if (job && RUNNING_STATES.has(job.state)) {
    // После сна SW pendingTasks пуст: провал приходит напрямую сюда, поэтому
    // FORBIDDEN здесь тоже обязан дать один force-резолв и повторить тот же
    // формат (AGENTS.md §8.3), как в runJob. Иначе 403 после пробуждения
    // фона валил бы задачу, хотя до сна она шла нормально.
    if (error?.code === ERROR_CODES.FORBIDDEN && !job.forbiddenRetried) {
      void retryPipelineForbidden(job, error);
      return { retried: true };
    }
    logErrorFrom('job', 'error', error, {
      jobId: job.id,
      kind: job.kind,
      videoId: job.videoId,
      optionId: job.optionId,
      stage: job.stage ?? null,
      progress: Math.round(job.progress ?? 0),
      via: 'pipeline',
    });
    updateJob(job, { state: 'error', error: toErrorPayload(error) });
    // Терминал в памяти этого экземпляра (runJob его не доигрывает):
    // убираем временные файлы/URL, слот освободился — стартуем следующую
    // задачу очереди (T11.1).
    revokeBlob(job);
    job.controller = null;
    job.downloadId = null;
    await dropJobStaged(job);
    void flushSave();
    scheduleOffscreenClose();
    pumpQueue();
    return { ignored: false };
  }
  return { ignored: true };
}

// Продолжение задачи после FORBIDDEN, пришедшего уже после сна SW: старый
// промис runJob потерян вместе с pendingTasks, поэтому свежий плеер и запуск
// раннера делает этот восстановленный путь. Ошибка повтора терминальна и
// чистит временные файлы/URL так же, как handlePipelineFailed.
async function retryPipelineForbidden(job, error) {
  job.forbiddenRetried = true;
  job.controller = new AbortController();
  logWarn('job', 'retry', {
    jobId: job.id,
    kind: job.kind,
    stage: job.stage,
    attempt: 0,
    code: error.code,
    progress: Math.round(job.progress ?? 0),
    option: { id: job.optionId, label: job.label },
  });
  try {
    const option = await retryPlan(job);
    if (jobs.get(job.id) !== job || !RUNNING_STATES.has(job.state)) return;
    logInfo('job', 'retry_plan', { jobId: job.id, option: optionLog(option) });
    await dropJobStaged(job);
    if (jobs.get(job.id) !== job || !RUNNING_STATES.has(job.state)) return;
    updateJob(job, { state: 'downloading', progress: Math.max(1, job.progress ?? 0) });
    await runJob(job, option);
  } catch (retryError) {
    if (jobs.get(job.id) !== job || !RUNNING_STATES.has(job.state)) return;
    logErrorFrom('job', 'error', retryError, {
      jobId: job.id,
      kind: job.kind,
      videoId: job.videoId,
      optionId: job.optionId,
      stage: job.stage ?? null,
      progress: Math.round(job.progress ?? 0),
      via: 'pipeline',
    });
    updateJob(job, { state: 'error', error: toErrorPayload(retryError) });
    revokeBlob(job);
    job.controller = null;
    job.downloadId = null;
    await dropJobStaged(job);
    void flushSave();
    scheduleOffscreenClose();
    setTimeout(() => jobs.delete(job.id), TERMINAL_KEEP_MS);
    pumpQueue();
  }
}

// Совместимость со старыми именами обработчиков (юнит-тесты T9.6/T11.4
// и внешние вызывающие): семантика та же — прогресс/итог/провал пайплайна.
export const handleOffscreenProgress = handlePipelineProgress;
export const handleOffscreenDone = handlePipelineDone;
export const handleOffscreenFailed = handlePipelineFailed;

/** Сколько задач выполняется сейчас (без очереди) — для записи bg.suspend. */
export function activeJobCount() {
  return runningCount();
}

// Пульс будильника keep-alive. На живой странице — перепроверка (дёшево:
// loadJobs мемоизирован, syncKeepAlive идемпотентен). Будильник держится,
// пока есть работа — ведомая задача ИЛИ непустая очередь (T11.4): между
// задачами очереди контроллера ещё нет, и гаснуть здесь значило бы выгрузить
// страницу ровно в момент, когда очередь просит слот. После пробуждения
// выгруженной страницы задачи в очереди — зомби (контроллер null): будильник
// снимается безусловно, даже если этот экземпляр его не ставил (он пережил
// выгрузку прежнего экземпляра), чтобы страница не просыпалась вечно.
export async function keepAliveTick() {
  await loadJobs();
  // Тик — единственный периодический повод перепроверить очередь: если
  // pump не сработал (сон между слотом и запуском), тик поднимет задачу.
  pumpQueue();
  if (hasPendingWork()) {
    syncKeepAlive(true);
    return;
  }
  clearKeepAlive();
  syncKeepAlive(false);
}

// Слушатели вкладок ставятся при загрузке фона (T14.5): onRemoved/onUpdated
// будят service worker/event page и снимают задачу, чья страница ушла.
installTabGuards();
