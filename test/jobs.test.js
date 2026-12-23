// T9.6: очистка staging на всех исходах задачи. Очередь задач в Node не
// тестировалась: здесь поддельный chrome (callback-стиль, без offscreen —
// раннеры идут напрямую), поддельный OPFS и поддельный fetch. Каждый тест
// импортирует jobs.js заново (query в specifier): состояние модуля — Map
// задач и мемоизированная loadJobs — не должно протекать между тестами.
import assert from 'node:assert/strict';
import test from 'node:test';
import { PLAYER_CACHE_PREFIX } from '../src/shared/constants.js';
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
    sendMessage: (_message, cb) => { cb?.(undefined); },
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
    sendMessage: (_tabId, _message, cb) => cb?.(undefined),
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

// T10.1: граница лимита видео в startJob — ровно 2 ГиБ проходит проверку
// (задача стартует и падает уже на сети), плюс один байт — отказ TOO_BIG
// до первого байта загрузки. Свои videoId у каждого теста: memoryCache в
// api.js живёт между freshJobs() (импортируется без query), и чужой плеер
// в кэше подменил бы сид.
test('startJob: видео ровно 2 ГиБ проходит проверку лимита', async () => {
  resetEnv();
  seedPlayer('exactLim001', 2 * 1024 * 1024 * 1024);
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

test('startJob: видео сверх 2 ГиБ отклоняется TOO_BIG, fetch не вызывается', async () => {
  resetEnv();
  seedPlayer('overLim0001', 2 * 1024 * 1024 * 1024 + 1);

  const jobs = await freshJobs();
  await assert.rejects(
    () => jobs.startJob({ videoId: 'overLim0001', kind: 'video', id: '360p' }),
    (error) => {
      assert.equal(error.code, 'TOO_BIG');
      assert.match(error.message, /2 ГБ/);
      return true;
    },
  );
  assert.equal(env.fetchCalls, 0);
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