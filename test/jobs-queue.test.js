// T11.1: FIFO-очередь задач фона. Чистая логика — src/background/queue.js;
// интеграция — jobs.js на том же поддельном окружении, что и jobs.test.js
// (callback-chrome без offscreen, поддельный OPFS и fetch). Отличия от
// harness'а jobs.test.js:
//   - tabs.sendMessage отвечает на PLAYER_FETCH конвертом { ok, data } —
//     ожидавшая задача стартует со свежим force-резолвом со страницы;
//   - MEDIA_OPEN/MEDIA_CHUNK/MEDIA_ABORT (ADR-19) обслуживает настоящий
//     контентный обработчик (sites/youtube/content/media-streams.js) поверх
//     того же поддельного fetch: мост тянет чанки «из вкладки» как в проде;
//   - runtime.sendMessage собирает JOB_PROGRESS — терминалы и ошибки видно;
//   - fetch «вратарь»: первый запрос висит на gate, пока тест его не
//     отпустит, — так активная задача гарантированно занята в момент
//     постановки следующей в очередь.
// Каждый тест импортирует jobs.js заново (query в specifier) и держит свои
// videoId: memoryCache в api.js переживает freshJobs().
import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_QUEUED_JOBS, MESSAGE, PLAYER_CACHE_PREFIX } from '../src/shared/constants.js';
import { toErrorPayload } from '../src/shared/errors.js';
import * as queue from '../src/background/queue.js';
import { normalizePlayer } from '../src/sites/youtube/background/formats.js';

const MiB = 1024 * 1024;

const domError = (name, message = name) => {
  const error = new Error(message);
  error.name = name;
  return error;
};

// ---------------------------------------------------------------------------
// Окружение
// ---------------------------------------------------------------------------
const env = {
  local: new Map(),
  session: new Map(),
  root: null,
  fetchCalls: 0,
  fetchImpl: null,
  downloads: null,
  tabCalls: [],
  tabResponseFor: null,
  runtimeMessages: [],
  gate: null,
  tabEvents: { removed: null, updated: null },
};

function resetDownloads({ searchState = 'complete' } = {}) {
  env.downloads = {
    downloadCalls: 0,
    lastProps: null,
    lastId: null,
    cancelCalls: [],
    searchState,
    nextId: 100,
    result() {
      if (this.searchState === 'complete') {
        return [{ id: 1, state: 'complete', totalBytes: 10, bytesReceived: 10 }];
      }
      return [{ id: 1, state: 'in_progress', totalBytes: 1000, bytesReceived: 10 }];
    },
  };
}

function dualStore(map) {
  const wrap = (fn) => (...args) => {
    const hasCb = typeof args.at(-1) === 'function';
    const cb = hasCb ? args.at(-1) : null;
    const promise = Promise.resolve().then(() => fn(hasCb ? args.slice(0, -1) : args));
    if (cb) {
      promise.then((value) => cb(value));
      return undefined;
    }
    return promise;
  };
  return {
    get: wrap((args) => {
      const keys = args[0];
      if (keys === undefined || keys === null) return Object.fromEntries(map);
      if (typeof keys === 'string') return { [keys]: map.get(keys) };
      if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, map.get(k)]));
      const out = {};
      for (const [key, fallback] of Object.entries(keys)) {
        out[key] = map.has(key) ? map.get(key) : fallback;
      }
      return out;
    }),
    set: wrap((args) => {
      for (const [key, value] of Object.entries(args[0] ?? {})) map.set(key, value);
      return undefined;
    }),
    remove: wrap((args) => {
      const keys = Array.isArray(args[0]) ? args[0] : [args[0]];
      for (const key of keys) map.delete(key);
    }),
  };
}

// Плейсхолдер player-ответа страницы для force-резолва ожидающей задачи:
// muxed itag 18 (видео-путь) и, опционально, AAC itag 140 (аудио-путь).
function rawTabPlayer(videoId, { audio = true } = {}) {
  const adaptiveFormats = [
    {
      itag: 18,
      url: 'https://media.test/v18',
      mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
      qualityLabel: '360p',
      audioQuality: 'AUDIO_QUALITY_MEDIUM',
      height: 360,
      width: 640,
      fps: 30,
      bitrate: 500000,
      contentLength: MiB,
      approxDurationMs: 60000,
      noRange: true,
    },
  ];
  if (audio) {
    adaptiveFormats.push({
      itag: 140,
      url: 'https://media.test/a140',
      mimeType: 'audio/mp4; codecs="mp4a.40.2"',
      qualityLabel: 'AUDIO_QUALITY_MEDIUM',
      audioQuality: 'AUDIO_QUALITY_MEDIUM',
      bitrate: 128000,
      contentLength: 2 * MiB,
      approxDurationMs: 60000,
      noRange: true,
    });
  }
  return {
    videoDetails: { videoId, title: 'Очередь тест', lengthSeconds: '60' },
    streamingData: { formats: [], adaptiveFormats },
  };
}

globalThis.chrome = {
  runtime: {
    lastError: null,
    getURL: (path) => `chrome-extension://test/${path}`,
    sendMessage: (message, cb) => {
      env.runtimeMessages.push(message);
      cb?.(undefined);
    },
  },
  storage: {
    local: dualStore(env.local),
    session: dualStore(env.session),
  },
  downloads: {
    download(props, cb) {
      const d = env.downloads;
      d.downloadCalls += 1;
      d.lastProps = props;
      d.lastId = d.nextId;
      cb(d.nextId);
    },
    search(_query, cb) { cb(env.downloads.result()); },
    cancel(id, cb) { env.downloads.cancelCalls.push(id); cb?.(undefined); },
    erase(ids, cb) { cb?.(undefined); },
  },
  tabs: {
    query: (_filter, cb) => cb([]),
    // PLAYER_FETCH — force-резолв ожидающей задачи (api.js → sendToTab).
    // Конверт повторяет content-скрипт: { ok, data: { client, data } }.
    // MEDIA_* — контентная половина транспорта (ADR-19): обработчики
    // media-streams.js поверх поддельного fetch, конверт как у onMessage.
    sendMessage: (_tabId, message, cb) => {
      if (message?.type === MESSAGE.PLAYER_FETCH) {
        const videoId = message.payload?.videoId;
        env.tabCalls.push(videoId);
        cb?.({ ok: true, data: env.tabResponseFor(videoId) });
        return;
      }
      const type = message?.type;
      if (
        type !== MESSAGE.MEDIA_OPEN &&
        type !== MESSAGE.MEDIA_CHUNK &&
        type !== MESSAGE.MEDIA_ABORT
      ) {
        cb?.(undefined);
        return;
      }
      const payload = message?.payload ?? {};
      (async () => {
        // Отложенный импорт: media-streams.js тянет platform.js, а тот читает
        // namespace при загрузке — статический импорт обогнал бы присваивание
        // globalThis.chrome выше. Первый вызов — уже внутри теста; дальше
        // срабатывает кэш модулей.
        const media = await import('../src/sites/youtube/content/media-streams.js');
        const run =
          type === MESSAGE.MEDIA_OPEN
            ? media.openStream(payload)
            : type === MESSAGE.MEDIA_CHUNK
              ? media.nextChunk(payload)
              : media.abortStream(payload);
        run.then(
          (data) => cb?.({ ok: true, data }),
          (error) => cb?.({ ok: false, error: toErrorPayload(error) }),
        );
      })();
    },
    onCreated: { addListener() {} },
    // Последний зарегистрированный слушатель — jobs.js (T14.5); предыдущие
    // freshJobs()-экземпляры перекрываются и не мешают тесту.
    onRemoved: { addListener: (fn) => { env.tabEvents.removed = fn; } },
    onUpdated: { addListener: (fn) => { env.tabEvents.updated = fn; } },
  },
};

function fakeRoot() {
  const entries = new Map();
  const staging = {
    entries,
    async getFileHandle(name, options) {
      if (!entries.has(name)) {
        if (!options?.create) throw domError('NotFoundError', name);
        entries.set(name, { chunks: [] });
      }
      const file = entries.get(name);
      return {
        async createWritable() {
          return {
            async write(chunk) {
              file.chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
            },
            async close() {},
            async abort() {},
          };
        },
        async getFile() {
          const merged = new Uint8Array(file.chunks.reduce((sum, c) => sum + c.byteLength, 0));
          let offset = 0;
          for (const chunk of file.chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return new File([merged], name);
        },
      };
    },
    async removeEntry(name) {
      if (!entries.has(name)) throw domError('NotFoundError', name);
      entries.delete(name);
    },
    async *keys() {
      for (const key of [...entries.keys()]) yield key;
    },
  };
  return {
    entries,
    async getDirectoryHandle(name, options) {
      if (name === 'staging') return staging;
      if (!options?.create) throw domError('NotFoundError', name);
      throw domError('NotFoundError', name);
    },
  };
}

Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    get storage() {
      return { getDirectory: async () => env.root };
    },
  },
});

// runMp3 в Node: decodeAudioData отдаёт заготовленный буфер (образец mp3.test).
function fakeAudioBuffer({ channels = 2, sampleRate = 44100, seconds = 1 } = {}) {
  const length = Math.max(1, Math.round(sampleRate * seconds));
  const data = [];
  for (let channel = 0; channel < channels; channel += 1) {
    const samples = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      samples[i] = channel === 0 ? 0.4 * Math.sin((2 * Math.PI * 440 * i) / sampleRate) : -0.2;
    }
    data.push(samples);
  }
  return {
    numberOfChannels: channels,
    sampleRate,
    length,
    duration: length / sampleRate,
    getChannelData: (index) => data[index],
  };
}
globalThis.OfflineAudioContext = class {
  async decodeAudioData() {
    return fakeAudioBuffer();
  }
};

//fetch читается в момент вызова: gate держит первый запрос до env.gate.release().
function mediaResponse(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  return {
    status: 200,
    ok: true,
    headers: { get: (name) => (name === 'content-length' ? String(total) : null) },
    body: {
      getReader: () => {
        let index = 0;
        return {
          async read() {
            if (index >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: chunks[index++] };
          },
          async cancel() {},
          releaseLock() {},
        };
      },
    },
    async arrayBuffer() {
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return merged.buffer;
    },
  };
}

function makeGate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

function gatedFetch() {
  return async (_url, init = {}) => {
    env.fetchCalls += 1;
    const signal = init?.signal;
    // Отмена активной задачи должна ронять и висящий запрос (fetch-file
    // трактует AbortError как CANCELLED).
    await new Promise((resolve, reject) => {
      const onAbort = () => reject(domError('AbortError', 'aborted'));
      if (signal?.aborted) {
        onAbort();
        return;
      }
      env.gate.promise.then(() => {
        signal?.removeEventListener?.('abort', onAbort);
        resolve();
      });
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });
    return mediaResponse([new Uint8Array(MiB)]);
  };
}

function resetEnv() {
  env.local.clear();
  env.session.clear();
  env.fetchCalls = 0;
  env.tabCalls = [];
  env.runtimeMessages = [];
  env.tabEvents = { removed: null, updated: null };
  env.tabResponseFor = (videoId) => ({ client: 'IOS', data: rawTabPlayer(videoId) });
  env.gate = makeGate();
  env.fetchImpl = gatedFetch();
  resetDownloads();
  env.root = fakeRoot();
}
globalThis.fetch = (...args) => env.fetchImpl(...args);

// Muxed-поток itag 18 в session-кэше: первый startJob резолвится без вкладки.
//AAC-поток itag 140 — чтобы в кэше были и аудио-пункты (mp3_*).
function seedPlayer(videoId, sizeBytes) {
  const player = normalizePlayer({
    videoDetails: { videoId, title: 'Тестовое видео', lengthSeconds: '60' },
    streamingData: {
      formats: [],
      adaptiveFormats: [{
        itag: 18,
        url: 'https://media.test/stream',
        mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
        qualityLabel: '360p',
        audioQuality: 'AUDIO_QUALITY_MEDIUM',
        height: 360,
        width: 640,
        fps: 30,
        bitrate: 500000,
        contentLength: sizeBytes,
        approxDurationMs: 60000,
        noRange: true,
      }, {
        itag: 140,
        url: 'https://media.test/a140',
        mimeType: 'audio/mp4; codecs="mp4a.40.2"',
        qualityLabel: 'AUDIO_QUALITY_MEDIUM',
        audioQuality: 'AUDIO_QUALITY_MEDIUM',
        bitrate: 128000,
        contentLength: 2 * MiB,
        approxDurationMs: 60000,
        noRange: true,
      }],
    },
  }, 'IOS');
  env.session.set(`${PLAYER_CACHE_PREFIX}${videoId}`, { at: Date.now(), player });
}

function jobSnapshot(patch) {
  return {
    id: 'job-0',
    siteId: 'youtube',
    videoId: 'dckxYsCVUsU',
    title: 'Тестовое видео',
    kind: 'video',
    optionId: '360p',
    label: '360p',
    state: 'saving',
    progress: 96,
    bytes: 3,
    stage: 'saving',
    error: null,
    createdAt: Date.now(),
    sequence: 1,
    tabId: null,
    downloadId: null,
    blobUrl: null,
    stagingKey: null,
    ...patch,
  };
}

let freshCount = 0;
function freshJobs() {
  freshCount += 1;
  return import(`../src/background/jobs.js?jobs-queue-${freshCount}`);
}

async function waitFor(timeoutMs, predicate, interval = 25) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`waitFor: таймаут ${timeoutMs} мс`);
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

// ---------------------------------------------------------------------------
// Чистая логика очереди (queue.js)
// ---------------------------------------------------------------------------

test('queue: FIFO — раньше созданный раньше стартует, tie-break по sequence', () => {
  const jobs = [
    { id: 'b', state: 'queued', createdAt: 20, sequence: 2 },
    { id: 'a', state: 'queued', createdAt: 10, sequence: 3 },
    { id: 'run', state: 'downloading', createdAt: 5, sequence: 1 },
    // Тот же createdAt, что у 'b', но меньший sequence — раньше в порядке.
    { id: 'c', state: 'queued', createdAt: 20, sequence: 1 },
  ];
  assert.deepEqual(queue.queuedJobs(jobs).map((job) => job.id), ['a', 'c', 'b']);
  assert.equal(queue.nextQueued(jobs).id, 'a');
  assert.equal(queue.queuedCount(jobs), 3);
  assert.equal(queue.isQueued(jobs[0]), true);
  assert.equal(queue.isQueued(jobs[2]), false);
  assert.equal(queue.nextQueued([]), null);
});

test('queue: предел хвоста — MAX_QUEUED_JOBS', () => {
  const full = Array.from({ length: MAX_QUEUED_JOBS }, (_unused, index) => ({
    id: `q${index}`,
    state: queue.QUEUED_STATE,
  }));
  assert.equal(queue.canEnqueue(full), false);
  assert.equal(queue.canEnqueue(full.slice(0, -1)), true);
  assert.equal(queue.canEnqueue([{ id: 'r', state: 'downloading' }]), true);
});

// ---------------------------------------------------------------------------
// Очередь в jobs.js
// ---------------------------------------------------------------------------

test('startJob: слот занят — видео качается, аудио встаёт в очередь и видна UI', async () => {
  resetEnv();
  seedPlayer('qT1vid00001', MiB);
  const jobs = await freshJobs();

  const video = await jobs.startJob({ videoId: 'qT1vid00001', kind: 'video', id: '360p', tabId: 11 });
  assert.equal(video.state, 'resolving');
  await waitFor(5000, () => env.fetchCalls === 1); // видео заняло слот, gate держит

  const audio = await jobs.startJob({ videoId: 'qT1vid00001', kind: 'audio', id: 'mp3_192', tabId: 11 });
  assert.equal(audio.state, 'queued');

  // Ожидающая задача тоже занимает контрол: повторный выбор — BUSY.
  await assert.rejects(
    () => jobs.startJob({ videoId: 'qT1vid00001', kind: 'audio', id: 'mp3_128', tabId: 11 }),
    (error) => error.code === 'BUSY',
  );

  // GET_JOBS отдаёт и выполняющуюся, и ожидающую задачу.
  const list = await jobs.getJobs('qT1vid00001');
  assert.equal(list.length, 2);
  assert.equal(list.find((job) => job.jobId === audio.jobId)?.state, 'queued');

  // Очередь переживает сон SW: snapshot лежит в storage.session.
  await waitFor(5000, () => env.session.get('jobs')?.some((job) => job.state === 'queued'));
  const saved = env.session.get('jobs');
  assert.equal(saved.find((job) => job.id === audio.jobId)?.state, 'queued');

  // Видео завершается: аудио получает слот, резолвится со страницы
  // (force) и скачивает MP3.
  env.gate.release();
  await waitFor(10000, () => env.downloads.downloadCalls === 2);
  await waitFor(10000, () => env.session.get('jobs')?.length === 0);

  assert.ok(env.tabCalls.includes('qT1vid00001'), 'ожидающая задача резолвилась со страницы');
  assert.match(env.downloads.lastProps.filename, /qT1vid00001.*\.mp3$/);
});

test('cancelJob: отмена ожидающей задачи не трогает активную', async () => {
  resetEnv();
  seedPlayer('qT2vid00001', MiB);
  const jobs = await freshJobs();

  const video = await jobs.startJob({ videoId: 'qT2vid00001', kind: 'video', id: '360p', tabId: 12 });
  await waitFor(5000, () => env.fetchCalls === 1);
  const audio = await jobs.startJob({ videoId: 'qT2vid00001', kind: 'audio', id: 'mp3_192', tabId: 12 });
  assert.equal(audio.state, 'queued');

  const result = await jobs.cancelJob(audio.jobId);
  assert.equal(result.cancelled, true);
  // Ожидающая задача ни разу не резолвилась — отмена не дотронулась видео.
  assert.equal(env.tabCalls.length, 0);

  const list = await jobs.getJobs('qT2vid00001');
  assert.equal(list.length, 1);
  assert.equal(list[0].jobId, video.jobId);

  // Активное видео доигрывает; очередь пуста — больше ничего не стартует.
  env.gate.release();
  await waitFor(10000, () => env.downloads.downloadCalls === 1);
  await waitFor(10000, () => env.session.get('jobs')?.length === 0);
  assert.equal(env.tabCalls.length, 0);
  assert.match(env.downloads.lastProps.filename, /qT2vid00001.*\.mp4$/);
});

test('cancelJob: отмена активной задачи — ожидающая стартует', async () => {
  resetEnv();
  seedPlayer('qT3vid00001', MiB);
  const jobs = await freshJobs();

  const video = await jobs.startJob({ videoId: 'qT3vid00001', kind: 'video', id: '360p', tabId: 13 });
  await waitFor(5000, () => env.fetchCalls === 1);
  const audio = await jobs.startJob({ videoId: 'qT3vid00001', kind: 'audio', id: 'mp3_192', tabId: 13 });
  assert.equal(audio.state, 'queued');

  const result = await jobs.cancelJob(video.jobId);
  assert.equal(result.cancelled, true);

  // Слот освободился: аудио резолвится со страницы и доходит до конца.
  env.gate.release();
  await waitFor(10000, () => env.tabCalls.includes('qT3vid00001'));
  await waitFor(10000, () => env.downloads.downloadCalls === 1);
  await waitFor(10000, () => env.session.get('jobs')?.length === 0);
  assert.match(env.downloads.lastProps.filename, /qT3vid00001.*\.mp3$/);
});

test('queue: FIFO — задачи стартуют в порядке постановки', async () => {
  resetEnv();
  seedPlayer('qT4vid00001', MiB);
  seedPlayer('qT4vid00002', MiB);
  const jobs = await freshJobs();

  await jobs.startJob({ videoId: 'qT4vid00001', kind: 'video', id: '360p', tabId: 14 });
  await waitFor(5000, () => env.fetchCalls === 1);

  const audio = await jobs.startJob({ videoId: 'qT4vid00001', kind: 'audio', id: 'mp3_192', tabId: 14 });
  const second = await jobs.startJob({ videoId: 'qT4vid00002', kind: 'video', id: '360p', tabId: 15 });
  assert.equal(audio.state, 'queued');
  assert.equal(second.state, 'queued');

  env.gate.release();
  await waitFor(10000, () => env.downloads.downloadCalls === 3);
  await waitFor(10000, () => env.session.get('jobs')?.length === 0);

  // Порядок force-резолвов: сначала встала аудио-задача, потом видео.
  assert.deepEqual(env.tabCalls, ['qT4vid00001', 'qT4vid00002']);
  // Последняя скачавшаяся — видео (аудио-задача отработала раньше).
  assert.match(env.downloads.lastProps.filename, /qT4vid00002.*\.mp4$/);
});

test('queue: предел хвоста — сверх MAX_QUEUED_JOBS отказ TOO_MANY_JOBS', async () => {
  resetEnv();
  seedPlayer('qT5vid00001', MiB);
  const jobs = await freshJobs();

  await jobs.startJob({ videoId: 'qT5vid00001', kind: 'video', id: '360p', tabId: 16 });
  await waitFor(5000, () => env.fetchCalls === 1);

  for (let i = 2; i <= MAX_QUEUED_JOBS + 1; i += 1) {
    const videoId = `qT5vid${String(i).padStart(5, '0')}`;
    seedPlayer(videoId, MiB);
    const start = await jobs.startJob({ videoId, kind: 'audio', id: 'mp3_128', tabId: 16 + i });
    assert.equal(start.state, 'queued', videoId);
  }

  await assert.rejects(
    () => jobs.startJob({ videoId: 'qT5vid00010', kind: 'audio', id: 'mp3_128', tabId: 30 }),
    (error) => error.code === 'TOO_MANY_JOBS',
  );

  // Снимок session: одна выполняющаяся + полный хвост очереди.
  await waitFor(5000, () => (env.session.get('jobs')?.length ?? 0) === MAX_QUEUED_JOBS + 1);

  // Освобождаем слот — очередь дренируется целиком (иначе сторож и
  // отложенные записи держат event loop живым после теста).
  env.gate.release();
  await waitFor(15000, () => env.downloads.downloadCalls === MAX_QUEUED_JOBS + 1);
  await waitFor(15000, () => env.session.get('jobs')?.length === 0);
});

test('queue: ошибка ожидающей задачи не блокирует очередь', async () => {
  resetEnv();
  seedPlayer('qT6vid00001', MiB);
  seedPlayer('qT6vid00002', MiB);
  // Force-резолв отдаёт плеер без аудио-потока: mp3_192 исчезнет из списка.
  env.tabResponseFor = (videoId) => ({ client: 'IOS', data: rawTabPlayer(videoId, { audio: false }) });
  const jobs = await freshJobs();

  await jobs.startJob({ videoId: 'qT6vid00001', kind: 'video', id: '360p', tabId: 17 });
  await waitFor(5000, () => env.fetchCalls === 1);

  const audio = await jobs.startJob({ videoId: 'qT6vid00001', kind: 'audio', id: 'mp3_192', tabId: 17 });
  const video2 = await jobs.startJob({ videoId: 'qT6vid00002', kind: 'video', id: '360p', tabId: 18 });
  assert.equal(audio.state, 'queued');
  assert.equal(video2.state, 'queued');

  env.gate.release();

  // Аудио-задача падает в NO_FORMATS (терминальный error), очередь
  // продолжается: видео-вторая стартует и доигрывает.
  await waitFor(10000, () =>
    env.runtimeMessages.some(
      (message) =>
        message?.type === MESSAGE.JOB_PROGRESS &&
        message.payload?.jobId === audio.jobId &&
        message.payload?.state === 'error' &&
        message.payload?.error?.code === 'NO_FORMATS',
    ));
  await waitFor(10000, () => env.downloads.downloadCalls === 2);
  await waitFor(10000, () => env.session.get('jobs')?.length === 0);
  assert.deepEqual(env.tabCalls, ['qT6vid00001', 'qT6vid00002']);
});

// ---------------------------------------------------------------------------
// T11.4: жизненный цикл — зомби, сторож, восстановленный порядок очереди
// ---------------------------------------------------------------------------

test('T11.4: сторож снимает зомби (INTERRUPTED), очередь получает слот', async () => {
  resetEnv();
  seedPlayer('qT8vid00001', MiB);
  seedPlayer('qT8vid00002', MiB);
  env.session.set('jobs', [
    // Зомби: восстановленный running без конвейера (controller null ставит
    // loadJobs сам). Слот держит, очередь за ним стоит вечно — до сторожа.
    jobSnapshot({
      id: 'job-zombie',
      videoId: 'qT8vid00001',
      kind: 'video',
      optionId: '360p',
      label: '360p',
      state: 'downloading',
      progress: 42,
      stage: 'downloading',
      createdAt: Date.now() - 120000,
      sequence: 1,
      tabId: 31,
    }),
    jobSnapshot({
      id: 'job-waiting',
      videoId: 'qT8vid00002',
      kind: 'audio',
      optionId: 'mp3_192',
      label: 'MP3 192',
      state: 'queued',
      progress: 0,
      stage: 'prepare',
      createdAt: Date.now() - 119000,
      sequence: 2,
      tabId: 32,
    }),
  ]);
  const jobs = await freshJobs();
  // Продакшен-окна (25 с / 60 с) в юнит-тесте не проживаем — ужимаем.
  jobs.setJobTimings({ zombieMs: 80, checkMs: 25, stallMs: 5000 });

  await jobs.getJobs('qT8vid00001'); // loadJobs: зомби + очередь восстановлены

  // Сторож снимает зомби и рассылает терминал INTERRUPTED; слот освобождается.
  await waitFor(5000, () =>
    env.runtimeMessages.some(
      (message) =>
        message?.type === MESSAGE.JOB_PROGRESS &&
        message.payload?.jobId === 'job-zombie' &&
        message.payload?.state === 'error' &&
        message.payload?.error?.code === 'INTERRUPTED',
    ),
  );

  // Очередь пошла: ждущая задача резолвится со страницы и доигрывает MP3.
  await waitFor(10000, () => env.tabCalls.includes('qT8vid00002'));
  env.gate.release();
  await waitFor(10000, () => env.downloads.downloadCalls === 1);
  await waitFor(10000, () => env.session.get('jobs')?.length === 0);
  assert.match(env.downloads.lastProps.filename, /qT8vid00002.*\.mp3$/);

  // Опоздавший offscreen-прогресс снятого зомби его не оживляет.
  assert.deepEqual(
    await jobs.handleOffscreenProgress({ jobId: 'job-zombie', progress: 80 }),
    { ignored: true },
  );
});

test('T11.4: отмена зомби освобождает слот — очередь стартует', async () => {
  resetEnv();
  seedPlayer('qT9vid00001', MiB);
  seedPlayer('qT9vid00002', MiB);
  env.session.set('jobs', [
    jobSnapshot({
      id: 'job-zombie9',
      videoId: 'qT9vid00001',
      kind: 'video',
      optionId: '360p',
      label: '360p',
      state: 'processing',
      progress: 60,
      stage: 'processing',
      createdAt: Date.now() - 120000,
      sequence: 1,
      tabId: 41,
    }),
    jobSnapshot({
      id: 'job-waiting9',
      videoId: 'qT9vid00002',
      kind: 'audio',
      optionId: 'mp3_192',
      label: 'MP3 192',
      state: 'queued',
      progress: 0,
      stage: 'prepare',
      createdAt: Date.now() - 119000,
      sequence: 2,
      tabId: 42,
    }),
  ]);
  const jobs = await freshJobs();
  // Сторож далёкий (зомби снимает именно отмена пользователя), но не
  // бесконечный: остаточный таймер не должен держать event loop теста.
  jobs.setJobTimings({ zombieMs: 5000, checkMs: 100 });

  await jobs.getJobs('qT9vid00001');

  const result = await jobs.cancelJob('job-zombie9');
  assert.equal(result.cancelled, true);

  // cancelJob — единственная точка, где зомби освобождает слот без сторожа:
  // pump сразу берёт ждущую задачу.
  await waitFor(10000, () => env.tabCalls.includes('qT9vid00002'));
  env.gate.release();
  await waitFor(10000, () => env.downloads.downloadCalls === 1);
  await waitFor(10000, () => env.session.get('jobs')?.length === 0);
  assert.match(env.downloads.lastProps.filename, /qT9vid00002.*\.mp3$/);
});

test('T11.4: предикат keep-alive видит очередь за зомби', async () => {
  resetEnv();
  seedPlayer('qT11vid0003', MiB);
  env.session.set('jobs', [
    jobSnapshot({
      id: 'job-zombie3',
      videoId: 'qT11vid0003',
      kind: 'audio',
      optionId: 'mp3_128',
      label: 'MP3 128',
      state: 'processing',
      progress: 40,
      stage: 'processing',
      createdAt: Date.now() - 120000,
      sequence: 1,
      tabId: 61,
    }),
    jobSnapshot({
      id: 'job-queued3',
      videoId: 'qT11vid0003',
      kind: 'audio',
      optionId: 'mp3_192',
      label: 'MP3 192',
      state: 'queued',
      progress: 0,
      stage: 'prepare',
      createdAt: Date.now() - 1000,
      sequence: 2,
      tabId: 62,
    }),
  ]);
  const jobs = await freshJobs();
  // Сторож далёкий: снимаем предикат до того, как зомби успеют убрать.
  jobs.setJobTimings({ zombieMs: 1000, checkMs: 25, stallMs: 5000 });

  await jobs.getJobs('qT11vid0003');

  // Слот занят зомби (контроллера нет), за ним очередь. hasDrivenJob() —
  // false, но страницу держать всё равно надо: иначе ждущая не стартует.
  assert.equal(jobs.hasPendingWork(), true);

  // Отмена ждущей освобождает предикат: держать страницу не ради чего.
  const result = await jobs.cancelJob('job-queued3');
  assert.equal(result.cancelled, true);
  assert.equal(jobs.hasPendingWork(), false);

  // Хвост доигрываем: сторож снимает зомби, таймеры гаснут.
  await waitFor(10000, () =>
    env.runtimeMessages.some(
      (message) =>
        message?.type === MESSAGE.JOB_PROGRESS
        && message.payload?.jobId === 'job-zombie3'
        && message.payload?.state === 'error',
    ));
});

test('T11.4: восстановленный FIFO — порядок хвоста по sequence переживает сон', async () => {
  resetEnv();
  seedPlayer('qT11vid0001', MiB);
  seedPlayer('qT11vid0002', MiB);
  const createdAt = Date.now();
  // Два восстановленных queued с одинаковым createdAt: порядок задаёт
  // sequence, и loadJobs обязан его восстановить, иначе хвост перемешается.
  env.session.set('jobs', [
    jobSnapshot({
      id: 'job-a',
      videoId: 'qT11vid0001',
      kind: 'audio',
      optionId: 'mp3_128',
      label: 'MP3 128',
      state: 'queued',
      progress: 0,
      stage: 'prepare',
      createdAt,
      sequence: 2,
      tabId: 51,
    }),
    jobSnapshot({
      id: 'job-b',
      videoId: 'qT11vid0002',
      kind: 'audio',
      optionId: 'mp3_128',
      label: 'MP3 128',
      state: 'queued',
      progress: 0,
      stage: 'prepare',
      createdAt,
      sequence: 1,
      tabId: 52,
    }),
  ]);
  const jobs = await freshJobs();
  await jobs.getJobs('qT11vid0001');

  await waitFor(5000, () => env.tabCalls.length >= 1);
  env.gate.release();
  await waitFor(10000, () => env.downloads.downloadCalls === 2);
  await waitFor(10000, () => env.session.get('jobs')?.length === 0);
  // job-b (sequence 1) раньше job-a (sequence 2), несмотря на порядок в снимке.
  assert.deepEqual(env.tabCalls, ['qT11vid0002', 'qT11vid0001']);
});

test('queue: восстановленная после сна SW задача получает слот', async () => {
  resetEnv();
  env.session.set('jobs', [
    jobSnapshot({
      id: 'job-restored',
      videoId: 'qT7vid00001',
      kind: 'audio',
      optionId: 'mp3_192',
      label: 'MP3 192',
      state: 'queued',
      progress: 0,
      stage: 'prepare',
      tabId: 21,
      sequence: 1,
    }),
  ]);
  const jobs = await freshJobs();

  // loadJobs восстановил queued-задачу и отдал слот (pumpQueue).
  const list = await jobs.getJobs('qT7vid00001');
  assert.equal(list.length, 1);
  assert.equal(list[0].jobId, 'job-restored');
  assert.notEqual(list[0].state, 'queued');

  // Задача ждёт свой первый байт на gate: отпускаем — и MP3 доигрывает.
  env.gate.release();
  await waitFor(10000, () => env.downloads.downloadCalls === 1);
  await waitFor(10000, () => env.session.get('jobs')?.length === 0);
  assert.deepEqual(env.tabCalls, ['qT7vid00001']);
  assert.match(env.downloads.lastProps.filename, /qT7vid00001.*\.mp3$/);
});

// ---------------------------------------------------------------------------
// T14.5: жизненный цикл задач при reload / SPA / закрытии вкладки
// ---------------------------------------------------------------------------

function progressMessagesFor(jobId, state, code = null) {
  return env.runtimeMessages.some(
    (message) =>
      message?.type === MESSAGE.JOB_PROGRESS &&
      message.payload?.jobId === jobId &&
      message.payload?.state === state &&
      (code === null || message.payload?.error?.code === code),
  );
}

test('T14.5: reload вкладки активной задачи — INTERRUPTED, очередь в другой вкладке стартует', async () => {
  resetEnv();
  seedPlayer('qT12vid0001', MiB);
  seedPlayer('qT12vid0002', MiB);
  const jobs = await freshJobs();

  const video = await jobs.startJob({ videoId: 'qT12vid0001', kind: 'video', id: '360p', tabId: 71 });
  await waitFor(5000, () => env.fetchCalls === 1);
  const audio = await jobs.startJob({ videoId: 'qT12vid0002', kind: 'audio', id: 'mp3_192', tabId: 72 });
  assert.equal(audio.state, 'queued');

  // Перезагрузка вкладки 71: стрим видео умирает вместе со страницей, даже
  // если pagehide-сообщение не успело дойти. Слот свободен — аудио стартует.
  env.tabEvents.updated(71, { status: 'loading' });
  await waitFor(5000, () => progressMessagesFor(video.jobId, 'error', 'INTERRUPTED'));
  // Ожидающая задача в другой вкладке не тронута: после отпускания gate она
  // резолвится со страницы (force) и доигрывает MP3.
  env.gate.release();
  await waitFor(10000, () => env.tabCalls.includes('qT12vid0002'));
  await waitFor(10000, () => env.downloads.downloadCalls === 1);
  await waitFor(10000, () => env.session.get('jobs')?.length === 0);
  assert.match(env.downloads.lastProps.filename, /qT12vid0002.*\.mp3$/);
  assert.equal(env.root.entries.size, 0);
});

test('T14.5: SPA-переход вкладки — INTERRUPTED только при смене видео; активная вкладка цела', async () => {
  resetEnv();
  seedPlayer('qT13vid0001', MiB);
  seedPlayer('qT13vid0002', MiB);
  const jobs = await freshJobs();

  const video = await jobs.startJob({ videoId: 'qT13vid0001', kind: 'video', id: '360p', tabId: 81 });
  await waitFor(5000, () => env.fetchCalls === 1);
  const queued = await jobs.startJob({ videoId: 'qT13vid0002', kind: 'audio', id: 'mp3_192', tabId: 82 });
  assert.equal(queued.state, 'queued');

  // Смена параметров/URL в пределах того же видео не прерывает задачу.
  env.tabEvents.updated(81, { url: 'https://www.youtube.com/watch?v=qT13vid0001&t=5' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(progressMessagesFor(video.jobId, 'error'), false);
  assert.equal((await jobs.getJobs('qT13vid0001')).length, 1);

  // SPA-переход на другое видео: old-job прерывается, очередь продолжает жить.
  env.tabEvents.updated(81, { url: 'https://www.youtube.com/watch?v=otherVid123' });
  await waitFor(5000, () => progressMessagesFor(video.jobId, 'error', 'INTERRUPTED'));
  env.gate.release();
  await waitFor(10000, () => env.downloads.downloadCalls === 1);
  await waitFor(10000, () => env.session.get('jobs')?.length === 0);
  assert.match(env.downloads.lastProps.filename, /qT13vid0002.*\.mp3$/);
  assert.equal(progressMessagesFor(queued.jobId, 'error'), false);
});

test('T14.5: закрытие вкладки снимает и активную, и ожидающую её задачи; чужая вкладка стартует', async () => {
  resetEnv();
  seedPlayer('qT14vid0001', MiB);
  seedPlayer('qT14vid0002', MiB);
  const jobs = await freshJobs();

  const video = await jobs.startJob({ videoId: 'qT14vid0001', kind: 'video', id: '360p', tabId: 91 });
  await waitFor(5000, () => env.fetchCalls === 1);
  const audioSameTab = await jobs.startJob({ videoId: 'qT14vid0001', kind: 'audio', id: 'mp3_192', tabId: 91 });
  const videoOtherTab = await jobs.startJob({ videoId: 'qT14vid0002', kind: 'video', id: '360p', tabId: 92 });
  assert.equal(audioSameTab.state, 'queued');
  assert.equal(videoOtherTab.state, 'queued');

  env.tabEvents.removed(91);
  await waitFor(5000, () => progressMessagesFor(video.jobId, 'error', 'INTERRUPTED'));
  await waitFor(5000, () => progressMessagesFor(audioSameTab.jobId, 'error', 'INTERRUPTED'));
  // Задача другой вкладки не тронута и стартует после освобождения слота.
  env.gate.release();
  await waitFor(10000, () => env.downloads.downloadCalls === 1);
  await waitFor(10000, () => env.session.get('jobs')?.length === 0);
  assert.match(env.downloads.lastProps.filename, /qT14vid0002.*\.mp4$/);
  assert.equal(progressMessagesFor(videoOtherTab.jobId, 'error'), false);
});

test('T14.5: перезагрузка вкладки ожидающей задачи снимает её, не трогая активную', async () => {
  resetEnv();
  seedPlayer('qT15vid0001', MiB);
  seedPlayer('qT15vid0002', MiB);
  const jobs = await freshJobs();

  const video = await jobs.startJob({ videoId: 'qT15vid0001', kind: 'video', id: '360p', tabId: 101 });
  await waitFor(5000, () => env.fetchCalls === 1);
  const queued = await jobs.startJob({ videoId: 'qT15vid0002', kind: 'audio', id: 'mp3_192', tabId: 102 });
  assert.equal(queued.state, 'queued');

  env.tabEvents.updated(102, { status: 'loading' });
  await waitFor(5000, () => progressMessagesFor(queued.jobId, 'error', 'INTERRUPTED'));
  const list = await jobs.getJobs('qT15vid0001');
  assert.equal(list.length, 1);
  assert.equal(list[0].jobId, video.jobId);

  // Активная задача на живой вкладке доигрывает; снятая из очереди не стартует.
  env.gate.release();
  await waitFor(10000, () => env.downloads.downloadCalls === 1);
  await waitFor(10000, () => env.session.get('jobs')?.length === 0);
  assert.match(env.downloads.lastProps.filename, /qT15vid0001.*\.mp4$/);
  assert.equal(env.tabCalls.includes('qT15vid0002'), false);
});