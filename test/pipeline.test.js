// T14.3: медиа-пайплайн исполняется в content script (page origin), а
// staged-файл пишется в контексте расширения через мост STAGED_* (в Chrome —
// offscreen, в Firefox — background page). Здесь модуль pipeline.js работает
// поверх единого канала сообщений; роль хоста играет настоящий
// background/stage-host.js с поддельными OPFS и blob:-URL.
import assert from 'node:assert/strict';
import test from 'node:test';
import { MESSAGE } from '../src/shared/constants.js';
import { ERROR_CODES, toErrorPayload } from '../src/shared/errors.js';

const domError = (name, message = name) => {
  const error = new Error(message);
  error.name = name;
  return error;
};

// --- Поддельный OPFS + реестр blob:-URL -----------------------------------
function fakeStorage() {
  const entries = new Map();
  const dir = {
    async getFileHandle(name, options) {
      if (!entries.has(name)) {
        if (!options?.create) throw domError('NotFoundError', name);
        entries.set(name, { chunks: [], closed: false, aborted: false });
      }
      const entry = entries.get(name);
      return {
        async createWritable() {
          entry.chunks = [];
          entry.closed = false;
          return {
            async write(chunk) {
              entry.chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
            },
            async close() {
              entry.closed = true;
            },
            async abort() {
              entry.aborted = true;
              entry.closed = true;
            },
          };
        },
        async getFile() {
          if (!entry.closed) throw domError('NoModificationAllowedError');
          return new File(entry.chunks, name);
        },
      };
    },
    async removeEntry(name) {
      if (!entries.delete(name)) throw domError('NotFoundError', name);
    },
    async *keys() {
      yield* entries.keys();
    },
  };
  return {
    entries,
    root: {
      async getDirectoryHandle(name, options) {
        assert.equal(name, 'staging');
        assert.equal(options?.create, true);
        return dir;
      },
    },
  };
}

const storage = fakeStorage();
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    storage: {
      getDirectory: async () => storage.root,
    },
  },
});

const blobs = new Map();
let blobSeq = 0;
URL.createObjectURL = (file) => {
  const url = `blob:test/${(blobSeq += 1)}`;
  blobs.set(url, file);
  return url;
};
URL.revokeObjectURL = (url) => blobs.delete(url);

function readerOf(bytes, chunkSize) {
  let position = 0;
  return {
    async read() {
      if (position >= bytes.byteLength) return { done: true, value: undefined };
      const end = Math.min(position + chunkSize, bytes.byteLength);
      const view = bytes.subarray(position, end);
      position = end;
      return { done: false, value: view };
    },
    async cancel() {},
    releaseLock() {},
  };
}

const media = new Map();
function chunksResponse(chunks, { total } = {}) {
  const size = chunks.reduce((sum, part) => sum + part.byteLength, 0);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of chunks) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name) => (name === 'content-length' ? String(total ?? size) : null),
    },
    body: { getReader: () => readerOf(bytes, 4096) },
    arrayBuffer: async () => bytes.buffer,
  };
}

globalThis.fetch = async (url, init = {}) => {
  const key = String(url);
  if (key.startsWith('blob:')) {
    const file = blobs.get(key);
    if (!file) return { ok: false, status: 404, headers: { get: () => null } };
    const bytes = new Uint8Array(await file.arrayBuffer());
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: { getReader: () => readerOf(bytes, 3) },
    };
  }
  const entry = media.get(key);
  if (!entry) throw new TypeError('Failed to fetch');
  if (typeof entry === 'function') return entry(init);
  return chunksResponse(entry);
};

// --- Поддельный единый канал сообщений (content → background) --------------
const state = {
  messages: [],
  onMessage: null,
  doneWaiters: [],
};
globalThis.chrome = {
  runtime: {
    lastError: null,
    getURL: (path) => `chrome-extension://test/${path}`,
    onMessage: { addListener() {} },
    sendMessage(message, cb) {
      state.messages.push(message);
      const type = message?.type;
      const send = (value) =>
        Promise.resolve(value).then(
          (data) => cb?.({ ok: true, data }),
          (error) => cb?.({ ok: false, error: toErrorPayload(error) }),
        );
      if (type === MESSAGE.PIPELINE_DONE || type === MESSAGE.PIPELINE_FAILED) {
        send({ delivered: true });
        for (const waiter of state.doneWaiters.splice(0)) waiter();
        return;
      }
      if (type === MESSAGE.PIPELINE_PROGRESS) {
        send({ updated: true });
        return;
      }
      if (typeof type === 'string' && type.startsWith('staged_')) {
        send(state.onMessage ? state.onMessage(message) : { ignored: true });
        return;
      }
      send(null);
    },
  },
  storage: { local: { get() {}, set() {} }, session: { get() {}, set() {} } },
  tabs: {
    query: (_filter, cb) => cb([]),
    sendMessage: (_tabId, _message, cb) => cb?.(undefined),
    onCreated: { addListener() {} },
    onRemoved: { addListener() {} },
    onUpdated: { addListener() {} },
  },
};

const stageHost = await import('../src/background/stage-host.js');
const pipeline = await import('../src/sites/youtube/content/pipeline.js');
state.onMessage = (message) => stageHost.handleStageMessage(message);

const MiB = 1024 * 1024;

function concat(chunks) {
  const total = chunks.reduce((sum, part) => sum + part.byteLength, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

async function waitFor(timeoutMs, predicate) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor: таймаут');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function reset() {
  state.messages.length = 0;
  storage.entries.clear();
  blobs.clear();
  media.clear();
}

test('staged-мост: open/write/finish/copy/cancel/release в контексте хоста', async () => {
  reset();
  const staged = pipeline.createRemoteStaged();
  const payload = await staged.open('job-copy-payload');
  await payload.write(new Uint8Array([1, 2, 3, 4, 5]));
  const final = await staged.open('job-copy');
  await final.write(new Uint8Array([9, 9]));

  const copied = await payload.copyTo(final);
  assert.equal(copied.key, 'job-copy.bin');
  assert.equal(copied.sizeBytes, 5, 'copyTo отдаёт размер payload-файла');

  const result = await final.finish({ mimeType: 'video/mp4' });
  assert.equal(result.key, 'job-copy.bin');
  assert.equal(result.sizeBytes, 7);
  assert.equal(blobs.get(result.blobUrl).type, 'video/mp4');
  assert.deepEqual([...storage.entries.keys()], ['job-copy.bin']);
  assert.deepEqual(
    [...concat(storage.entries.get('job-copy.bin').chunks)],
    [9, 9, 1, 2, 3, 4, 5],
    'payload дописан после заголовка; исходный payload удалён',
  );

  final.release();
  await waitFor(2000, () => stageHost.stageHandleCount() === 0);

  const doomed = await staged.open('job-cancel');
  await doomed.write(new Uint8Array([1]));
  assert.equal(await doomed.cancel(), true);
  assert.equal(storage.entries.has('job-cancel.bin'), false);
});

test('pipeline: runFetch в content script пишет через STAGED_* и отдаёт PIPELINE_DONE', async () => {
  reset();
  const total = 2 * MiB;
  const bytes = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) bytes[i] = (i * 13 + 5) % 256;
  media.set('https://media/test', [bytes.subarray(0, MiB), bytes.subarray(MiB)]);

  const started = await pipeline.startPipeline({
    jobId: 'job-pipe-fetch',
    kind: 'fetch',
    payload: {
      url: 'https://media/test',
      contentLength: total,
      noRange: true,
    },
  });
  assert.deepEqual(started, { started: true, jobId: 'job-pipe-fetch' });

  const done = await waitFor(5000, () =>
    state.messages.find(
      (message) =>
        message.type === MESSAGE.PIPELINE_DONE && message.payload?.jobId === 'job-pipe-fetch',
    ),
  );
  assert.equal(done.payload.key, 'job-pipe-fetch.bin');
  assert.equal(done.payload.sizeBytes, total);
  assert.equal(blobs.get(done.payload.blobUrl).type, 'video/mp4');
  assert.deepEqual(
    concat(storage.entries.get('job-pipe-fetch.bin').chunks),
    bytes,
    'байты на диске совпадают с потоком',
  );

  const progress = state.messages
    .filter((message) => message.type === MESSAGE.PIPELINE_PROGRESS)
    .map((message) => message.payload.progress);
  assert.ok(progress.length > 0, 'прогресс дошёл до фона');
  assert.ok(progress.every((value) => value >= 0 && value <= 95), 'раннер не выходит за 0–95 %');
  for (let i = 1; i < progress.length; i += 1) {
    assert.ok(progress[i] >= progress[i - 1], 'прогресс монотонен');
  }
  await waitFor(2000, () => pipeline.pipelineTaskCount() === 0 && stageHost.stageHandleCount() === 0);

  media.delete('https://media/test');
  assert.equal(storage.entries.has('job-pipe-fetch.bin'), true, 'финальный файл ждёт сохранения/уборки');
});

test('pipeline: отмена рвёт fetch, удаляет staged-файл и шлёт PIPELINE_FAILED(CANCELLED)', async () => {
  reset();
  let fetchStarted;
  const started = new Promise((resolve) => { fetchStarted = resolve; });
  media.set('https://media/hang', (init) => new Promise((_resolve, reject) => {
    fetchStarted();
    const signal = init?.signal;
    const abort = () => {
      const error = domError('AbortError', 'aborted');
      reject(error);
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  }));

  await pipeline.startPipeline({
    jobId: 'job-pipe-cancel',
    kind: 'fetch',
    payload: { url: 'https://media/hang', contentLength: 100, noRange: true },
  });
  await started;

  assert.deepEqual(pipeline.cancelPipeline({ jobId: 'job-pipe-cancel' }), { cancelled: true });
  const failed = await waitFor(3000, () =>
    state.messages.find(
      (message) =>
        message.type === MESSAGE.PIPELINE_FAILED && message.payload?.jobId === 'job-pipe-cancel',
    ),
  );
  assert.equal(failed.payload.error.code, ERROR_CODES.CANCELLED);
  await waitFor(2000, () => pipeline.pipelineTaskCount() === 0 && stageHost.stageHandleCount() === 0);
  assert.equal(storage.entries.has('job-pipe-cancel.bin'), false, 'временный файл удалён');
  assert.equal(blobs.size, 0, 'blob:-URL отозван');
});

test('pipeline: pagehide-уборка отменяет задачи и удаляет staged-файл/URL', async () => {
  reset();
  let fetchStarted;
  const started = new Promise((resolve) => { fetchStarted = resolve; });
  media.set('https://media/pagehide', (init) => new Promise((_resolve, reject) => {
    fetchStarted();
    const signal = init?.signal;
    const abort = () => reject(domError('AbortError', 'aborted'));
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  }));

  await pipeline.startPipeline({
    jobId: 'job-pipe-pagehide',
    kind: 'fetch',
    payload: { url: 'https://media/pagehide', contentLength: 100, noRange: true },
  });
  await started;

  const swept = pipeline.abortAllPipelines();
  assert.deepEqual(swept, { jobs: 1, stages: 1 });

  const failed = await waitFor(3000, () =>
    state.messages.find(
      (message) =>
        message.type === MESSAGE.PIPELINE_FAILED && message.payload?.jobId === 'job-pipe-pagehide',
    ),
  );
  assert.equal(failed.payload.error.code, ERROR_CODES.CANCELLED);
  await waitFor(2000, () => pipeline.pipelineTaskCount() === 0 && stageHost.stageHandleCount() === 0);
  assert.equal(storage.entries.has('job-pipe-pagehide.bin'), false, 'временный файл удалён');
  assert.equal(blobs.size, 0, 'blob:-URL отозван');
});

test('pipeline: SPA-переход yt-navigate-start снимает активные пайплайны', async () => {
  reset();
  let fetchStarted;
  const started = new Promise((resolve) => { fetchStarted = resolve; });
  media.set('https://media/spa', (init) => new Promise((_resolve, reject) => {
    fetchStarted();
    const signal = init?.signal;
    const abort = () => reject(domError('AbortError', 'aborted'));
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  }));

  await pipeline.startPipeline({
    jobId: 'job-pipe-spa',
    kind: 'fetch',
    payload: { url: 'https://media/spa', contentLength: 100, noRange: true },
  });
  await started;

  const previous = globalThis.addEventListener;
  const listeners = new Map();
  globalThis.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(fn);
  };
  try {
    pipeline.installPipelinePagehide();
    assert.equal(listeners.get('pagehide')?.length, 1);
    assert.equal(listeners.get('yt-navigate-start')?.length, 1);
    listeners.get('yt-navigate-start')[0]({ type: 'yt-navigate-start' });
  } finally {
    if (previous === undefined) delete globalThis.addEventListener;
    else globalThis.addEventListener = previous;
  }

  const failed = await waitFor(3000, () =>
    state.messages.find(
      (message) =>
        message.type === MESSAGE.PIPELINE_FAILED && message.payload?.jobId === 'job-pipe-spa',
    ),
  );
  assert.equal(failed.payload.error.code, ERROR_CODES.CANCELLED);
  await waitFor(2000, () => pipeline.pipelineTaskCount() === 0 && stageHost.stageHandleCount() === 0);
  assert.equal(storage.entries.has('job-pipe-spa.bin'), false, 'временный файл удалён');
  assert.equal(blobs.size, 0, 'blob:-URL отозван');
});

test('pipeline: отдача цикла странице между чанками (не блокирует поток)', async () => {
  reset();
  const chunks = Array.from({ length: 6 }, (_, i) => new Uint8Array(64 * 1024).fill(i + 1));
  media.set('https://media/yield', chunks);
  let timerFired = false;
  setTimeout(() => { timerFired = true; }, 0);

  await pipeline.startPipeline({
    jobId: 'job-pipe-yield',
    kind: 'fetch',
    payload: {
      url: 'https://media/yield',
      contentLength: chunks.length * 64 * 1024,
      noRange: true,
    },
  });
  await waitFor(5000, () =>
    state.messages.find(
      (message) =>
        message.type === MESSAGE.PIPELINE_DONE && message.payload?.jobId === 'job-pipe-yield',
    ),
  );
  assert.equal(timerFired, true, 'таймер страницы успел сработать до конца пайплайна');
  await waitFor(2000, () => pipeline.pipelineTaskCount() === 0 && stageHost.stageHandleCount() === 0);
});
