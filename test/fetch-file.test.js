// Ретраи Range-чанков и детали сетевой ошибки (разбор лога 10.12, пункт 1).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchStream, fetchWhole } from '../src/background/fetch-file.js';

const URL = 'https://r1---sn-test.googlevideo.com/videoplayback?id=137';

function chunk(bytes, start, total) {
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

function collect(stream) {
  return (async () => {
    const parts = [];
    for await (const buffer of stream) parts.push(new Uint8Array(buffer));
    return parts;
  })();
}

test('fetchStream: transient-сбой чанка повторяется с backoff', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push(init.headers?.Range ?? null);
    if (calls.length === 1) throw new TypeError('Failed to fetch');
    return chunk(new Uint8Array([1, 2, 3, 4]), 0, 4);
  };
  try {
    const parts = await collect(fetchStream({ url: URL, backoffMs: 1 }));
    assert.equal(calls.length, 2);
    assert.equal(calls[0], 'bytes=0-1048575');
    assert.deepEqual([...parts[0]], [1, 2, 3, 4]);
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchStream: в сетевой ошибке offset, attempt, имя и сообщение', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new TypeError('Failed to fetch');
  };
  try {
    await assert.rejects(
      () => collect(fetchStream({ url: URL, maxAttempts: 2, backoffMs: 1 })),
      (error) => {
        assert.equal(error.code, 'NETWORK');
        assert.equal(error.details.offset, 0);
        assert.equal(error.details.attempt, 2);
        assert.equal(error.details.errorName, 'TypeError');
        assert.match(error.details.message, /Failed to fetch/);
        return true;
      },
    );
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchStream: 403 не повторяется и несёт статус', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: false, status: 403, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  try {
    await assert.rejects(
      () => collect(fetchStream({ url: URL, backoffMs: 1 })),
      (error) => {
        assert.equal(error.code, 'FORBIDDEN');
        assert.equal(error.details.status, 403);
        return true;
      },
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = original;
  }
});

// Обрыв в середине стрима: fetch прошёл, а arrayBuffer() упал. Раньше такая
// ошибка уходила в jobs.js голым TypeError как UNKNOWN без повтора.
test('fetchStream: обрыв тела чанка повторяется с backoff', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    const body = new Uint8Array([5, 6, 7, 8]);
    if (calls === 1) {
      return {
        ...chunk(body, 0, 4),
        arrayBuffer: async () => {
          throw new TypeError('Failed to fetch');
        },
      };
    }
    return chunk(body, 0, 4);
  };
  try {
    const parts = await collect(fetchStream({ url: URL, backoffMs: 1 }));
    assert.equal(calls, 2);
    assert.deepEqual([...parts[0]], [5, 6, 7, 8]);
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchStream: постоянный обрыв тела — NETWORK с phase body', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return {
      ...chunk(new Uint8Array([1, 2]), 0, 2),
      arrayBuffer: async () => {
        throw new TypeError('Failed to fetch');
      },
    };
  };
  try {
    await assert.rejects(
      () => collect(fetchStream({ url: URL, maxAttempts: 2, backoffMs: 1 })),
      (error) => {
        assert.equal(error.code, 'NETWORK');
        assert.equal(error.details.phase, 'body');
        assert.equal(error.details.attempt, 2);
        assert.equal(error.details.errorName, 'TypeError');
        return true;
      },
    );
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = original;
  }
});

// Читатель может отдавать виды в общий пул буферов: yield обязан быть
// копией (toBuffer), иначе следующий read() перезапишет уже отданные байты.
test('fetchWhole: куски тела — автономные копии, а не виды общего буфера', async () => {
  const original = globalThis.fetch;
  const backing = new Uint8Array(16).fill(1);
  let position = 0;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: {
      getReader: () => ({
        async read() {
          if (position >= backing.byteLength) return { done: true, value: undefined };
          const end = Math.min(position + 4, backing.byteLength);
          const view = backing.subarray(position, end);
          position = end;
          return { done: false, value: view };
        },
        async cancel() {},
        releaseLock() {},
      }),
    },
  });
  try {
    const parts = await collect(fetchWhole({ url: URL }));
    assert.equal(parts.length, 4);
    for (const part of parts) {
      assert.equal(part.buffer.byteLength, part.byteLength, 'выданный кусок — отдельный буфер');
      assert.deepEqual([...part], [1, 1, 1, 1]);
    }
    // Копии независимы: правка исходного буфера их не трогает.
    backing.fill(2);
    assert.deepEqual([...parts[0]], [1, 1, 1, 1]);
  } finally {
    globalThis.fetch = original;
  }
});