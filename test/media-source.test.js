// Мост медиа-транспорта (ADR-19, T14.2): openMediaStream тянет чанки из
// вкладки (MEDIA_OPEN/MEDIA_CHUNK/MEDIA_ABORT) и сохраняет контракт
// AsyncGenerator'а fetch-file.js; без tabId — локальный fetch (Node-харнесссы
// тестов идут этим путём). Поддельный chrome.tabs ставится до первого импорта:
// platform.js читает namespace при загрузке, поэтому media-source.js
// импортируется динамически.
import assert from 'node:assert/strict';
import test from 'node:test';
import { MESSAGE } from '../src/shared/constants.js';
import { bufferToBase64 } from '../src/shared/base64.js';
import { ERROR_CODES } from '../src/shared/errors.js';

const MiB = 1024 * 1024;

function chunkOf(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
}

// Поддельная вкладка: отвечает на MEDIA_* конвертом { ok, data | error },
// как content script через shared/messaging.js.
function makeContent({ chunks, hangAtChunk = -1, failAtChunk = -1, failCode = 'NETWORK' }) {
  const messages = [];
  const positions = new Map(); // streamId → номер следующего чанка
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const prefix = [];
  let acc = 0;
  for (const c of chunks) {
    acc += c.length;
    prefix.push(acc);
  }

  const sendMessage = (tabId, message, cb) => {
    messages.push(message);
    const payload = message.payload ?? {};
    const streamId = payload.streamId;
    const send = (data) => cb({ ok: true, data });
    switch (message.type) {
      case MESSAGE.MEDIA_OPEN: {
        positions.set(streamId, chunks.length > 0 ? 1 : 0);
        if (chunks.length === 0) return send({ chunk: null, received: 0, total: 0, done: true });
        return send({
          chunk: bufferToBase64(chunkOf(chunks[0])),
          received: chunks[0].length,
          total,
          done: false,
        });
      }
      case MESSAGE.MEDIA_CHUNK: {
        const index = positions.get(streamId) ?? 0;
        if (index === hangAtChunk) return undefined; // ответ так и не придёт
        if (index === failAtChunk) {
          return cb({ ok: false, error: { code: failCode, message: 'поддельная ошибка' } });
        }
        const chunk = chunks[index];
        positions.set(streamId, index + 1);
        if (!chunk) return send({ chunk: null, received: total, total, done: true });
        return send({
          chunk: bufferToBase64(chunkOf(chunk)),
          received: prefix[index],
          total,
          done: false,
        });
      }
      case MESSAGE.MEDIA_ABORT: {
        positions.delete(streamId);
        return send({ aborted: true });
      }
      default:
        return send(null);
    }
  };

  return { messages, sendMessage };
}

async function collect(stream) {
  const parts = [];
  let result;
  const iterator = stream[Symbol.asyncIterator]();
  for (;;) {
    const next = await iterator.next();
    if (next.done) {
      result = next.value;
      break;
    }
    parts.push(new Uint8Array(next.value));
  }
  return { parts, result };
}

// Поддельный контент ставится до импорта моста; на время локального теста —
// пустой namespace (локальный путь до tabs не доходит).
let content = makeContent({ chunks: [] });
globalThis.chrome = {
  runtime: { lastError: null },
  tabs: {
    sendMessage: (tabId, message, cb) => content.sendMessage(tabId, message, cb),
  },
};

const { openMediaStream } = await import('../src/background/media-source.js');

test('openMediaStream: локальный fetch без tabId', async () => {
  const original = globalThis.fetch;
  const bytes = new Uint8Array([9, 8, 7]);
  globalThis.fetch = async (url, init = {}) => ({
    status: 206,
    ok: true,
    headers: { get: (name) => (name === 'content-range' ? `bytes 0-2/3` : null) },
    arrayBuffer: async () => chunkOf(bytes),
  });
  try {
    const progress = [];
    const { parts, result } = await collect(
      openMediaStream({ url: 'https://media.test/x', tabId: null, onProgress: (p) => progress.push(p) }),
    );
    assert.deepEqual([...parts[0]], [9, 8, 7]);
    assert.equal(parts.length, 1);
    assert.equal(result.received, 3);
    assert.deepEqual(progress[0], { received: 3, total: 3 });
  } finally {
    globalThis.fetch = original;
  }
});

test('openMediaStream: удалённый путь тянет чанки вкладки и шлёт ABORT', async () => {
  content = makeContent({
    chunks: [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])],
  });
  const progress = [];
  const { parts, result } = await collect(
    openMediaStream({
      tabId: 7,
      url: 'https://media.test/stream',
      expectedBytes: 5,
      onProgress: (p) => progress.push(p),
    }),
  );

  assert.deepEqual(
    parts.flatMap((p) => [...p]),
    [1, 2, 3, 4, 5],
  );
  assert.equal(result.received, 5);
  assert.equal(result.total, 5);

  const [open, ...rest] = content.messages;
  assert.equal(open.type, MESSAGE.MEDIA_OPEN);
  assert.equal(open.payload.url, 'https://media.test/stream');
  assert.equal(open.payload.expectedBytes, 5);
  assert.equal(open.payload.noRange, false);
  assert.ok(open.payload.streamId);
  assert.ok(
    rest.slice(0, -1).every((m) => m.type === MESSAGE.MEDIA_CHUNK),
    'между OPEN и ABORT — только CHUNK',
  );
  assert.equal(rest.at(-1).type, MESSAGE.MEDIA_ABORT);
  assert.deepEqual(progress.map((p) => p.received), [3, 5, 5]);
});

test('openMediaStream: noRange уходит вкладке в OPEN', async () => {
  content = makeContent({ chunks: [new Uint8Array([1, 2])] });
  await collect(openMediaStream({ tabId: 3, url: 'https://media.test/a', noRange: true }));
  const open = content.messages.find((m) => m.type === MESSAGE.MEDIA_OPEN);
  assert.equal(open.payload.noRange, true);
});

test('openMediaStream: пустой поток — done сразу, ABORT в уборке', async () => {
  content = makeContent({ chunks: [] });
  const { parts, result } = await collect(openMediaStream({ tabId: 4, url: 'https://media.test/e' }));
  assert.equal(parts.length, 0);
  assert.deepEqual(result, { received: 0, total: 0 });
  assert.deepEqual(
    content.messages.map((m) => m.type),
    [MESSAGE.MEDIA_OPEN, MESSAGE.MEDIA_ABORT],
  );
});

test('openMediaStream: ошибка вкладки рвёт поток и убирает стрим', async () => {
  content = makeContent({
    chunks: [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])],
    failAtChunk: 1,
    failCode: 'FORBIDDEN',
  });
  await assert.rejects(
    () => collect(openMediaStream({ tabId: 5, url: 'https://media.test/f' })),
    (error) => {
      assert.equal(error.code, ERROR_CODES.FORBIDDEN);
      return true;
    },
  );
  assert.equal(content.messages.at(-1).type, MESSAGE.MEDIA_ABORT);
});

test('openMediaStream: отмена рвёт ожидание чанка сразу и шлёт ABORT', async () => {
  content = makeContent({
    chunks: [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])],
    hangAtChunk: 1, // второй CHUNK так и не ответит — мост рвётся по сигналу
  });
  const controller = new AbortController();
  const stream = openMediaStream({ tabId: 6, url: 'https://media.test/g', signal: controller.signal });
  const iterator = stream[Symbol.asyncIterator]();

  const first = await iterator.next();
  assert.equal(first.done, false);
  assert.deepEqual([...new Uint8Array(first.value)], [1, 2, 3]);

  controller.abort();
  await assert.rejects(
    () => iterator.next(),
    (error) => {
      assert.equal(error.code, ERROR_CODES.CANCELLED);
      return true;
    },
  );
  assert.equal(content.messages.at(-1).type, MESSAGE.MEDIA_ABORT);
});