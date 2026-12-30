// T9.6: очистка staging на всех исходах задачи. Очередь задач в Node не
// тестировалась: здесь поддельный chrome (callback-стиль, без offscreen —
// раннеры идут напрямую), поддельный OPFS и поддельный fetch. Каждый тест
// импортирует jobs.js заново (query в specifier): состояние модуля — Map
// задач и мемоизированная loadJobs — не должно протекать между тестами.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createFile } from 'mp4box';
import { MESSAGE, PLAYER_CACHE_PREFIX } from '../src/shared/constants.js';
import { normalizePlayer } from '../src/sites/youtube/background/formats.js';

const MiB = 1024 * 1024;

const domError = (name, message = name) => {
  const error = new Error(message);
  error.name = name;
  return error;
};

// ---------------------------------------------------------------------------
// Окружение: меняется между тестами, фасады chrome/navigator/fetch читают его.
// ---------------------------------------------------------------------------
const env = {
  local: new Map(),
  session: new Map(),
  root: null,
  fetchCalls: 0,
  fetchImpl: null,
  downloads: null,
  messages: [],
  tabCalls: [],
  tabResponseFor: null,
  tabEvents: { removed: null, updated: null },
};

function resetDownloads({ searchState = 'complete' } = {}) {
  env.downloads = {
    downloadCalls: 0,
    lastProps: null,
    lastId: null,
    cancelCalls: [],
    eraseCalls: [],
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

// Хранилище с двойным контрактом: без callback — promise (прямые вызовы
// jobs.js), с callback — Chrome-стиль (promisify в diagnostics/api.js).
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
      return undefined;
    }),
  };
}

// Пойманный Chrome задаётся до первого импорта: platform.js читает namespace
// при загрузке. offscreen нет намеренно — produce() гоняет раннеры напрямую.
globalThis.chrome = {
  runtime: {
    lastError: null,
    getURL: (path) => `chrome-extension://test/${path}`,
    sendMessage: (message, cb) => {
      env.messages.push(message);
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
    erase(ids, cb) { env.downloads.eraseCalls.push(...(ids ?? [])); cb?.(undefined); },
  },
  tabs: {
    query: (_filter, cb) => cb([]),
    // PLAYER_FETCH — force-резолв плеера после FORBIDDEN (api.js → sendToTab).
    sendMessage: (_tabId, message, cb) => {
      if (message?.type === MESSAGE.PLAYER_FETCH) {
        const videoId = message.payload?.videoId;
        env.tabCalls.push({
          videoId,
          force: message.payload?.force === true,
        });
        cb?.({ ok: true, data: env.tabResponseFor?.(videoId) ?? null });
        return;
      }
      cb?.(undefined);
    },
    onCreated: { addListener() {} },
    // Последний слушатель — jobs.js (T14.5); свежие импорты перекрывают старые.
    onRemoved: { addListener: (fn) => { env.tabEvents.removed = fn; } },
    onUpdated: { addListener: (fn) => { env.tabEvents.updated = fn; } },
  },
};

// Поддельный OPFS: каталог 'staging', записи — списки чанков.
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
    seed(name) { if (!entries.has(name)) entries.set(name, { chunks: [] }); },
    async getDirectoryHandle(name, options) {
      if (name === 'staging') return staging;
      if (!options?.create) throw domError('NotFoundError', name);
      throw domError('NotFoundError', name);
    },
  };
}

// Node 26: navigator — только getter, подменяем через defineProperty.
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    get storage() {
      return { getDirectory: async () => env.root };
    },
  },
});

// fetch читается в момент вызова: одна подмена обслуживает все тесты.
// Исходный fetch (blob:-URL из opfs-копии) нужен тестам склейки.
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (...args) => env.fetchImpl(...args);

function okFetch(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  return async () => {
    env.fetchCalls += 1;
    let index = 0;
    return {
      status: 200,
      ok: true,
      headers: { get: (name) => (name === 'content-length' ? String(total) : null) },
      body: {
        getReader: () => ({
          async read() {
            if (index >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: chunks[index++] };
          },
          async cancel() {},
          releaseLock() {},
        }),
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
  };
}

function failingFetch() {
  return async () => {
    env.fetchCalls += 1;
    return {
      status: 500,
      ok: false,
      headers: { get: () => null },
      body: null,
      async arrayBuffer() { return new Uint8Array().buffer; },
    };
  };
}

function resetEnv(options) {
  env.local.clear();
  env.session.clear();
  env.fetchCalls = 0;
  env.messages = [];
  env.tabCalls = [];
  env.tabResponseFor = null;
  env.fetchImpl = okFetch([new Uint8Array(MiB)]);
  env.root = fakeRoot();
  env.tabEvents = { removed: null, updated: null };
  resetDownloads(options);
}

// Muxed-поток itag 18 (видео+аудио в одном файле, noRange): задача идёт
// через runFetch → saveFile, без mp4box и без InnerTube — player лежат
// в session-кэше до первого вызова фона.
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
      }],
    },
  }, 'IOS');
  env.session.set(`${PLAYER_CACHE_PREFIX}${videoId}`, { at: Date.now(), player });
}

// Входной MP4 через mp4box (как test/mux.test.js): валидный поток с нужным
// числом выборок, чтобы проверить склейку/повтор чанка в фоновом пути.
async function makeSourceMp4(kind, sampleCount = 5, sampleBytes = 64) {
  const out = createFile();
  const options = kind === 'video'
    ? { id: 1, timescale: 90000, hdlr: 'vide', width: 32, height: 32, type: 'avc1' }
    : { id: 2, timescale: 44100, hdlr: 'soun', channel_count: 2, samplerate: 44100, samplesize: 16, type: 'mp4a' };
  const trackId = out.addTrack(options);
  for (let i = 0; i < sampleCount; i += 1) {
    out.addSample(trackId, new Uint8Array(sampleBytes).fill(i + 1), {
      duration: 1,
      cts: 0,
      dts: i,
      is_sync: true,
    });
  }
  return new Uint8Array(await out.save('source.mp4').arrayBuffer());
}

function mediaResponse(bytes, init) {
  const match = /bytes=(\d+)-(\d+)/.exec(init?.headers?.Range ?? '');
  const start = match ? Number(match[1]) : 0;
  const end = match ? Math.min(Number(match[2]), bytes.byteLength - 1) : bytes.byteLength - 1;
  const slice = bytes.slice(start, end + 1);
  return {
    ok: true,
    status: 206,
    headers: {
      get: (name) => (name === 'content-range' ? `bytes ${start}-${end}/${bytes.byteLength}` : null),
    },
    arrayBuffer: async () => slice.buffer,
  };
}

// Сырой ответ InnerTube для force-резолва после FORBIDDEN: 1080p + 720p +
// AAC. allow1080=false моделирует исчезнувший после резолва формат.
function adaptiveRawPlayer(videoId, { video1080, video720, audio, allow1080 = true }) {
  const adaptiveFormats = [];
  if (allow1080) {
    adaptiveFormats.push({
      itag: 137,
      url: 'https://media.test/v1080',
      mimeType: 'video/mp4; codecs="avc1.640028"',
      height: 1080,
      width: 1920,
      fps: 30,
      bitrate: 5000000,
      contentLength: video1080,
      approxDurationMs: 60000,
      qualityLabel: '1080p',
    });
  }
  adaptiveFormats.push(
    {
      itag: 136,
      url: 'https://media.test/v720',
      mimeType: 'video/mp4; codecs="avc1.4d401f"',
      height: 720,
      width: 1280,
      fps: 30,
      bitrate: 2500000,
      contentLength: video720,
      approxDurationMs: 60000,
      qualityLabel: '720p',
    },
    {
      itag: 140,
      url: 'https://media.test/a140',
      mimeType: 'audio/mp4; codecs="mp4a.40.2"',
      bitrate: 128000,
      contentLength: audio,
      approxDurationMs: 60000,
    },
  );
  return {
    videoDetails: { videoId, title: 'Тестовое видео', lengthSeconds: '60' },
    streamingData: { formats: [], adaptiveFormats },
  };
}

// Форматы 1080p+720p (adaptive) и AAC/Opus для проверки, что сбой чанка не
// подменяет ни высоту видео, ни аудио-источник.
function seedAdaptiveVideoPlayer(videoId, { video1080, video720, audio }) {
  const raw = adaptiveRawPlayer(videoId, { video1080, video720, audio });
  const player = normalizePlayer(raw, 'IOS');
  env.session.set(`${PLAYER_CACHE_PREFIX}${videoId}`, { at: Date.now(), player });
  return raw;
}

function seedAudioPlayer(videoId, { aacBytes, opusBytes, aacUrl, opusUrl, lengthSeconds = 2 }) {
  const durationMs = Math.round(lengthSeconds * 1000);
  const player = normalizePlayer({
    videoDetails: { videoId, title: 'Тестовое видео', lengthSeconds: String(lengthSeconds) },
    streamingData: {
      formats: [],
      adaptiveFormats: [
        {
          itag: 140,
          url: aacUrl,
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 128000,
          contentLength: aacBytes,
          approxDurationMs: durationMs,
        },
        {
          itag: 251,
          url: opusUrl,
          mimeType: 'audio/webm; codecs="opus"',
          bitrate: 160000,
          contentLength: opusBytes,
          approxDurationMs: durationMs,
        },
      ],
    },
  }, 'IOS');
  env.session.set(`${PLAYER_CACHE_PREFIX}${videoId}`, { at: Date.now(), player });
}

function fakeAudioBuffer(seconds = 1) {
  const sampleRate = 44100;
  const length = Math.round(sampleRate * seconds);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    left[i] = 0.4 * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
    right[i] = -0.2;
  }
  return {
    numberOfChannels: 2,
    sampleRate,
    length,
    duration: seconds,
    getChannelData: (index) => (index === 0 ? left : right),
  };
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
  return import(`../src/background/jobs.js?jobs-test-${freshCount}`);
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
// Тесты
// ---------------------------------------------------------------------------

test('старт фона: prune убирает сироты и держит файлы живой задачи', async () => {
  resetEnv();
  // Сироты (задачи не дожили до терминального состояния) и файлы живой.
  for (const name of ['job-1.bin', 'job-1-payload.bin', 'job-2.bin', 'job-2-payload.bin', 'ghost.bin']) {
    env.root.seed(name);
  }
  env.session.set('jobs', [jobSnapshot({ id: 'job-2', stagingKey: 'job-2.bin' })]);

  const jobs = await freshJobs();
  const list = await jobs.getJobs('dckxYsCVUsU');

  assert.equal(list.length, 1);
  assert.equal(list[0].jobId, 'job-2');
  // Остались только файлы задачи job-2: и заявленный stagingKey, и производный
  // ключ из job id (finish ещё не было — ключ известен только после него).
  assert.deepEqual([...env.root.entries.keys()].sort(), ['job-2-payload.bin', 'job-2.bin']);
});

test('done: staged-файл удалён после сохранения', async () => {
  resetEnv();
  seedPlayer('dckxYsCVUsU', 3 * MiB);
  env.fetchImpl = okFetch([new Uint8Array(MiB), new Uint8Array(MiB), new Uint8Array(MiB)]);

  const jobs = await freshJobs();
  const start = await jobs.startJob({ videoId: 'dckxYsCVUsU', kind: 'video', id: '360p' });
  assert.match(start.jobId, /^job-\d+-\d+$/);

  // Терминал виден по storage.session: flushSave в finally пишет список
  // активных задач — после done он пуст.
  await waitFor(15000, () => {
    const saved = env.session.get('jobs');
    return saved?.length === 0 && env.downloads.downloadCalls === 1 && env.root.entries.size === 0;
  });

  assert.equal(env.downloads.lastProps.url.startsWith('blob:'), true);
  assert.match(env.downloads.lastProps.filename, /dckxYsCVUsU.*\.mp4$/);
});

test('error: staged-файл удалён раннером при сетевом сбое', async () => {
  resetEnv();
  seedPlayer('dckxYsCVUsU', MiB);
  env.fetchImpl = failingFetch();

  const jobs = await freshJobs();
  const start = await jobs.startJob({ videoId: 'dckxYsCVUsU', kind: 'video', id: '360p' });

  // runFetch сам снимает свой staged-файл при ошибке; терминал — по session.
  await waitFor(15000, () => {
    const saved = env.session.get('jobs');
    return (
      saved?.length === 0 &&
      env.fetchCalls >= 1 &&
      env.downloads.downloadCalls === 0 &&
      env.root.entries.size === 0
    );
  });
  assert.match(start.jobId, /^job-\d+-\d+$/);
});

test('cancel в окне сохранения: файл убран, downloads.cancel вызван', async () => {
  resetEnv({ searchState: 'in_progress' });
  seedPlayer('dckxYsCVUsU', MiB);
  env.fetchImpl = okFetch([new Uint8Array(MiB)]);

  const jobs = await freshJobs();
  const start = await jobs.startJob({ videoId: 'dckxYsCVUsU', kind: 'video', id: '360p' });

  // Save начался: download запущен, staged-файл на месте (ключ уже известен).
  await waitFor(15000, () => env.downloads.downloadCalls === 1);
  assert.equal(env.root.entries.size, 1);

  const result = await jobs.cancelJob(start.jobId);
  assert.equal(result.cancelled, true);
  // Файл удалён до/вместе с cancel, не позже (T9.6).
  assert.equal(env.root.entries.size, 0);
  assert.deepEqual(env.downloads.cancelCalls, [env.downloads.lastId]);

  // Хвост задачи доигрывает асинхронно: активных в session больше нет.
  await waitFor(15000, () => env.session.get('jobs')?.length === 0);
  assert.equal(env.root.entries.size, 0);
});

test('offscreen done без задачи в памяти: файл удалён по ключу из payload', async () => {
  resetEnv();
  // Живая задача держит свой файл от prune; сирота 'job-gone.bin' заявлена
  // чужим stagingKey — её убери только ветка ignored в handleOffscreenDone.
  env.session.set('jobs', [jobSnapshot({ id: 'job-other', state: 'downloading', stagingKey: 'job-gone.bin' })]);
  env.root.seed('job-gone.bin');

  const jobs = await freshJobs();
  const result = await jobs.handleOffscreenDone({
    jobId: 'job-gone',
    blobUrl: 'blob:orphan',
    key: 'job-gone.bin',
    sizeBytes: 1,
  });

  assert.equal(result.ignored, true);
  assert.equal(env.root.entries.size, 0);
});

test('пробуждение после сна SW: сохранение доведено, файл удалён', async () => {
  resetEnv();
  env.root.seed('job-r.bin');
  env.session.set('jobs', [jobSnapshot({ id: 'job-r', stagingKey: 'job-r.bin' })]);

  const jobs = await freshJobs();
  const result = await jobs.handleOffscreenDone({
    jobId: 'job-r',
    blobUrl: 'blob:fake',
    key: 'job-r.bin',
    sizeBytes: 3,
  });

  assert.equal(result.resumed, true);
  assert.equal(env.downloads.downloadCalls, 1);
  assert.equal(env.downloads.lastProps.url, 'blob:fake');
  // Файл удалён в finally восстановленного прогона.
  assert.equal(env.root.entries.size, 0);
});

test('pipeline failed после сна SW: ошибка в session, staged-файлы удалены', async () => {
  resetEnv();
  env.root.seed('job-f.bin');
  env.root.seed('job-f-payload.bin');
  env.session.set('jobs', [jobSnapshot({
    id: 'job-f',
    state: 'downloading',
    progress: 40,
    stage: 'downloading',
    stagingKey: 'job-f.bin',
    blobUrl: 'blob:stale',
  })]);

  const revoked = [];
  const originalRevoke = globalThis.URL.revokeObjectURL;
  globalThis.URL.revokeObjectURL = (url) => revoked.push(url);
  try {
    const jobs = await freshJobs();
    const result = await jobs.handleOffscreenFailed({
      jobId: 'job-f',
      error: { code: 'NETWORK', message: 'boom' },
    });
    assert.equal(result.ignored, false);
    assert.equal(env.root.entries.size, 0);
    assert.deepEqual(revoked, ['blob:stale']);
    // Терминальная задача не живая: в storage.session остаётся пустой список,
    // UI не видит вечный busy.
    await waitFor(2000, () => env.session.get('jobs')?.length === 0);
    assert.equal((await jobs.getJobs('dckxYsCVUsU')).length, 0);
  } finally {
    globalThis.URL.revokeObjectURL = originalRevoke;
  }
});

// T15.1: граница лимита видео в startJob — ровно 2,5 ГиБ проходит проверку
// (задача стартует и падает уже на сети), плюс один байт — отказ TOO_BIG
// до первого байта загрузки. Свои videoId у каждого теста: memoryCache в
// api.js живёт между freshJobs() (импортируется без query), и чужой плеер
// в кэше подменил бы сид.
test('startJob: видео ровно 2,5 ГиБ проходит проверку лимита', async () => {
  resetEnv();
  seedPlayer('exactLim001', 2.5 * 1024 * 1024 * 1024);
  env.fetchImpl = failingFetch();

  const jobs = await freshJobs();
  const start = await jobs.startJob({ videoId: 'exactLim001', kind: 'video', id: '360p' });
  assert.match(start.jobId, /^job-\d+-\d+$/);

  // Терминал — когда flushSave записал пустой список задач после сетевого
  // сбоя: до этого ключа в session нет, поэтому ждём именно undefined → [].
  await waitFor(15000, () => {
    const saved = env.session.get('jobs');
    return saved !== undefined && saved.length === 0 && env.fetchCalls >= 1;
  });
});

test('startJob: видео сверх 2,5 ГиБ отклоняется TOO_BIG, fetch не вызывается', async () => {
  resetEnv();
  seedPlayer('overLim0001', 2.5 * 1024 * 1024 * 1024 + 1);

  const jobs = await freshJobs();
  await assert.rejects(
    () => jobs.startJob({ videoId: 'overLim0001', kind: 'video', id: '360p' }),
    (error) => {
      assert.equal(error.code, 'TOO_BIG');
      assert.match(error.message, /2,5 ГБ/);
      return true;
    },
  );
  assert.equal(env.fetchCalls, 0);
});

// T15.1: аудио-границы в startJob. MP3 192 — 24 байта на мс: 67 108 864 мс дают
// ровно 1,5 ГиБ (по размеру проходит, но режется лимитом длительности 2 ч);
// +1 мс (+24 байта) — уже TOO_BIG (проверяется до TOO_LONG).
test('startJob: аудио сверх 1,5 ГиБ отклоняется TOO_BIG, fetch не вызывается', async () => {
  resetEnv();
  seedAudioPlayer('overAud0001', {
    aacBytes: 1024,
    opusBytes: 1024,
    aacUrl: 'https://media.test/aac',
    opusUrl: 'https://media.test/opus',
    lengthSeconds: 67108.865,
  });

  const jobs = await freshJobs();
  await assert.rejects(
    () => jobs.startJob({ videoId: 'overAud0001', kind: 'audio', id: 'mp3_192' }),
    (error) => {
      assert.equal(error.code, 'TOO_BIG');
      assert.match(error.message, /1,5 ГБ/);
      return true;
    },
  );
  assert.equal(env.fetchCalls, 0);
});

test('startJob: MP3 длиннее 2 ч отклоняется TOO_LONG, fetch не вызывается', async () => {
  resetEnv();
  seedAudioPlayer('longAud0001', {
    aacBytes: 1024,
    opusBytes: 1024,
    aacUrl: 'https://media.test/aac',
    opusUrl: 'https://media.test/opus',
    lengthSeconds: 7201,
  });

  const jobs = await freshJobs();
  await assert.rejects(
    () => jobs.startJob({ videoId: 'longAud0001', kind: 'audio', id: 'mp3_128' }),
    (error) => {
      assert.equal(error.code, 'TOO_LONG');
      return true;
    },
  );
  assert.equal(env.fetchCalls, 0);
});

// Порог 2 ч включительный: 7200 с — ещё не TOO_LONG (и размер mp3_320
// 288 МБ < 1,5 ГиБ), поэтому задача стартует.
test('startJob: MP3 ровно 2 ч проходит проверку длительности', async () => {
  resetEnv();
  seedAudioPlayer('exact2h0001', {
    aacBytes: 1024,
    opusBytes: 1024,
    aacUrl: 'https://media.test/aac',
    opusUrl: 'https://media.test/opus',
    lengthSeconds: 7200,
  });
  env.fetchImpl = failingFetch();

  const jobs = await freshJobs();
  const start = await jobs.startJob({ videoId: 'exact2h0001', kind: 'audio', id: 'mp3_320' });
  assert.match(start.jobId, /^job-\d+-\d+$/);
  await waitFor(15000, () => {
    const saved = env.session.get('jobs');
    return saved !== undefined && saved.length === 0 && env.fetchCalls >= 1;
  });
});

// T14.5: состояние processing выставляется на склейке (mux ≥ 75 %) и на
// кодировании MP3 (mp3 ≥ 40 %), saving не перебивается прогрессом пайплайна.
test('T14.5: прогресс склейки переводит downloading → processing', async () => {
  resetEnv();
  env.session.set('jobs', [jobSnapshot({
    id: 'job-proc-mux',
    state: 'downloading',
    progress: 10,
    stage: 'mux',
    createdAt: Date.now(),
    sequence: 1,
  })]);
  const jobs = await freshJobs();
  jobs.setJobTimings({ zombieMs: 5000, checkMs: 25 });

  await jobs.handlePipelineProgress({ jobId: 'job-proc-mux', progress: 60 });
  assert.equal((await jobs.getJobs('dckxYsCVUsU'))[0]?.state, 'downloading');
  await jobs.handlePipelineProgress({ jobId: 'job-proc-mux', progress: 75 });
  assert.equal((await jobs.getJobs('dckxYsCVUsU'))[0]?.state, 'processing');
  await jobs.handlePipelineProgress({ jobId: 'job-proc-mux', progress: 90 });
  assert.equal((await jobs.getJobs('dckxYsCVUsU'))[0]?.state, 'processing');
  await jobs.cancelJob('job-proc-mux');
});

test('T14.5: прогресс MP3 переводит downloading → processing, saving остаётся saving', async () => {
  resetEnv();
  env.session.set('jobs', [
    jobSnapshot({
      id: 'job-proc-mp3',
      kind: 'audio',
      optionId: 'mp3_192',
      label: 'MP3 192',
      state: 'downloading',
      progress: 10,
      stage: 'mp3',
      createdAt: Date.now(),
      sequence: 1,
    }),
    jobSnapshot({
      id: 'job-saving',
      state: 'saving',
      progress: 96,
      stage: 'saving',
      createdAt: Date.now(),
      sequence: 2,
    }),
  ]);
  const jobs = await freshJobs();
  jobs.setJobTimings({ zombieMs: 5000, checkMs: 25 });

  await jobs.handlePipelineProgress({ jobId: 'job-proc-mp3', progress: 39 });
  const before = await jobs.getJobs('dckxYsCVUsU');
  assert.equal(before.find((job) => job.jobId === 'job-proc-mp3')?.state, 'downloading');
  await jobs.handlePipelineProgress({ jobId: 'job-proc-mp3', progress: 40 });
  const after = await jobs.getJobs('dckxYsCVUsU');
  assert.equal(after.find((job) => job.jobId === 'job-proc-mp3')?.state, 'processing');
  // saving — терминальная стадия сохранения: поздний прогресс её не сбрасывает.
  await jobs.handlePipelineProgress({ jobId: 'job-saving', progress: 97 });
  assert.equal(
    (await jobs.getJobs('dckxYsCVUsU')).find((job) => job.jobId === 'job-saving')?.state,
    'saving',
  );
  await jobs.cancelJob('job-proc-mp3');
  await jobs.cancelJob('job-saving');
});

test('T14.6: четыре сбоя на 1080p повторяются, высота и аудио-источник те же', async () => {
  resetEnv();
  const videoBytes = await makeSourceMp4('video', 600, 2048);
  const audioBytes = await makeSourceMp4('audio', 300, 1024);
  const video720 = await makeSourceMp4('video', 30, 64);
  seedAdaptiveVideoPlayer('net1080ok01', {
    video1080: videoBytes.byteLength,
    video720: video720.byteLength,
    audio: audioBytes.byteLength,
  });
  const media = new Map([
    ['https://media.test/v1080', videoBytes],
    ['https://media.test/v720', video720],
    ['https://media.test/a140', audioBytes],
  ]);
  let failuresLeft = 4;
  const requested = [];
  env.fetchImpl = async (url, init = {}) => {
    const key = String(url);
    if (key.startsWith('blob:')) return realFetch(key, init);
    requested.push({ url: key, range: init.headers?.Range ?? null });
    const bytes = media.get(key);
    if (!bytes) throw new TypeError('Failed to fetch');
    const match = /bytes=(\d+)-(\d+)/.exec(init.headers?.Range ?? '');
    const start = match ? Number(match[1]) : 0;
    // Сбой в середине 1080p-потока (после первого МиБ), четыре раза подряд:
    // старый бюджет 4 попытки его бы не пережил.
    if (key === 'https://media.test/v1080' && start > 0 && failuresLeft > 0) {
      failuresLeft -= 1;
      throw new TypeError('Failed to fetch');
    }
    return mediaResponse(bytes, init);
  };

  const jobs = await freshJobs();
  const start = await jobs.startJob({ videoId: 'net1080ok01', kind: 'video', id: '1080p' });
  assert.match(start.jobId, /^job-\d+-\d+$/);
  await waitFor(15000, () => (
    env.downloads.downloadCalls === 1 &&
    env.session.get('jobs')?.length === 0 &&
    env.root.entries.size === 0
  ));

  assert.equal(failuresLeft, 0, 'сбой случился четыре раза до успеха');
  assert.ok(
    requested.some(({ url, range }) => url === 'https://media.test/v1080' && /^bytes=1048576-/.test(range ?? '')),
    'повторялся именно второй чанк 1080p',
  );
  assert.ok(!requested.some(({ url }) => url === 'https://media.test/v720'), '720p не запрашивался');
  assert.match(env.downloads.lastProps.filename, /\[net1080ok01\] 1080p\.mp4$/);
});

test('T14.6: исчерпание сети на 1080p — NETWORK с деталями, без выдачи 720p', async () => {
  resetEnv();
  seedAdaptiveVideoPlayer('net1080bad1', {
    video1080: 2 * MiB,
    video720: 2 * MiB,
    audio: MiB,
  });
  const requested = [];
  env.fetchImpl = async (url, init = {}) => {
    requested.push({ url: String(url), range: init.headers?.Range ?? null });
    throw new TypeError('Failed to fetch');
  };

  const jobs = await freshJobs();
  const start = await jobs.startJob({ videoId: 'net1080bad1', kind: 'video', id: '1080p' });
  const terminal = await waitFor(15000, () => env.messages.find((message) => (
    message?.type === MESSAGE.JOB_PROGRESS &&
    message.payload?.jobId === start.jobId &&
    message.payload?.state === 'error'
  )));
  assert.equal(terminal.payload.error.code, 'NETWORK');
  assert.equal(terminal.payload.error.details.offset, 0);
  assert.equal(terminal.payload.error.details.end, MiB - 1);
  assert.equal(terminal.payload.error.details.attempt, 8);
  assert.equal(terminal.payload.error.details.phase, 'request');
  assert.equal(terminal.payload.error.details.errorName, 'TypeError');
  assert.equal(env.downloads.downloadCalls, 0, 'нижнее качество не скачивалось');
  assert.equal(requested.length, 8, 'бюджет повторов — 8 попыток');
  assert.ok(requested.every(({ url }) => url === 'https://media.test/v1080'));
  assert.ok(!requested.some(({ url }) => url === 'https://media.test/v720'));
  await waitFor(2000, () => env.session.get('jobs')?.length === 0);
});

test('T14.6: сбой чанка MP3 320 не меняет битрейт и аудио-источник', async () => {
  resetEnv();
  const aacBytes = new Uint8Array(2 * MiB + 37).fill(7);
  const aacUrl = 'https://media.test/aac140';
  const opusUrl = 'https://media.test/opus251';
  const opusBytes = new Uint8Array(512 * 1024).fill(5);
  seedAudioPlayer('netMp332001', {
    aacBytes: aacBytes.byteLength,
    opusBytes: opusBytes.byteLength,
    aacUrl,
    opusUrl,
  });
  const originalOffline = globalThis.OfflineAudioContext;
  globalThis.OfflineAudioContext = class {
    async decodeAudioData() {
      return fakeAudioBuffer(1);
    }
  };
  const requested = [];
  let failuresLeft = 2;
  env.fetchImpl = async (url, init = {}) => {
    const key = String(url);
    if (key.startsWith('blob:')) return realFetch(key, init);
    requested.push({ url: key, range: init.headers?.Range ?? null });
    if (key === opusUrl) throw new TypeError('opus не должен запрашиваться');
    if (key !== aacUrl) throw new TypeError('Failed to fetch');
    const match = /bytes=(\d+)-(\d+)/.exec(init.headers?.Range ?? '');
    const start = match ? Number(match[1]) : 0;
    if (start > 0 && failuresLeft > 0) {
      failuresLeft -= 1;
      throw new TypeError('Failed to fetch');
    }
    return mediaResponse(aacBytes, init);
  };

  try {
    const jobs = await freshJobs();
    const start = await jobs.startJob({ videoId: 'netMp332001', kind: 'audio', id: 'mp3_320' });
    assert.match(start.jobId, /^job-\d+-\d+$/);
    await waitFor(15000, () => (
      env.downloads.downloadCalls === 1 &&
      env.session.get('jobs')?.length === 0 &&
      env.root.entries.size === 0
    ));

    assert.equal(failuresLeft, 0, 'сбой второго чанка случился дважды');
    assert.ok(
      requested.some(({ url, range }) => url === aacUrl && /^bytes=1048576-/.test(range ?? '')),
      'повторялся именно текущий чанк AAC-источника',
    );
    assert.ok(!requested.some(({ url }) => url === opusUrl), 'Opus-источник не подменял AAC');
    assert.match(env.downloads.lastProps.filename, /\[netMp332001\] MP3 320\.mp3$/);
  } finally {
    globalThis.OfflineAudioContext = originalOffline;
  }
});

test('T14.6: FORBIDDEN — один force-резолв и продолжение того же 1080p', async () => {
  resetEnv();
  const videoBytes = await makeSourceMp4('video', 30, 1024);
  const audioBytes = await makeSourceMp4('audio', 20, 1024);
  const raw = seedAdaptiveVideoPlayer('net403re001', {
    video1080: videoBytes.byteLength,
    video720: 2 * MiB,
    audio: audioBytes.byteLength,
  });
  env.tabResponseFor = () => ({ client: 'IOS', data: raw });
  let forbiddenLeft = 1;
  const requested = [];
  env.fetchImpl = async (url, init = {}) => {
    const key = String(url);
    if (key.startsWith('blob:')) return realFetch(key, init);
    requested.push({ url: key, range: init.headers?.Range ?? null });
    const bytes = key === 'https://media.test/v1080' ? videoBytes : audioBytes;
    if (key === 'https://media.test/v1080' && forbiddenLeft > 0) {
      forbiddenLeft -= 1;
      return {
        ok: false,
        status: 403,
        headers: { get: () => null },
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    }
    if (key !== 'https://media.test/v1080' && key !== 'https://media.test/a140') {
      throw new TypeError('неожиданный URL');
    }
    return mediaResponse(bytes, init);
  };

  const jobs = await freshJobs();
  const start = await jobs.startJob({
    videoId: 'net403re001',
    kind: 'video',
    id: '1080p',
    tabId: 77,
  });
  await waitFor(15000, () => (
    env.downloads.downloadCalls === 1 &&
    env.session.get('jobs')?.length === 0 &&
    env.root.entries.size === 0
  ));

  assert.equal(forbiddenLeft, 0);
  assert.deepEqual(env.tabCalls, [{ videoId: 'net403re001', force: true }]);
  assert.equal(requested.filter(({ url }) => url === 'https://media.test/v1080').length, 2);
  assert.ok(!requested.some(({ url }) => url === 'https://media.test/v720'), '720p не подставлен');
  assert.match(env.downloads.lastProps.filename, /\[net403re001\] 1080p\.mp4$/);
  const jobsNow = await jobs.getJobs('net403re001');
  assert.equal(jobsNow.length, 0);
  assert.ok(start.jobId);
});

test('T14.6: FORBIDDEN и формат исчез после резолва — NO_FORMATS, без 720p', async () => {
  resetEnv();
  const rawWith1080 = seedAdaptiveVideoPlayer('net403gon01', {
    video1080: 2 * MiB,
    video720: 2 * MiB,
    audio: MiB,
  });
  const rawWithout1080 = adaptiveRawPlayer('net403gon01', {
    video1080: 2 * MiB,
    video720: 2 * MiB,
    audio: MiB,
    allow1080: false,
  });
  assert.notEqual(rawWith1080, rawWithout1080);
  env.tabResponseFor = () => ({ client: 'IOS', data: rawWithout1080 });
  const requested = [];
  env.fetchImpl = async (url, init = {}) => {
    requested.push({ url: String(url), range: init.headers?.Range ?? null });
    return {
      ok: false,
      status: 403,
      headers: { get: () => null },
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };

  const jobs = await freshJobs();
  const start = await jobs.startJob({
    videoId: 'net403gon01',
    kind: 'video',
    id: '1080p',
    tabId: 78,
  });
  const terminal = await waitFor(15000, () => env.messages.find((message) => (
    message?.type === MESSAGE.JOB_PROGRESS &&
    message.payload?.jobId === start.jobId &&
    message.payload?.state === 'error'
  )));
  assert.equal(terminal.payload.error.code, 'NO_FORMATS');
  assert.equal(env.downloads.downloadCalls, 0);
  assert.ok(!requested.some(({ url }) => url === 'https://media.test/v720'));
  assert.ok(!requested.some(({ url }) => url === 'https://media.test/a140'));
  await waitFor(2000, () => env.session.get('jobs')?.length === 0);
});

test('T17.2: FORBIDDEN после сна SW — один force-резолв, тот же 1080p, файл сохранён', async () => {
  resetEnv();
  const videoBytes = await makeSourceMp4('video', 30, 1024);
  const audioBytes = await makeSourceMp4('audio', 20, 1024);
  const videoId = 'net403resum';
  const raw = adaptiveRawPlayer(videoId, {
    video1080: videoBytes.byteLength,
    video720: 2 * MiB,
    audio: audioBytes.byteLength,
  });
  env.tabResponseFor = () => ({ client: 'IOS', data: raw });
  const requested = [];
  env.fetchImpl = async (url, init = {}) => {
    const key = String(url);
    if (key.startsWith('blob:')) return realFetch(key, init);
    requested.push({ url: key, range: init.headers?.Range ?? null });
    const bytes = key === 'https://media.test/v1080' ? videoBytes
      : key === 'https://media.test/a140' ? audioBytes : null;
    if (!bytes) throw new TypeError('неожиданный URL');
    return mediaResponse(bytes, init);
  };

  // Снимок пережил сон SW: задача downloading без in-memory pendingTasks.
  env.session.set('jobs', [jobSnapshot({
    id: 'job-403-resume',
    videoId,
    kind: 'video',
    optionId: '1080p',
    label: '1080p',
    state: 'downloading',
    progress: 13,
    stage: 'mux',
    tabId: 55,
  })]);

  const jobs = await freshJobs();
  const result = await jobs.handleOffscreenFailed({
    jobId: 'job-403-resume',
    error: { code: 'FORBIDDEN', message: 'медиа: HTTP 403' },
  });
  assert.equal(result.retried, true);
  await waitFor(15000, () => (
    env.downloads.downloadCalls === 1 &&
    env.session.get('jobs')?.length === 0 &&
    env.root.entries.size === 0
  ));

  assert.deepEqual(env.tabCalls, [{ videoId, force: true }]);
  assert.ok(requested.some(({ url }) => url === 'https://media.test/v1080'));
  assert.ok(requested.some(({ url }) => url === 'https://media.test/a140'));
  assert.ok(!requested.some(({ url }) => url === 'https://media.test/v720'), '720p не подставлен');
  assert.match(env.downloads.lastProps.filename, /\[net403resum\] 1080p\.mp4$/);
});

test('T14.5: закрытие вкладки в окне saving не прерывает сохранение', async () => {
  resetEnv({ searchState: 'in_progress' });
  seedPlayer('saveTab0001', MiB);
  env.fetchImpl = okFetch([new Uint8Array(MiB)]);
  const jobs = await freshJobs();

  const start = await jobs.startJob({
    videoId: 'saveTab0001',
    kind: 'video',
    id: '360p',
    tabId: 901,
  });
  await waitFor(15000, () => env.downloads.downloadCalls === 1);
  assert.equal((await jobs.getJobs('saveTab0001'))[0]?.state, 'saving');

  // Сохранение идёт в фоне через downloads API — страница ему уже не нужна.
  env.tabEvents.removed(901);
  await new Promise((resolve) => setTimeout(resolve, 80));
  const still = await jobs.getJobs('saveTab0001');
  assert.equal(still.length, 1);
  assert.equal(still[0].state, 'saving');

  // Доводим до терминала отменой, чтобы не держать таймеры и файл.
  await jobs.cancelJob(start.jobId);
  await waitFor(15000, () => env.session.get('jobs')?.length === 0);
  assert.equal(env.root.entries.size, 0);
});