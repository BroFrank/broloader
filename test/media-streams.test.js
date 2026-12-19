// Контентная половина медиа-транспорта (ADR-19, T14.2): реестр потоков
// openStream/nextChunk/abortStream поверх транспорта shared/fetch-file.js.
// Чанки едут в ответе base64-строкой (Chrome не сериализует ArrayBuffer).
import assert from 'node:assert/strict';
import test from 'node:test';
import { base64ToBuffer } from '../src/shared/base64.js';
import { abortStream, nextChunk, openStream, streamCount } from '../src/sites/youtube/content/media-streams.js';

const MiB = 1024 * 1024;

// Тело чанка с content-range, как у googlevideo на Range-запрос.
function rangeChunk(bytes, start, total) {
  return {
    ok: true,
    status: 206,
    headers: {
      get: (name) =>
        name === 'content-range' ? `bytes ${start}-${start + bytes.length - 1}/${total}` : null,
    },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
  };
}

function withFetch(fetchImpl, run) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  return run().finally(() => {
    globalThis.fetch = original;
  });
}

test('openStream: первый чанк приходит в OPEN, остальные — по MEDIA_CHUNK', async () => {
  const first = new Uint8Array(MiB).fill(7);
  const second = new Uint8Array(MiB / 2).fill(3);
  const total = first.length + second.length;

  await withFetch(async (url, init = {}) => {
    const range = /bytes=(\d+)-(\d+)/.exec(String(init.headers?.Range ?? ''));
    if (!range) throw new Error('ожидался Range-запрос');
    const start = Number(range[1]);
    if (start === 0) return rangeChunk(first, 0, total);
    return rangeChunk(second, start, total);
  }, async () => {
    const opened = await openStream({ streamId: 'st-t1', url: 'https://media.test/x', expectedBytes: total });
    assert.equal(opened.done, false);
    assert.equal(opened.total, total);
    assert.equal(opened.received, first.length);
    assert.deepEqual([...new Uint8Array(base64ToBuffer(opened.chunk))], [...first]);
    assert.equal(streamCount(), 1);

    const next = await nextChunk({ streamId: 'st-t1' });
    assert.equal(next.done, false);
    assert.equal(next.received, total);
    assert.deepEqual([...new Uint8Array(base64ToBuffer(next.chunk))], [...second]);

    const end = await nextChunk({ streamId: 'st-t1' });
    assert.equal(end.done, true);
    assert.equal(end.chunk, null);
    assert.equal(end.received, total);
    assert.equal(streamCount(), 0, 'завершённый стрим убирается из реестра');
  });
});

test('openStream: пустой поток — done сразу, в реестр не попадает', async () => {
  await withFetch(async () => ({
    ok: true,
    status: 416,
    headers: { get: () => null },
    arrayBuffer: async () => new ArrayBuffer(0),
  }), async () => {
    const opened = await openStream({ streamId: 'st-t2', url: 'https://media.test/e' });
    assert.equal(opened.done, true);
    assert.equal(opened.chunk, null);
    assert.equal(streamCount(), 0);
  });
});

test('openStream: 403 рвёт открытие без записи в реестр', async () => {
  await withFetch(async () => ({
    ok: false,
    status: 403,
    headers: { get: () => null },
    arrayBuffer: async () => new ArrayBuffer(0),
  }), async () => {
    await assert.rejects(
      () => openStream({ streamId: 'st-t3', url: 'https://media.test/f' }),
      (error) => {
        assert.equal(error.code, 'FORBIDDEN');
        return true;
      },
    );
    assert.equal(streamCount(), 0);
  });
});

test('abortStream: убирает стрим, следующий CHUNK — NO_RECEIVER', async () => {
  await withFetch(async () => rangeChunk(new Uint8Array([1, 2, 3]), 0, 3), async () => {
    const opened = await openStream({ streamId: 'st-t4', url: 'https://media.test/g' });
    assert.equal(opened.done, false);
    assert.equal(streamCount(), 1);

    const aborted = await abortStream({ streamId: 'st-t4' });
    assert.deepEqual(aborted, { aborted: true });
    assert.equal(streamCount(), 0);

    await assert.rejects(
      () => nextChunk({ streamId: 'st-t4' }),
      (error) => {
        assert.equal(error.code, 'NO_RECEIVER');
        return true;
      },
    );
    // Повторный ABORT — уже нечего отменять.
    assert.deepEqual(await abortStream({ streamId: 'st-t4' }), { aborted: false });
  });
});

test('nextChunk: стрим без OPEN — NO_RECEIVER', async () => {
  await assert.rejects(
    () => nextChunk({ streamId: 'st-missing' }),
    (error) => {
      assert.equal(error.code, 'NO_RECEIVER');
      return true;
    },
  );
});