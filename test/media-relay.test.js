// Ретрансляция медиа через фон (ADR-19, T14.2): в offscreen-документе Chrome
// поддерживается только runtime, tabs там нет — мост (media-source.js) шлёт
// MEDIA_RELAY фоном, а фон пересылает запрос вкладке. Namespace без tabs
// ставится до первого импорта (platform.js читает его при загрузке), поэтому
// media-source.js импортируется динамически.
import assert from 'node:assert/strict';
import test from 'node:test';
import { MESSAGE } from '../src/shared/constants.js';
import { bufferToBase64 } from '../src/shared/base64.js';
import { ERROR_CODES } from '../src/shared/errors.js';

// Поток из двух чанков: OPEN отдаёт первый, два CHUNK — второй и done.
const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])];
const total = chunks.reduce((sum, c) => sum + c.length, 0);

function chunkOf(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
}

const relays = [];

globalThis.chrome = {
  runtime: {
    lastError: null,
    // Фон-эмулят: принимает MEDIA_RELAY и отвечает как вкладка (через
    // relayToTab это был бы настоящий sendToTab).
    sendMessage: (message, cb) => {
      relays.push(message);
      const { tabId, type, payload } = message.payload ?? {};
      const send = (data) => cb({ ok: true, data });
      if (type === MESSAGE.MEDIA_OPEN) {
        assert.equal(tabId, 7);
        positions.set(payload.streamId, 1);
        return send({ chunk: bufferToBase64(chunkOf(chunks[0])), received: 3, total, done: false });
      }
      if (type === MESSAGE.MEDIA_CHUNK) {
        const index = positions.get(payload.streamId) ?? 0;
        positions.set(payload.streamId, index + 1);
        const chunk = chunks[index];
        if (!chunk) return send({ chunk: null, received: total, total, done: true });
        return send({ chunk: bufferToBase64(chunkOf(chunk)), received: total, total, done: false });
      }
      if (type === MESSAGE.MEDIA_ABORT) return send({ aborted: true });
      return send(null);
    },
  },
};

const positions = new Map();

const { openMediaStream } = await import('../src/background/media-source.js');

test('offscreen без tabs: мост ретранслирует запросы фоном и собирает чанки', async () => {
  const parts = [];
  const stream = openMediaStream({ tabId: 7, url: 'https://media.test/r' });
  const iterator = stream[Symbol.asyncIterator]();
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    parts.push(new Uint8Array(next.value));
  }

  assert.deepEqual(parts.flatMap((p) => [...p]), [1, 2, 3, 4, 5]);
  assert.deepEqual(
    relays.map((m) => m.payload?.type),
    [MESSAGE.MEDIA_OPEN, MESSAGE.MEDIA_CHUNK, MESSAGE.MEDIA_CHUNK, MESSAGE.MEDIA_ABORT],
  );
  // Таймаут ретрансляции больше внутреннего CHUNK-таймаута (запас на два хода).
  const chunkRelay = relays.find((m) => m.payload?.type === MESSAGE.MEDIA_CHUNK);
  assert.ok(chunkRelay.payload.timeoutMs >= 60_000);
  // Внутренний ход фона к вкладке — тот же url/StreamId, что и у потребителя.
  assert.equal(relays[0].payload.payload.url, 'https://media.test/r');
});

test('offscreen без tabs: ошибка ретрансляции доходит до потребителя', async () => {
  const original = globalThis.chrome.runtime.sendMessage;
  globalThis.chrome.runtime.sendMessage = (message, cb) => {
    const { type } = message.payload ?? {};
    if (type === MESSAGE.MEDIA_OPEN) {
      positions.clear();
      positions.set('st-x', 1);
      return cb({ ok: false, error: { code: ERROR_CODES.FORBIDDEN, message: '403' } });
    }
    return original(message, cb);
  };
  try {
    await assert.rejects(
      async () => {
        const iterator = openMediaStream({ tabId: 7, url: 'https://media.test/x' })[Symbol.asyncIterator]();
        await iterator.next();
      },
      (error) => {
        assert.equal(error.code, ERROR_CODES.FORBIDDEN);
        return true;
      },
    );
  } finally {
    globalThis.chrome.runtime.sendMessage = original;
  }
});