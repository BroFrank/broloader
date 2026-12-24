// Прогресс склейки и дисковый staging результата (ADR-18, T9.4).
// progressMapper: fetchStream отдаёт { received, total } одним объектом —
// раньше mapper читал позиционные аргументы и давал NaN.
// runFetch/runMux/createSink: чанки и батчи пишутся в staged-файл OPFS
// (поддельный каталог + поддельный fetch), в память весь файл не копится;
// отмена и ошибка убирают временные файлы; финальный MP4 — faststart
// (ftyp+moov в начале) с обеими дорожками; источник >256 выборок проходит
// через пачки mp4box без потерь (T13.3).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFile } from 'mp4box';
import { createSink, progressMapper, runFetch, runMux } from '../src/background/mux.js';
import { ERROR_CODES } from '../src/shared/errors.js';

const MiB = 1024 * 1024;

test('progressMapper: доля пути 0–50 % маппится на прогресс задачи', () => {
  const seen = [];
  const map = progressMapper((value) => seen.push(value), 0, 50, 100);
  map({ received: 25, total: 100 });
  map({ received: 50, total: 100 });
  assert.deepEqual(seen, [12.5, 25]);
});

test('progressMapper: excess и zero total не ломают прогресс', () => {
  const seen = [];
  const map = progressMapper((value) => seen.push(value), 50, 75, 200);
  map({ received: 400, total: 200 }); // сверх ожидаемого — потолок 75
  map({ received: 100, total: 0 }); // total неизвестен — берём expectedBytes
  assert.deepEqual(seen, [75, 62.5]);
});

test('progressMapper: нулевой размер — без вызова onProgress', () => {
  const seen = [];
  const map = progressMapper((value) => seen.push(value), 0, 95, 0);
  map({ received: 10, total: 0 });
  assert.deepEqual(seen, []);
});

// ── Подделки ────────────────────────────────────────────────────────────────

const domError = (name, message = name) => {
  const error = new Error(message);
  error.name = name;
  return error;
};

// Поддельный OPFS: каталог 'staging' с журналом чанков у каждой записи.
// getFile отдаёт и размер, и сами чанки — из них собирается «файл» для
// blob:-URL, который читающий fetch в withEnv стримит обратно.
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
          entry.chunks = []; // createWritable усекает файл (семантика OPFS)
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
          if (!entry.closed) throw domError('NoModificationAllowedError', 'file not closed');
          return { size: entry.chunks.reduce((sum, bytes) => sum + bytes.byteLength, 0), chunks: entry.chunks };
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
  const root = {
    async getDirectoryHandle(name, options) {
      assert.equal(name, 'staging');
      assert.equal(options?.create, true);
      return dir;
    },
  };
  return { root, entries };
}

const getRootOf = (storage) => async () => storage.root;

function concat(chunks) {
  const total = chunks.reduce((sum, bytes) => sum + bytes.byteLength, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

// Потоковый «читатель» по байтам — под тело ответа для fetchWhole и
// copyStagedFile (fetch blob:-URL).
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

// Медиа-ответ с Range: content-range по запросу, тело — срез байтов.
function mediaResponse(bytes, range) {
  const start = range ? Number(range[1]) : 0;
  const end = range ? Math.min(Number(range[2]), bytes.byteLength - 1) : bytes.byteLength - 1;
  const slice = bytes.slice(start, end + 1);
  return {
    ok: true,
    status: 206,
    headers: {
      get: (name) => (name === 'content-range' ? `bytes ${start}-${end}/${bytes.byteLength}` : null),
    },
    arrayBuffer: async () => slice.buffer,
    body: { getReader: () => readerOf(slice, 128 * 1024) },
  };
}

// На время теста подменяет fetch (медиа по Range + blob:-URL из реестра)
// и URL.createObjectURL/revokeObjectURL (реестр «файлов» по байтам чанков).
async function withEnv(media, fn) {
  const createOriginal = URL.createObjectURL;
  const revokeOriginal = URL.revokeObjectURL;
  const fetchOriginal = globalThis.fetch;
  const registry = new Map();
  const calls = [];
  let blobSeq = 0;

  URL.createObjectURL = (file) => {
    const url = `blob:fake/${(blobSeq += 1)}`;
    registry.set(url, concat(file.chunks ?? []));
    return url;
  };
  URL.revokeObjectURL = (url) => registry.delete(url);
  globalThis.fetch = async (url, init = {}) => {
    const key = String(url);
    calls.push(key);
    if (key.startsWith('blob:')) {
      const bytes = registry.get(key);
      if (!bytes) {
        return { ok: false, status: 404, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: { getReader: () => readerOf(bytes, 64 * 1024) },
      };
    }
    const entry = media.get(key);
    if (!entry) throw new TypeError('Failed to fetch');
    const range = /bytes=(\d+)-(\d+)/.exec(init.headers?.Range ?? '');
    if (typeof entry === 'function') return entry(init, range);
    if (entry.status) {
      return { ok: false, status: entry.status, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
    }
    return mediaResponse(entry.bytes, range);
  };

  try {
    return await fn({ registry, calls });
  } finally {
    URL.createObjectURL = createOriginal;
    URL.revokeObjectURL = revokeOriginal;
    globalThis.fetch = fetchOriginal;
  }
}

// Входной MP4 через сам mp4box: дорожка vide/soun, выборки по sampleBytes
// байт, каждая — константа (номер выборки + 1).
async function makeSourceMp4(kind, sampleCount = 5, sampleBytes = 64) {
  const out = createFile();
  const options = kind === 'video'
    ? { id: 1, timescale: 90000, hdlr: 'vide', width: 32, height: 32, type: 'avc1' }
    : { id: 2, timescale: 44100, hdlr: 'soun', channel_count: 2, samplerate: 44100, samplesize: 16, type: 'mp4a' };
  const trackId = out.addTrack(options);
  for (let i = 0; i < sampleCount; i += 1) {
    out.addSample(trackId, new Uint8Array(sampleBytes).fill(i + 1), { duration: 1, cts: 0, dts: i, is_sync: true });
  }
  return new Uint8Array(await out.save('source.mp4').arrayBuffer());
}

// Разбор файла обратно: выборки указанной дорожки + число дорожек типа.
function parseMp4(bytes, kind) {
  return new Promise((resolve, reject) => {
    const input = createFile();
    let info = null;
    const samples = [];
    input.onError = (error) => reject(new Error(`mp4box: ${error}`));
    input.onReady = (value) => {
      info = value;
      const tracks = kind === 'video' ? value.videoTracks : value.audioTracks;
      if (!tracks?.length) {
        reject(new Error(`нет дорожки ${kind}`));
        return;
      }
      input.setExtractionOptions(tracks[0].id, null, { nbSamples: Number.MAX_SAFE_INTEGER });
      input.start();
    };
    input.onSamples = (id, user, batch) => samples.push(...batch);
    const buffer = bytes.slice(0).buffer;
    buffer.fileStart = 0;
    input.appendBuffer(buffer);
    input.flush();
    setTimeout(() => resolve({ info, samples }), 10);
  });
}

// Боксы верхнего уровня: [{ type, start, size }].
function topLevelBoxes(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes = [];
  let position = 0;
  while (position + 8 <= bytes.byteLength) {
    const size = view.getUint32(position);
    if (size < 8 || position + size > bytes.byteLength) break;
    boxes.push({ type: String.fromCharCode(...bytes.slice(position + 4, position + 8)), start: position, size });
    position += size;
  }
  return boxes;
}

function assertMonotonic(values) {
  for (let i = 1; i < values.length; i += 1) {
    assert.ok(values[i] >= values[i - 1], `прогресс не откатывается: ${values[i - 1]} → ${values[i]}`);
  }
}

// ── runFetch ────────────────────────────────────────────────────────────────

test('runFetch: чанки пишутся на диск по одному, результат — blobUrl+размер+ключ', async () => {
  const storage = fakeStorage();
  const total = 3 * MiB;
  const bytes = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) bytes[i] = (i * 31 + 7) % 256;
  const media = new Map([['https://media/muxed', { bytes }]]);

  const progress = [];
  await withEnv(media, async () => {
    const result = await runFetch(
      { jobId: 'job-f', url: 'https://media/muxed', contentLength: total },
      { getRoot: getRootOf(storage), onProgress: (value) => progress.push(value) },
    );

    assert.equal(result.key, 'job-f.bin');
    assert.equal(result.sizeBytes, total);
    assert.match(result.blobUrl, /^blob:fake\//);
    assert.deepEqual([...storage.entries.keys()], ['job-f.bin']);

    const entry = storage.entries.get('job-f.bin');
    assert.equal(entry.chunks.length, 3, 'три чанка по 1 МиБ, а не один общий Blob');
    for (const chunk of entry.chunks) assert.equal(chunk.byteLength, MiB);
    assert.deepEqual(concat(entry.chunks), bytes, 'байты на диске совпадают со скачанными');

    assert.equal(progress.at(-1), 95, 'раннер кончается на 95 %');
    assertMonotonic(progress);
  });
});

test('runFetch: отмена посреди стрима — CANCELLED, staged-файл удалён', async () => {
  const storage = fakeStorage();
  const bytes = new Uint8Array(2 * MiB).fill(9);
  const media = new Map([['https://media/muxed', { bytes }]]);
  const controller = new AbortController();

  await withEnv(media, async () => {
    await assert.rejects(
      () =>
        runFetch(
          { jobId: 'job-a', url: 'https://media/muxed', contentLength: bytes.byteLength },
          {
            getRoot: getRootOf(storage),
            signal: controller.signal,
            onProgress: () => controller.abort(),
          },
        ),
      (error) => {
        assert.equal(error.code, ERROR_CODES.CANCELLED);
        return true;
      },
    );
    assert.deepEqual([...storage.entries.keys()], [], 'на диске ничего не осталось');
  });
});

test('runFetch: 403 — FORBIDDEN без повторов, staged-файл удалён', async () => {
  const storage = fakeStorage();
  const media = new Map([['https://media/muxed', { status: 403 }]]);

  await withEnv(media, async ({ calls }) => {
    await assert.rejects(
      () => runFetch({ jobId: 'job-403', url: 'https://media/muxed' }, { getRoot: getRootOf(storage) }),
      (error) => {
        assert.equal(error.code, ERROR_CODES.FORBIDDEN);
        return true;
      },
    );
    assert.equal(calls.length, 1, '403 не повторяется');
    assert.deepEqual([...storage.entries.keys()], []);
  });
});

test('runFetch: noRange — тело читается потоком, границы записи ограничены', async () => {
  const storage = fakeStorage();
  const bytes = new Uint8Array(300 * 1024).fill(5);
  const media = new Map([['https://media/android', { bytes }]]);

  await withEnv(media, async () => {
    const result = await runFetch(
      { jobId: 'job-nr', url: 'https://media/android', contentLength: bytes.byteLength, noRange: true },
      { getRoot: getRootOf(storage) },
    );

    assert.equal(result.sizeBytes, bytes.byteLength);
    const entry = storage.entries.get('job-nr.bin');
    assert.ok(entry.chunks.length > 1, 'тело читаось частями, а не одним куском');
    for (const chunk of entry.chunks) {
      assert.ok(chunk.byteLength <= 128 * 1024, 'запись не крупнее куска читателя');
    }
    assert.deepEqual(concat(entry.chunks), bytes);
  });
});

test('runFetch: нет ссылки — NETWORK', async () => {
  await assert.rejects(
    () => runFetch({}),
    (error) => {
      assert.equal(error.code, ERROR_CODES.NETWORK);
      return true;
    },
  );
});

// ── createSink ──────────────────────────────────────────────────────────────

function sinkTrack() {
  const out = createFile();
  const trackId = out.addTrack({ id: 1, timescale: 90000, hdlr: 'vide', width: 32, height: 32, type: 'avc1' });
  return { out, trackId };
}

function makeSamples(count, sampleBytes) {
  const samples = [];
  for (let i = 0; i < count; i += 1) {
    samples.push({
      // Паттерн без переполнения Uint8Array (fill(256) → 0).
      data: new Uint8Array(sampleBytes).fill((i % 250) + 1),
      duration: 1,
      cts: 0,
      dts: i,
      is_sync: true,
    });
  }
  return samples;
}

test('createSink: батчи moof+mdat уходят в writer, статистика точна', async () => {
  const { out, trackId } = sinkTrack();
  const writes = [];
  const sink = createSink(out, trackId, async (bytes) => writes.push(bytes));

  const sampleBytes = 64;
  const count = 300; // больше BATCH_SAMPLES (256) → два батча
  sink.add(makeSamples(count, sampleBytes));
  await sink.drained(); // запись уходит в цепочку — ждём её исполнения
  assert.equal(writes.length, 1, 'первый батч сброшен по порогу выборки');

  const stats = await sink.finish();
  assert.equal(stats.batches, 2);
  assert.equal(writes.length, 2);

  let expectedSamples = 0;
  let expectedBytes = 0;
  for (const write of writes) {
    const view = new DataView(write.buffer, write.byteOffset, write.byteLength);
    const moofSize = view.getUint32(0);
    assert.equal(String.fromCharCode(...write.slice(4, 8)), 'moof');
    const mdatSize = view.getUint32(moofSize);
    assert.equal(String.fromCharCode(...write.slice(moofSize + 4, moofSize + 8)), 'mdat');
    assert.equal(mdatSize, write.byteLength - moofSize, 'mdat — хвост батча');

    const payload = write.slice(moofSize + 8);
    const batchCount = payload.byteLength / sampleBytes;
    assert.ok(batchCount >= 1 && batchCount <= 256, `выборок в батче ${batchCount}`);
    for (let i = 0; i < batchCount; i += 1) {
      assert.equal(payload[i * sampleBytes], ((expectedSamples + i) % 250) + 1, 'порядок выборок сохранён');
    }
    expectedSamples += batchCount;
    expectedBytes += write.byteLength;
  }
  assert.equal(expectedSamples, count);
  assert.equal(stats.bytes, expectedBytes);
});

test('createSink: сбой записи всплывает через finish()/drained(), очередь его не глотает', async () => {
  const { out, trackId } = sinkTrack();
  const boom = new Error('диск кончился');
  let attempts = 0;
  const sink = createSink(out, trackId, async () => {
    attempts += 1;
    throw boom;
  });

  sink.add(makeSamples(1, 64));
  await assert.rejects(() => sink.finish(), (error) => error === boom);
  await assert.rejects(() => sink.drained(), (error) => error === boom);
  assert.equal(attempts, 1, 'повторно не пишем по отравленной цепочке');
});

// ── runMux ──────────────────────────────────────────────────────────────────

test('runMux: конец-в-конец — faststart, обе дорожки, payload удалён', async () => {
  const storage = fakeStorage();
  const videoBytes = await makeSourceMp4('video', 5, 64);
  const audioBytes = await makeSourceMp4('audio', 4, 48);
  const media = new Map([
    ['https://media/v', { bytes: videoBytes }],
    ['https://media/a', { bytes: audioBytes }],
  ]);

  const progress = [];
  await withEnv(media, async () => {
    const result = await runMux(
      {
        jobId: 'job-m',
        video: { url: 'https://media/v', contentLength: videoBytes.byteLength },
        audio: { url: 'https://media/a', contentLength: audioBytes.byteLength },
      },
      { getRoot: getRootOf(storage), onProgress: (value) => progress.push(value) },
    );

    assert.equal(result.key, 'job-m.bin');
    assert.match(result.blobUrl, /^blob:fake\//);
    assert.deepEqual(
      [...storage.entries.keys()],
      ['job-m.bin'],
      'payload-файл удалён после копирования',
    );

    const finalBytes = concat(storage.entries.get('job-m.bin').chunks);
    assert.equal(finalBytes.byteLength, result.sizeBytes);

    // faststart: ftyp, moov — первыми; дальше только фрагменты.
    const boxes = topLevelBoxes(finalBytes);
    assert.equal(boxes[0].type, 'ftyp');
    assert.equal(boxes[1].type, 'moov');
    const moovEnd = boxes[1].start + boxes[1].size;
    assert.ok(boxes.length > 3, 'есть фрагменты moof+mdat');
    for (const box of boxes.slice(2)) {
      assert.ok(box.start >= moovEnd, `${box.type} после moov`);
    }

    // Файл разбирается: обе дорожки, выборки на месте.
    const video = await parseMp4(finalBytes, 'video');
    const audio = await parseMp4(finalBytes, 'audio');
    assert.equal(video.info.videoTracks.length, 1);
    assert.equal(audio.info.audioTracks.length, 1);
    assert.equal(video.samples.length, 5);
    assert.equal(audio.samples.length, 4);
    assert.deepEqual([...new Uint8Array(video.samples[0].data)].slice(0, 4), [1, 1, 1, 1]);
    assert.deepEqual([...new Uint8Array(video.samples[4].data)].slice(0, 4), [5, 5, 5, 5]);
    assert.deepEqual([...new Uint8Array(audio.samples[3].data)].slice(0, 4), [4, 4, 4, 4]);

    assert.equal(progress.at(-1), 95, 'раннер кончается на 95 %');
    assertMonotonic(progress);
  });
});

// T13.3: источник крупнее BATCH_SAMPLES (256) — mp4box отдаёт выборки пачками,
// хвост меньше пачки доанализируется на flush(). Ни одна пачка не теряется
// и не дублируется: порядок и содержимое выборок в результате совпадают.
test('runMux: источник >256 выборок — все выборки на месте, порядок и faststart', async () => {
  const storage = fakeStorage();
  const videoBytes = await makeSourceMp4('video', 600, 2048); // пачки 256+256+88
  const audioBytes = await makeSourceMp4('audio', 300, 1024); // пачки 256+44
  const media = new Map([
    ['https://media/v', { bytes: videoBytes }],
    ['https://media/a', { bytes: audioBytes }],
  ]);

  await withEnv(media, async () => {
    const result = await runMux(
      {
        jobId: 'job-big',
        video: { url: 'https://media/v', contentLength: videoBytes.byteLength },
        audio: { url: 'https://media/a', contentLength: audioBytes.byteLength },
      },
      { getRoot: getRootOf(storage) },
    );

    const finalBytes = concat(storage.entries.get('job-big.bin').chunks);
    const boxes = topLevelBoxes(finalBytes);
    assert.equal(boxes[0].type, 'ftyp');
    assert.equal(boxes[1].type, 'moov');
    // По moof на пачку sink'а: 3 видеопачки + 2 аудио — как и без батчинга.
    assert.equal(boxes.filter((box) => box.type === 'moof').length, 5);

    const video = await parseMp4(finalBytes, 'video');
    const audio = await parseMp4(finalBytes, 'audio');
    assert.equal(video.samples.length, 600);
    assert.equal(audio.samples.length, 300);
    // makeSourceMp4 заполняет выборку значением (i+1) % 256.
    const videoFirst = (i) => new Uint8Array(video.samples[i].data)[0];
    assert.equal(videoFirst(0), 1);
    assert.equal(videoFirst(255), 0, 'граница первой пачки');
    assert.equal(videoFirst(256), 1, 'начало второй пачки');
    assert.equal(videoFirst(599), 88, 'хвост 88 выборок');
    const audioFirst = (i) => new Uint8Array(audio.samples[i].data)[0];
    assert.equal(audioFirst(0), 1);
    assert.equal(audioFirst(299), 44);
  });
});

// T14.6: обрыв аудио-чанка повторяется на месте: уже скачанный видео-поток
// не перекачивается, прогресс не откатывается, качество не подменяется.
test('runMux: сбой чанка аудио повторяется без повторной загрузки видео', async () => {
  const storage = fakeStorage();
  const videoBytes = await makeSourceMp4('video', 600, 2048);
  const audioBytes = await makeSourceMp4('audio', 300, 1024);
  let videoCalls = 0;
  let audioCalls = 0;
  const media = new Map([
    ['https://media/v', (init, range) => {
      videoCalls += 1;
      return mediaResponse(videoBytes, range);
    }],
    ['https://media/a', (init, range) => {
      audioCalls += 1;
      if (audioCalls === 1) throw new TypeError('Failed to fetch');
      return mediaResponse(audioBytes, range);
    }],
  ]);

  const progress = [];
  await withEnv(media, async () => {
    const result = await runMux(
      {
        jobId: 'job-retry',
        video: { url: 'https://media/v', contentLength: videoBytes.byteLength },
        audio: { url: 'https://media/a', contentLength: audioBytes.byteLength },
      },
      { getRoot: getRootOf(storage), onProgress: (value) => progress.push(value) },
    );

    assert.ok(result.sizeBytes > videoBytes.byteLength);
    const videoChunks = Math.ceil(videoBytes.byteLength / MiB);
    assert.equal(videoCalls, videoChunks, 'видео-поток не перекачивался');
    assert.equal(audioCalls, 2, 'повторён только упавший аудио-чанк');
    const finalBytes = concat(storage.entries.get('job-retry.bin').chunks);
    assert.equal((await parseMp4(finalBytes, 'video')).samples.length, 600);
    assert.equal((await parseMp4(finalBytes, 'audio')).samples.length, 300);
    assert.equal(progress.at(-1), 95);
    assertMonotonic(progress);
  });
});

test('runMux: сбой видеопотока — FORBIDDEN, на диске ничего не осталось', async () => {
  const storage = fakeStorage();
  const audioBytes = await makeSourceMp4('audio', 2, 48);
  const media = new Map([
    ['https://media/v', { status: 403 }],
    ['https://media/a', { bytes: audioBytes }],
  ]);

  await withEnv(media, async () => {
    await assert.rejects(
      () =>
        runMux(
          { jobId: 'job-e', video: { url: 'https://media/v' }, audio: { url: 'https://media/a' } },
          { getRoot: getRootOf(storage) },
        ),
      (error) => {
        assert.equal(error.code, ERROR_CODES.FORBIDDEN);
        return true;
      },
    );
    assert.deepEqual([...storage.entries.keys()], [], 'payload и final убраны');
  });
});

test('runMux: отмена посреди стрима — CANCELLED, файлы удалены', async () => {
  const storage = fakeStorage();
  const media = new Map([
    ['https://media/v', { bytes: await makeSourceMp4('video', 3, 64) }],
    ['https://media/a', { bytes: await makeSourceMp4('audio', 2, 48) }],
  ]);
  const controller = new AbortController();

  await withEnv(media, async () => {
    await assert.rejects(
      () =>
        runMux(
          { jobId: 'job-c', video: { url: 'https://media/v' }, audio: { url: 'https://media/a' } },
          {
            getRoot: getRootOf(storage),
            signal: controller.signal,
            onProgress: () => controller.abort(),
          },
        ),
      (error) => {
        assert.equal(error.code, ERROR_CODES.CANCELLED);
        return true;
      },
    );
    assert.deepEqual([...storage.entries.keys()], []);
  });
});

test('runMux: уже отменённый сигнал — CANCELLED, файлы не создавались', async () => {
  const storage = fakeStorage();
  const controller = new AbortController();
  controller.abort();

  await withEnv(new Map(), async ({ calls }) => {
    await assert.rejects(
      () =>
        runMux(
          { jobId: 'job-x', video: { url: 'https://media/v' }, audio: { url: 'https://media/a' } },
          { getRoot: getRootOf(storage), signal: controller.signal },
        ),
      (error) => {
        assert.equal(error.code, ERROR_CODES.CANCELLED);
        return true;
      },
    );
    assert.equal(calls.length, 0);
    assert.deepEqual([...storage.entries.keys()], []);
  });
});

test('runMux: нет пары потоков — NO_FORMATS', async () => {
  await assert.rejects(
    () => runMux({ video: { url: 'https://media/v' } }),
    (error) => {
      assert.equal(error.code, ERROR_CODES.NO_FORMATS);
      return true;
    },
  );
});