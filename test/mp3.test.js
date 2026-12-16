// Кейсы фазы 6: видео без звука, моно, 48 кГц, очень короткое видео
// (docs/media/mp3.md, тест-матрица). Декодирование в браузере проверяется
// живым прогоном; здесь — чистая логика: дублирование моно, ресемплинг,
// границы и отмена. Плюс дисковый staging результата (ADR-18, T9.5): кадры
// уходят в staged-файл пачками, отмена и сбой его убирают.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  encodeMp3,
  floatTo16,
  getStereoChannels,
  resampleChannel,
  runMp3,
} from '../src/background/mp3.js';
import { ERROR_CODES } from '../src/shared/errors.js';

/** Псевдо-AudioBuffer: только то, что читает mp3.js. */
function fakeBuffer({ channels = 2, sampleRate = 44100, seconds = 1 } = {}) {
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

function totalBytes(chunks) {
  return chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
}

function assertMp3Frames(chunks) {
  assert.ok(chunks.length > 0, 'ожидались кадры MP3');
  const head = chunks[0];
  // Заголовок кадра MPEG: 11 единиц синхрослов.
  assert.equal(head[0], 0xff);
  assert.equal(head[1] & 0xe0, 0xe0);
}

test('floatTo16: границы ±1 клипуются, знак сохраняется', () => {
  const out = floatTo16(new Float32Array([1, -1, 0, 2, -2, 0.5]));
  assert.equal(out[0], 0x7fff);
  assert.equal(out[1], -0x8000);
  assert.equal(out[2], 0);
  assert.equal(out[3], 0x7fff);
  assert.equal(out[4], -0x8000);
  assert.equal(out[5], 16383); // 0.5 × 0x7fff
});

test('resampleChannel: та же частота — тот же массив, иначе линейная интерполяция', () => {
  const input = new Float32Array([0, 1]);
  assert.equal(resampleChannel(input, 44100, 44100), input);
  const out = resampleChannel(input, 2, 4);
  assert.equal(out.length, 4);
  // Хвост: за последним сэмплом интерполяция «удерживает» значение (b = a).
  assert.deepEqual([...out], [0, 0.5, 1, 1]);
});

test('resampleChannel: 48 кГц → 44,1 кГц даёт ожидаемую длину', () => {
  const out = resampleChannel(new Float32Array(48000), 48000, 44100);
  assert.equal(out.length, 44100);
});

test('getStereoChannels: моно дублируется в стерео (кейс «моно»)', async () => {
  const buffer = fakeBuffer({ channels: 1, seconds: 1 });
  const { left, right } = await getStereoChannels(buffer);
  assert.equal(left.length, right.length);
  assert.deepEqual([...right.subarray(0, 16)], [...left.subarray(0, 16)]);
});

test('getStereoChannels: стерео 48 кГц ресемплируется на 44,1 кГц (кейс «48 кГц»)', async () => {
  const buffer = fakeBuffer({ channels: 2, sampleRate: 48000, seconds: 1 });
  const { left, right } = await getStereoChannels(buffer);
  assert.equal(left.length, 44100);
  assert.equal(right.length, 44100);
});

test('getStereoChannels: пустой буфер — NO_AUDIO', async () => {
  const empty = { numberOfChannels: 1, sampleRate: 44100, length: 0, getChannelData: () => new Float32Array(0) };
  await assert.rejects(() => getStereoChannels(empty), (error) => error.code === ERROR_CODES.NO_AUDIO);
  await assert.rejects(() => getStereoChannels(null), (error) => error.code === ERROR_CODES.NO_AUDIO);
});

test('encodeMp3: секунда стерео 44,1 кГц при 192 kbps — размер близок к битрейту', async () => {
  const { chunks } = await encodeMp3(fakeBuffer({ channels: 2, seconds: 1 }), 192);
  assertMp3Frames(chunks);
  const expected = (192 * 1000) / 8; // 24 000 Б за секунду CBR
  const actual = totalBytes(chunks);
  assert.ok(Math.abs(actual - expected) / expected < 0.1, `${actual} Б против ${expected} Б`);
});

test('encodeMp3: очень короткое видео (0,3 с) кодируется (кейс «короткое видео»)', async () => {
  const { chunks } = await encodeMp3(fakeBuffer({ channels: 2, seconds: 0.3 }), 192);
  assertMp3Frames(chunks);
  assert.ok(totalBytes(chunks) > 0);
});

test('encodeMp3: моно 48 кГц — дублирование и ресемплинг не роняют энкодер', async () => {
  const { chunks } = await encodeMp3(fakeBuffer({ channels: 1, sampleRate: 48000, seconds: 2 }), 128);
  assertMp3Frames(chunks);
  const expected = (128 * 1000 * 2) / 8;
  const actual = totalBytes(chunks);
  assert.ok(Math.abs(actual - expected) / expected < 0.1, `${actual} Б против ${expected} Б`);
});

test('encodeMp3: прогресс монотонен', async () => {
  const seen = [];
  await encodeMp3(fakeBuffer({ channels: 2, seconds: 2 }), 192, (value) => seen.push(value));
  for (let i = 1; i < seen.length; i += 1) {
    assert.ok(seen[i] >= seen[i - 1], `прогресс пошёл назад: ${seen[i - 1]} → ${seen[i]}`);
  }
});

test('encodeMp3: отмена по сигналу — CANCELLED', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => encodeMp3(fakeBuffer({ channels: 2, seconds: 1 }), 192, undefined, controller.signal),
    (error) => error.code === ERROR_CODES.CANCELLED,
  );
});

test('runMp3: без аудио-потока — NO_AUDIO, сверхлимит длительности — TOO_LONG', async () => {
  await assert.rejects(() => runMp3({}), (error) => error.code === ERROR_CODES.NO_AUDIO);
  await assert.rejects(
    () => runMp3({ audio: { url: 'https://example.test/a' }, durationSec: 7201 }),
    (error) => error.code === ERROR_CODES.TOO_LONG,
  );
});

// ── Подделки (образец test/mux.test.js) ─────────────────────────────────────

const domError = (name, message = name) => {
  const error = new Error(message);
  error.name = name;
  return error;
};

// Поддельный OPFS: каталог 'staging' с журналом пачек у каждой записи.
// getFile отдаёт настоящий File (как OPFS в браузере: тип пустой — именно
// это чинит mimeType в finish), пачки нужны тестам для сверки байтов.
function fakeStorage({ writeError = null } = {}) {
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
              if (writeError) throw writeError;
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
          return new File(entry.chunks, name);
        },
      };
    },
    async removeEntry(name) {
      if (!entries.delete(name)) throw domError('NotFoundError', name);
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
  };
}

// На время теста подменяет fetch (медиа по Range), OfflineAudioContext
// (отдаёт заготовленный буфер вместо декодирования) и URL.createObjectURL
// (читает байты и тип из файла — как настоящий, но синхронно недоступно).
async function withAudioEnv(media, buffer, fn) {
  const createOriginal = URL.createObjectURL;
  const fetchOriginal = globalThis.fetch;
  const offlineOriginal = globalThis.OfflineAudioContext;
  const blobs = new Map();
  const types = new Map();
  let seq = 0;

  URL.createObjectURL = async (file) => {
    const url = `blob:fake/${(seq += 1)}`;
    blobs.set(url, new Uint8Array(await file.arrayBuffer()));
    types.set(url, file.type);
    return url;
  };
  globalThis.OfflineAudioContext = class {
    async decodeAudioData(arrayBuffer) {
      return buffer;
    }
  };
  globalThis.fetch = async (url, init = {}) => {
    const entry = media.get(String(url));
    if (!entry) throw new TypeError('Failed to fetch');
    if (entry.status) return { ok: false, status: entry.status, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
    const range = /bytes=(\d+)-(\d+)/.exec(init.headers?.Range ?? '');
    return mediaResponse(entry.bytes, range);
  };

  try {
    return await fn({ blobs, types });
  } finally {
    URL.createObjectURL = createOriginal;
    globalThis.fetch = fetchOriginal;
    globalThis.OfflineAudioContext = offlineOriginal;
  }
}

const MiB = 1024 * 1024;
const BATCH_LIMIT = MiB + 1024; // пачка закрывается по порогу, хвост кадра — сверху

test('encodeMp3: с writer\'ом кадры уходят пачками, в массиве ничего не копится', async () => {
  const batches = [];
  const result = await encodeMp3(fakeBuffer({ channels: 2, seconds: 30 }), 320, undefined, undefined, async (batch) => batches.push(batch));

  assert.ok(batches.length > 1, `${batches.length} пачек — ожидалось больше одной`);
  for (const batch of batches) {
    assert.ok(batch.byteLength <= BATCH_LIMIT, `пачка ${batch.byteLength} Б крупнее порога`);
    assert.equal(batch[0], 0xff, 'пачка начинается с кадра MP3');
  }
  assert.equal(result.chunks.length, 0, 'кадры не копиятся в памяти');
  assert.equal(result.bytes, totalBytes(batches));
  const expected = (320 * 1000 * 30) / 8;
  assert.ok(Math.abs(result.bytes - expected) / expected < 0.1, `${result.bytes} Б против ${expected} Б`);
});

test('encodeMp3: writer получает те же кадры, что и массив', async () => {
  const buffer = fakeBuffer({ channels: 2, seconds: 1 });
  const plain = await encodeMp3(buffer, 192);
  const batches = [];
  const streamed = await encodeMp3(buffer, 192, undefined, undefined, async (batch) => batches.push(batch));

  assert.equal(streamed.bytes, plain.bytes);
  assert.deepEqual(concat(batches), concat(plain.chunks));
});

// ── runMp3 на staging ───────────────────────────────────────────────────────

test('runMp3: результат пишется на диск — ключ, размер и blob:-URL в ответе', async () => {
  const storage = fakeStorage();
  const bytes = new Uint8Array(2 * MiB + 1234);
  for (let i = 0; i < bytes.byteLength; i += 1) bytes[i] = (i * 37 + 11) % 256;
  const media = new Map([['https://media/aac', { bytes }]]);

  const progress = [];
  await withAudioEnv(media, fakeBuffer({ channels: 2, seconds: 1 }), async ({ blobs, types }) => {
    const result = await runMp3(
      { jobId: 'job-mp3', audio: { url: 'https://media/aac', contentLength: bytes.byteLength }, bitrateKbps: 192 },
      { getRoot: getRootOf(storage), onProgress: (value) => progress.push(value) },
    );

    assert.equal(result.key, 'job-mp3.bin');
    assert.match(result.blobUrl, /^blob:fake\//);
    assert.equal(
      types.get(result.blobUrl),
      'audio/mpeg',
      'blob получает MIME: без него Chromium теряет и расширение имени файла',
    );
    assert.deepEqual([...storage.entries.keys()], ['job-mp3.bin']);

    const entry = storage.entries.get('job-mp3.bin');
    assert.equal(result.sizeBytes, totalBytes(entry.chunks), 'размер — то, что легло на диск');
    assert.equal(result.sizeBytes, blobs.get(result.blobUrl).byteLength, 'blob:-URL отдаёт тот же файл');
    assertMp3Frames(entry.chunks);

    assert.equal(progress.at(-1), 95, 'раннер кончается на 95 %');
    for (let i = 1; i < progress.length; i += 1) {
      assert.ok(progress[i] >= progress[i - 1], `прогресс не откатывается: ${progress[i - 1]} → ${progress[i]}`);
    }
  });
});

test('runMp3: отмена на кодировании — CANCELLED, staged-файл удалён', async () => {
  const storage = fakeStorage();
  const media = new Map([['https://media/aac', { bytes: new Uint8Array(MiB).fill(3) }]]);
  const controller = new AbortController();

  await withAudioEnv(media, fakeBuffer({ channels: 2, seconds: 6 }), async () => {
    await assert.rejects(
      () =>
        runMp3(
          { jobId: 'job-cancel', audio: { url: 'https://media/aac', contentLength: MiB } },
          {
            getRoot: getRootOf(storage),
            signal: controller.signal,
            // Отмена после декодирования: файл уже открыт и что-то в него записано.
            onProgress: (value) => {
              if (value >= 56) controller.abort();
            },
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

test('runMp3: сбой записи — STORAGE_FAILED, staged-файл удалён', async () => {
  const storage = fakeStorage({ writeError: domError('QuotaExceededError') });
  const media = new Map([['https://media/aac', { bytes: new Uint8Array(MiB).fill(3) }]]);

  await withAudioEnv(media, fakeBuffer({ channels: 2, seconds: 1 }), async () => {
    await assert.rejects(
      () =>
        runMp3(
          { jobId: 'job-quota', audio: { url: 'https://media/aac', contentLength: MiB } },
          { getRoot: getRootOf(storage) },
        ),
      (error) => {
        assert.equal(error.code, ERROR_CODES.STORAGE_FAILED);
        return true;
      },
    );
    assert.deepEqual([...storage.entries.keys()], []);
  });
});

test('runMp3: 403 на источнике — FORBIDDEN, staged-файл не создавался', async () => {
  const storage = fakeStorage();
  const media = new Map([['https://media/aac', { status: 403 }]]);

  await withAudioEnv(media, fakeBuffer({ channels: 2, seconds: 1 }), async () => {
    await assert.rejects(
      () => runMp3({ jobId: 'job-403', audio: { url: 'https://media/aac' } }, { getRoot: getRootOf(storage) }),
      (error) => {
        assert.equal(error.code, ERROR_CODES.FORBIDDEN);
        return true;
      },
    );
    assert.deepEqual([...storage.entries.keys()], []);
  });
});