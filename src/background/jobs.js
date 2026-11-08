// Очередь задач: состояние в storage.session, прогресс в content script.
// Сама работа идёт в offscreen (Chrome) или background page (Firefox).
import { MAX_FILE_BYTES, MESSAGE, STORAGE_KEYS } from '../shared/constants.js';
import { BroLoaderError, ERROR_CODES, fromErrorPayload, toErrorPayload } from '../shared/errors.js';
import { buildFilename } from '../shared/filename.js';
import { broadcastToTabs, sendToBackground } from '../shared/messaging.js';
import { api, isFirefox } from '../shared/platform.js';
import { cancelDownload, saveFile } from './download.js';
import { runMp3 } from './mp3.js';
import { runFetch, runMux } from './mux.js';
import { buildFormatOptions, findOption, isTooBig, publicOptions } from './picker.js';
import { resolvePlayer } from './youtube-api.js';

const ACTIVE_STATES = new Set(['resolving', 'downloading', 'processing', 'saving']);

const jobs = new Map();
const pendingTasks = new Map();
const lastBroadcast = new Map();
const PROGRESS_BROADCAST_MS = 250;
let loadPromise = null;
let saveTimer = null;
let closeTimer = null;
let offscreenPromise = null;
let sequence = 0;

function abortError() {
  return new BroLoaderError(ERROR_CODES.CANCELLED, 'загрузка отменена');
}

const sessionGet = api.storage?.session
  ? (defaults) => api.storage.session.get(defaults)
  : null;
const sessionSet = api.storage?.session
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
  return {
    id: job.id,
    videoId: job.videoId,
    kind: job.kind,
    optionId: job.optionId,
    label: job.label,
    state: job.state,
    progress: job.progress,
    bytes: job.bytes,
    error: job.error ?? null,
    createdAt: job.createdAt,
    downloadId: job.downloadId ?? null,
    blobUrl: job.blobUrl ?? null,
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
  // а смена состояния (done/error/cancelled) уходит всегда.
  const now = Date.now();
  const throttled = job.state === 'downloading' || job.state === 'saving';
  if (throttled && now - (lastBroadcast.get(job.id) ?? 0) < PROGRESS_BROADCAST_MS) return;
  lastBroadcast.set(job.id, now);

  void broadcastToTabs({ type: MESSAGE.JOB_PROGRESS, payload });
  // Попап тоже слушает прогресс, а он не вкладка YouTube.
  sendMessageSafe({ type: MESSAGE.JOB_PROGRESS, payload });
}

function scheduleSave() {
  if (!sessionSet || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const active = [...jobs.values()].filter((job) => ACTIVE_STATES.has(job.state));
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
  const active = [...jobs.values()].filter((job) => ACTIVE_STATES.has(job.state));
  await patchSession({ [STORAGE_KEYS.JOBS]: active.map(snapshot) });
}

async function loadJobs() {
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    if (!sessionGet) return;
    try {
      const stored = await sessionGet({ [STORAGE_KEYS.JOBS]: [] });
      for (const raw of stored?.[STORAGE_KEYS.JOBS] ?? []) {
        if (!raw?.id || !ACTIVE_STATES.has(raw.state)) continue;
        jobs.set(raw.id, { ...raw, controller: null });
      }
    } catch {
      // пустое хранилище — нормальный старт
    }
  })();
  return loadPromise;
}

function updateJob(job, patch, { save = true, emit = true } = {}) {
  Object.assign(job, patch);
  if (job.state === 'done') job.progress = 100;
  if (save) scheduleSave();
  if (emit) broadcast(job);
}

function activeCount() {
  return [...jobs.values()].filter((job) => ACTIVE_STATES.has(job.state)).length;
}

async function ensureOffscreen() {
  if (isFirefox || !api.offscreen) return;
  if (offscreenPromise) return offscreenPromise;

  offscreenPromise = (async () => {
    try {
      if (typeof api.offscreen.hasDocument === 'function') {
        const exists = await api.offscreen.hasDocument();
        if (exists) return;
      }
      await api.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['WORKERS', 'BLOBS'],
        justification: 'Склейка MP4 и кодирование MP3 без блокировки интерфейса',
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
    if (activeCount() > 0) return;
    try {
      await api.offscreen.closeDocument();
    } catch {
      // документа уже нет
    }
  }, 10000);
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

// Offscreen отвечает сразу, а результат приходит отдельным сообщением:
// так service worker не держит долгий message-канал и может уснуть.
async function startOffscreen(type, payload, job) {
  await ensureOffscreen();
  const ack = await sendToBackground(type, payload, { timeoutMs: 8000 });
  if (!ack?.started) {
    throw new BroLoaderError(ERROR_CODES.MUX_FAILED, 'offscreen не запустил задачу');
  }
  return waitForTask(job.id, job.controller?.signal);
}

function directOptions(job) {
  return {
    signal: job.controller?.signal,
    onProgress: (progress) => {
      updateJob(job, {
        state: job.state === 'saving' ? 'saving' : 'downloading',
        progress: Math.max(job.progress ?? 0, progress),
      });
    },
  };
}

async function produce(job, type, payload, direct) {
  if (isFirefox || !api.offscreen) {
    return direct(payload, directOptions(job));
  }
  return startOffscreen(type, payload, job);
}

function jobFilename(player, option) {
  const isAudio = option.kind === 'audio';
  return buildFilename({
    title: player.title,
    videoId: player.videoId,
    quality: isAudio ? `MP3 ${option.bitrateKbps}` : option.label,
    ext: isAudio ? 'mp3' : 'mp4',
  });
}

function revokeBlob(job) {
  if (!job.blobUrl) return;
  if (isFirefox || !api.offscreen) {
    try {
      URL.revokeObjectURL(job.blobUrl);
    } catch {
      // уже отозван
    }
  } else {
    sendMessageSafe({
      type: MESSAGE.OFFSCREEN_REVOKE,
      payload: { url: job.blobUrl },
    });
  }
  job.blobUrl = null;
}

async function retryPlan(job, option) {
  const player = await resolvePlayer(job.videoId, { force: true });
  const options = buildFormatOptions(player);
  const list = job.kind === 'video' ? options.video : options.audio;
  const fresh = findOption(list, job.optionId);
  if (!fresh) throw new BroLoaderError(ERROR_CODES.NO_FORMATS, 'формат исчез после повтора');
  return { player, option: fresh };
}

async function runJob(job, player, option) {
  const controller = new AbortController();
  job.controller = controller;

  updateJob(job, { state: 'downloading', progress: Math.max(1, job.progress ?? 0) });

  try {
    let currentPlayer = player;
    let currentOption = option;
    let output = null;

    for (let attempt = 0; attempt < 2 && !output; attempt += 1) {
      try {
        if (job.kind === 'video') {
          if (currentOption.muxed) {
            output = await produce(
              job,
              MESSAGE.OFFSCREEN_FETCH,
              {
                jobId: job.id,
                url: currentOption.video.url,
                contentLength: currentOption.video.contentLength,
              },
              runFetch,
            );
          } else {
            output = await produce(
              job,
              MESSAGE.OFFSCREEN_MUX,
              {
                jobId: job.id,
                video: {
                  url: currentOption.video.url,
                  contentLength: currentOption.video.contentLength,
                },
                audio: {
                  url: currentOption.audio.url,
                  contentLength: currentOption.audio.contentLength,
                },
              },
              runMux,
            );
          }
        } else {
          output = await produce(
            job,
            MESSAGE.OFFSCREEN_MP3,
            {
              jobId: job.id,
              audio: {
                url: currentOption.audio.url,
                contentLength: currentOption.audio.contentLength,
              },
              bitrateKbps: currentOption.bitrateKbps,
            },
            runMp3,
          );
        }
      } catch (error) {
        const retryable = error?.code === ERROR_CODES.FORBIDDEN;
        if (!retryable || attempt > 0 || controller.signal.aborted) throw error;
        // Ссылка googlevideo истекла: один повторный резолв (AGENTS.md §8.3).
        const fresh = await retryPlan(job, currentOption);
        currentPlayer = fresh.player;
        currentOption = fresh.option;
        updateJob(job, { state: 'downloading', progress: Math.max(1, job.progress ?? 0) });
      }
    }

    if (!output?.blobUrl) {
      throw new BroLoaderError(ERROR_CODES.DOWNLOAD_FAILED, 'не удалось подготовить файл');
    }

    job.blobUrl = output.blobUrl;
    updateJob(job, { state: 'saving', progress: 96 });

    await saveFile({
      url: output.blobUrl,
      filename: jobFilename(currentPlayer, currentOption),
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
    if (controller.signal.aborted || error?.code === ERROR_CODES.CANCELLED) {
      updateJob(job, { state: 'cancelled', progress: 0, error: null });
    } else {
      updateJob(job, { state: 'error', error: toErrorPayload(error) });
    }
  } finally {
    pendingTasks.delete(job.id);
    lastBroadcast.delete(job.id);
    revokeBlob(job);
    job.controller = null;
    job.downloadId = null;
    void flushSave();
    scheduleOffscreenClose();
    setTimeout(() => {
      jobs.delete(job.id);
    }, 5000);
  }
}

/**
 * @param {{ videoId: string, kind: 'video'|'audio', id: string }} request
 */
export async function startJob({ videoId, kind, id }) {
  await loadJobs();
  if (kind !== 'video' && kind !== 'audio') {
    throw new BroLoaderError(ERROR_CODES.UNKNOWN, `неизвестный тип: ${kind}`);
  }
  for (const job of jobs.values()) {
    if (ACTIVE_STATES.has(job.state) && job.videoId === videoId && job.kind === kind) {
      throw new BroLoaderError(ERROR_CODES.BUSY, 'этот контрол уже занят загрузкой');
    }
  }

  const player = await resolvePlayer(videoId);
  const options = buildFormatOptions(player);
  const list = kind === 'video' ? options.video : options.audio;
  const option = findOption(list, id);
  if (!option) throw new BroLoaderError(ERROR_CODES.NO_FORMATS, `нет пункта ${id}`);
  if (isTooBig(option.sizeBytes)) throw new BroLoaderError(ERROR_CODES.TOO_BIG, 'файл больше 600 МБ');
  if (kind === 'video' && !option.muxed && (!option.video?.url || !option.audio?.url)) {
    throw new BroLoaderError(ERROR_CODES.NO_FORMATS, 'нет пары потоков для склейки');
  }
  if (kind === 'audio' && !option.audio?.url) {
    throw new BroLoaderError(ERROR_CODES.NO_AUDIO, 'в видео нет звука');
  }

  sequence += 1;
  const job = {
    id: `job-${Date.now()}-${sequence}`,
    videoId,
    kind,
    optionId: option.id,
    label: option.label,
    state: 'resolving',
    progress: 0,
    bytes: option.sizeBytes,
    createdAt: Date.now(),
    controller: null,
    downloadId: null,
    blobUrl: null,
  };
  jobs.set(job.id, job);
  scheduleSave();

  // Даём ответу START_JOB уйти в content script раньше первого прогресса.
  setTimeout(() => {
    void runJob(job, player, option);
  }, 0);

  return { jobId: job.id, bytes: option.sizeBytes };
}

export async function resolveFormats(videoId) {
  const player = await resolvePlayer(videoId);
  const options = buildFormatOptions(player);
  return {
    title: player.title,
    durationMs: player.durationMs,
    video: publicOptions(options.video),
    audio: publicOptions(options.audio),
  };
}

export async function getJobs(videoId) {
  await loadJobs();
  return [...jobs.values()]
    .filter((job) => job.videoId === videoId && ACTIVE_STATES.has(job.state))
    .map((job) => ({
      jobId: job.id,
      kind: job.kind,
      state: job.state,
      progress: Math.round(job.progress ?? 0),
      bytes: job.bytes ?? 0,
    }));
}

export async function cancelJob(jobId) {
  await loadJobs();
  const job = jobs.get(jobId);
  if (!job) return { cancelled: false };

  const pending = pendingTasks.get(jobId);
  if (pending) {
    pendingTasks.delete(jobId);
    pending.reject(abortError());
  }
  job.controller?.abort();
  if (job.downloadId) await cancelDownload(job.downloadId);
  if (!isFirefox && api.offscreen) {
    sendMessageSafe({ type: MESSAGE.OFFSCREEN_CANCEL, payload: { jobId } });
  }
  updateJob(job, { state: 'cancelled', progress: 0, error: null });
  jobs.delete(jobId);
  void flushSave();
  return { cancelled: true };
}

export async function handleOffscreenProgress(payload) {
  await loadJobs();
  const job = jobs.get(payload?.jobId);
  if (!job) return { ignored: true };
  if (Number.isFinite(payload.progress)) {
    updateJob(job, {
      state: job.state === 'saving' ? 'saving' : 'downloading',
      progress: Math.max(job.progress ?? 0, payload.progress),
    });
  }
  return { updated: true };
}

export async function handleOffscreenDone(payload) {
  const pending = pendingTasks.get(payload?.jobId);
  if (pending) {
    pendingTasks.delete(payload.jobId);
    pending.resolve({ blobUrl: payload.blobUrl, sizeBytes: payload.sizeBytes });
    return { delivered: true };
  }

  // Service worker перезапустился: задача ещё жива, но ждать её больше некому.
  // Файл уже готов, поэтому можно сразу сохранить его по данным из storage.
  await loadJobs();
  const job = jobs.get(payload?.jobId);
  if (!job || !payload?.blobUrl || job.state === 'done' || job.state === 'error' || job.state === 'cancelled') {
    if (payload?.blobUrl) {
      sendMessageSafe({ type: MESSAGE.OFFSCREEN_REVOKE, payload: { url: payload.blobUrl } });
    }
    return { ignored: true };
  }
  job.blobUrl = payload.blobUrl;
  const controller = new AbortController();
  job.controller = controller;
  updateJob(job, { state: 'saving', progress: 96 });
  try {
    const player = await resolvePlayer(job.videoId);
    const options = buildFormatOptions(player);
    const list = job.kind === 'video' ? options.video : options.audio;
    const option = findOption(list, job.optionId);
    if (!option) throw new BroLoaderError(ERROR_CODES.NO_FORMATS, 'формат исчез');
    await saveFile({
      url: payload.blobUrl,
      filename: jobFilename(player, option),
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
    updateJob(job, { state: 'error', error: toErrorPayload(error) });
  } finally {
    revokeBlob(job);
    job.controller = null;
    job.downloadId = null;
    void flushSave();
    scheduleOffscreenClose();
  }
  return { resumed: true };
}

export async function handleOffscreenFailed(payload) {
  const error = fromErrorPayload(payload?.error);
  const pending = pendingTasks.get(payload?.jobId);
  if (pending) {
    pendingTasks.delete(payload.jobId);
    pending.reject(error);
    return { delivered: true };
  }
  await loadJobs();
  const job = jobs.get(payload?.jobId);
  if (job) updateJob(job, { state: 'error', error: toErrorPayload(error) });
  return { ignored: !job };
}

export { MAX_FILE_BYTES };
