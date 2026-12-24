// Ретраи Range-чанков и детали сетевой ошибки (разбор лога 10.12, пункт 1).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchStream, fetchWhole } from '../src/shared/fetch-file.js';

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

// T14.6: зависший запрос обрывается по таймауту попытки, а не висит 30 с,
// и повторяется с тем же offset/phase/attempt в деталях ошибки.
test('fetchStream: зависший запрос — таймаут и повтор, сигнал запроса прерван', async () => {
  const original = globalThis.fetch;
  const signals = [];
  let calls = 0;
  globalThis.fetch = async (_url, init = {}) => {
    calls += 1;
    signals.push(init.signal);
    if (calls === 1) return new Promise(() => {});
    return chunk(new Uint8Array([1, 2, 3, 4]), 0, 4);
  };
  try {
    const startedAt = Date.now();
    const parts = await collect(
      fetchStream({ url: URL, timeoutMs: 30, maxAttempts: 3, backoffMs: 1 }),
    );
    assert.equal(calls, 2);
    assert.equal(signals[0]?.aborted, true, 'зависший запрос прерван таймаутом');
    assert.deepEqual([...parts[0]], [1, 2, 3, 4]);
    assert.ok(Date.now() - startedAt < 2000);
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchStream: исчерпанный таймаут — TIMEOUT с offset/attempt/phase', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Promise(() => {});
  };
  try {
    await assert.rejects(
      () =>
        collect(
          fetchStream({ url: URL, timeoutMs: 15, maxAttempts: 2, backoffMs: 1 }),
        ),
      (error) => {
        assert.equal(error.code, 'TIMEOUT');
        assert.equal(error.details.offset, 0);
        assert.equal(error.details.attempt, 2);
        assert.equal(error.details.phase, 'request');
        assert.equal(error.details.timeoutMs, 15);
        return true;
      },
    );
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = original;
  }
});

// Зависшее чтение тела (fetch ответил, arrayBuffer() не завершается) — тот же
// таймаут попытки, но phase=body.
test('fetchStream: зависшее чтение тела — TIMEOUT phase body', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return {
      ...chunk(new Uint8Array([1, 2]), 0, 2),
      arrayBuffer: () => new Promise(() => {}),
    };
  };
  try {
    await assert.rejects(
      () =>
        collect(fetchStream({ url: URL, timeoutMs: 15, maxAttempts: 2, backoffMs: 1 })),
      (error) => {
        assert.equal(error.code, 'TIMEOUT');
        assert.equal(error.details.phase, 'body');
        assert.equal(error.details.attempt, 2);
        return true;
      },
    );
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = original;
  }
});

// Сбой в середине потока не теряет уже принятые чанки и прогресс: повторяется
// именно текущий Range, первый чанк не запрашивается заново.
test('fetchStream: сбой второго чанка повторяет только его, прогресс и чанки сохранены', async () => {
  const original = globalThis.fetch;
  const bytes = new Uint8Array([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]);
  const calls = [];
  let secondFailures = 0;
  globalThis.fetch = async (_url, init = {}) => {
    const range = /bytes=(\d+)-(\d+)/.exec(init.headers?.Range ?? '');
    const start = Number(range[1]);
    const end = Math.min(Number(range[2]), bytes.byteLength - 1);
    calls.push(`${start}-${end}`);
    if (start === 4 && secondFailures === 0) {
      secondFailures += 1;
      throw new TypeError('Failed to fetch');
    }
    const slice = bytes.slice(start, end + 1);
    return {
      ok: true,
      status: 206,
      headers: {
        get: (name) =>
          name === 'content-range' ? `bytes ${start}-${end}/${bytes.byteLength}` : null,
      },
      arrayBuffer: async () => slice.buffer,
    };
  };
  try {
    const progress = [];
    const collected = [];
    for await (const buffer of fetchStream({
      url: URL,
      chunkSize: 4,
      expectedBytes: bytes.byteLength,
      backoffMs: 1,
      onProgress: (value) => progress.push(value.received),
    })) {
      collected.push(...new Uint8Array(buffer));
    }
    assert.deepEqual(calls, ['0-3', '4-7', '4-7', '8-11']);
    assert.deepEqual(collected, [...bytes]);
    assert.deepEqual(progress, [4, 8, 12], 'прогресс не откатывается и не дублируется');
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchStream: успех с третьей попытки', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls < 3) throw new TypeError('Failed to fetch');
    return chunk(new Uint8Array([7, 8]), 0, 2);
  };
  try {
    const parts = await collect(
      fetchStream({ url: URL, backoffMs: 1, maxAttempts: 3 }),
    );
    assert.equal(calls, 3);
    assert.deepEqual([...parts[0]], [7, 8]);
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchStream: отмена во время зависшего запроса — CANCELLED без повторов', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  let abortedSignal = null;
  globalThis.fetch = async (_url, init = {}) => {
    calls += 1;
    abortedSignal = init.signal;
    return new Promise(() => {});
  };
  try {
    const controller = new AbortController();
    const iterator = fetchStream({
      url: URL,
      timeoutMs: 5000,
      maxAttempts: 5,
      backoffMs: 1,
      signal: controller.signal,
    })[Symbol.asyncIterator]();
    const pending = iterator.next();
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await assert.rejects(
      () => pending,
      (error) => {
        assert.equal(error.code, 'CANCELLED');
        return true;
      },
    );
    assert.equal(calls, 1, 'отмена не запускает следующий повтор');
    assert.equal(abortedSignal?.aborted, true);
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchStream: 410 — FORBIDDEN без повторов', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return {
      ok: false,
      status: 410,
      headers: { get: () => null },
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  try {
    await assert.rejects(
      () => collect(fetchStream({ url: URL, backoffMs: 1 })),
      (error) => {
        assert.equal(error.code, 'FORBIDDEN');
        assert.equal(error.details.status, 410);
        assert.equal(error.details.phase, 'request');
        return true;
      },
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = original;
  }
});

// T14.6: noRange тянется одним запросом без Range, но зависание запроса/чтения
// тоже обрывается по таймауту; до первого байта попытка повторяется.
test('fetchWhole: таймаут запроса повторяется до успеха', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  const body = new Uint8Array([4, 5, 6, 7]);
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return new Promise(() => {});
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: { getReader: () => ({ async read() {
        if (calls > 0 && bodyDone) return { done: true, value: undefined };
        bodyDone = true;
        return { done: false, value: body };
      }, async cancel() {}, releaseLock() {} }) },
    };
  };
  let bodyDone = false;
  try {
    const parts = await collect(
      fetchWhole({ url: URL, timeoutMs: 20, maxAttempts: 2, backoffMs: 1 }),
    );
    assert.equal(calls, 2);
    assert.deepEqual([...parts[0]], [4, 5, 6, 7]);
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchWhole: зависшее чтение тела — TIMEOUT с offset/phase/attempt', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: {
        getReader: () => ({
          read: () => new Promise(() => {}),
          cancel: async () => {},
          releaseLock() {},
        }),
      },
    };
  };
  try {
    await assert.rejects(
      () =>
        collect(fetchWhole({ url: URL, timeoutMs: 15, maxAttempts: 2, backoffMs: 1 })),
      (error) => {
        assert.equal(error.code, 'TIMEOUT');
        assert.equal(error.details.phase, 'body');
        assert.equal(error.details.attempt, 2);
        assert.equal(error.details.offset, 0);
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