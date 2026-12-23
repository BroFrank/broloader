// T9.3: дисковый staging (ADR-18) на поддельных файловых handles.
// Проверяем контракт модуля: последовательная запись без накопления,
// finish → blob:-URL + размер + ключ, cancel/remove, prune сирот,
// понятные ошибки квоты и недоступного OPFS.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ERROR_CODES } from '../src/shared/errors.js';
import {
  openStagedFile,
  pruneStaleStaging,
  removeStagedFile,
  stagedKeysForJob,
} from '../src/background/staging.js';

const domError = (name, message = name) => {
  const error = new Error(message);
  error.name = name;
  return error;
};

// Поддельный OPFS: каталог 'staging' с записями, у каждой — журнал чанков
// (порядок записи виден), флаг закрытия и ленивый getFile с размером.
// realFile — getFile отдаёт настоящий File (как OPFS в браузере).
function fakeStorage({ quotaBytes = Number.POSITIVE_INFINITY, removeError = null, realFile = false } = {}) {
  const entries = new Map();
  let closeCalls = 0;
  let flushCalls = 0;

  const dir = {
    async getFileHandle(name, options) {
      if (!entries.has(name)) {
        if (!options?.create) throw domError('NotFoundError', name);
        entries.set(name, { chunks: [], closed: false, aborted: false });
      }
      const entry = entries.get(name);
      return {
        async createWritable() {
          let written = 0;
          return {
            async write(chunk) {
              const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
              if (written + bytes.byteLength > quotaBytes) throw domError('QuotaExceededError');
              written += bytes.byteLength;
              entry.chunks.push(bytes);
            },
            async close() {
              closeCalls += 1;
              entry.closed = true;
            },
            async flush() {
              flushCalls += 1;
            },
            async abort() {
              entry.aborted = true;
              entry.closed = true;
            },
          };
        },
        async getFile() {
          if (!entry.closed) throw domError('NoModificationAllowedError', 'file not closed');
          if (realFile) return new File(entry.chunks, name);
          return { size: entry.chunks.reduce((sum, bytes) => sum + bytes.byteLength, 0) };
        },
      };
    },
    async removeEntry(name) {
      if (removeError) throw removeError;
      if (!entries.delete(name)) throw domError('NotFoundError', name);
    },
    async *keys() {
      yield* entries.keys();
    },
  };

  const root = {
    async getDirectoryHandle(name, options) {
      assert.equal(name, 'staging', 'staging живёт в своём подкаталоге корня');
      assert.equal(options?.create, true);
      return dir;
    },
  };

  return {
    root,
    dir,
    entries,
    closeCalls: () => closeCalls,
    flushCalls: () => flushCalls,
  };
}

const getRoot = (storage) => async () => storage.root;

// У Node URL.createObjectURL принимает только Blob — на время теста ставим
// подмену, возвращающую детерминированный URL по размеру файла.
async function withBlobUrl(fn) {
  const original = URL.createObjectURL;
  URL.createObjectURL = (file) => `blob:fake/${file.size}`;
  try {
    return await fn();
  } finally {
    URL.createObjectURL = original;
  }
}

test('write → finish: чанки пишутся последовательно, отдаются blob:-URL, размер и ключ', async () => {
  await withBlobUrl(async () => {
    const storage = fakeStorage();
    const file = await openStagedFile('job-1700000000000-1', { getRoot: getRoot(storage) });
    assert.equal(file.key, 'job-1700000000000-1.bin');

    await file.write(new Uint8Array([1, 2, 3]));
    await file.write(new Uint8Array([4, 5]));
    const result = await file.finish();

    assert.equal(result.blobUrl, 'blob:fake/5');
    assert.equal(result.sizeBytes, 5);
    assert.equal(result.key, file.key);

    const entry = storage.entries.get(file.key);
    assert.deepEqual(
      [...entry.chunks[0], ...entry.chunks[1]],
      [1, 2, 3, 4, 5],
      'порядок чанков на диске сохранён',
    );
    assert.equal(entry.closed, true);

    // Повторный finish идемпотентен: файл закрывается один раз.
    const again = await file.finish();
    assert.equal(again.blobUrl, result.blobUrl);
    assert.equal(storage.closeCalls(), 1);
  });
});

test('finish({ mimeType }): File с пустым типом оборачивается, байты не копируются', async () => {
  const original = URL.createObjectURL;
  const captured = [];
  URL.createObjectURL = (file) => {
    captured.push(file);
    return `blob:fake/${file.size}`;
  };
  try {
    const storage = fakeStorage({ realFile: true });

    // С mimeType — blob получает тип; тот же файл без типа остаётся как есть.
    const withType = await openStagedFile('job-mime-1', { getRoot: getRoot(storage) });
    await withType.write(new Uint8Array([1, 2, 3]));
    const result = await withType.finish({ mimeType: 'audio/mpeg' });

    assert.ok(captured[0] instanceof Blob, 'createObjectURL получил Blob');
    assert.equal(captured[0].type, 'audio/mpeg');
    assert.equal(captured[0].size, 3);
    assert.equal(result.blobUrl, 'blob:fake/3');
    assert.equal(result.sizeBytes, 3);

    const plain = await openStagedFile('job-mime-2', { getRoot: getRoot(storage) });
    await plain.write(new Uint8Array([9]));
    await plain.finish();
    assert.equal(captured[1].type, '', 'без mimeType тип не подставляется');
  } finally {
    URL.createObjectURL = original;
  }
});

test('write принимает ArrayBuffer', async () => {
  await withBlobUrl(async () => {
    const storage = fakeStorage();
    const file = await openStagedFile('job-ab', { getRoot: getRoot(storage) });
    await file.write(new Uint8Array([7, 8]).buffer);
    const result = await file.finish();
    assert.equal(result.sizeBytes, 2);
  });
});

test('имя файла безопасно: посторонние символы job id вычищены', async () => {
  const storage = fakeStorage();
  const file = await openStagedFile('job-1/a b:c', { getRoot: getRoot(storage) });
  assert.match(file.key, /^[A-Za-z0-9._-]+\.bin$/);
});

test('cancel: прерывает запись и удаляет файл; повторный cancel без ошибок', async () => {
  const storage = fakeStorage();
  const file = await openStagedFile('job-cancel', { getRoot: getRoot(storage) });
  const entry = storage.entries.get(file.key);
  await file.write(new Uint8Array([1]));

  assert.equal(await file.cancel(), true);
  assert.equal(entry.aborted, true);
  assert.equal(storage.entries.has(file.key), false);

  // Файла уже нет — NotFoundError не считается ошибкой отмены.
  assert.equal(await file.cancel(), false);
});

test('квота: QuotaExceededError становится STORAGE_FAILED с offset', async () => {
  const storage = fakeStorage({ quotaBytes: 4 });
  const file = await openStagedFile('job-quota', { getRoot: getRoot(storage) });
  await file.write(new Uint8Array(4));

  await assert.rejects(
    () => file.write(new Uint8Array([1])),
    (error) => {
      assert.equal(error.code, ERROR_CODES.STORAGE_FAILED);
      assert.equal(error.details.phase, 'write');
      assert.equal(error.details.offset, 4);
      assert.equal(error.details.errorName, 'QuotaExceededError');
      return true;
    },
  );
});

test('OPFS недоступен — понятная STORAGE_FAILED (в Node navigator.storage нет)', async () => {
  await assert.rejects(
    () => openStagedFile('job-noopfs'),
    (error) => {
      assert.equal(error.code, ERROR_CODES.STORAGE_FAILED);
      return true;
    },
  );
});

test('сбой getDirectoryHandle — STORAGE_FAILED с фазой', async () => {
  await assert.rejects(
    () => openStagedFile('job-root', { getRoot: async () => { throw new Error('boom'); } }),
    (error) => {
      assert.equal(error.code, ERROR_CODES.STORAGE_FAILED);
      assert.equal(error.details.phase, 'root');
      return true;
    },
  );
});

test('removeStagedFile: существующий файл удалён, отсутствующий — false', async () => {
  const storage = fakeStorage();
  const file = await openStagedFile('job-remove', { getRoot: getRoot(storage) });
  await file.write(new Uint8Array([1]));

  assert.equal(await removeStagedFile(file.key, { getRoot: getRoot(storage) }), true);
  assert.equal(await removeStagedFile(file.key, { getRoot: getRoot(storage) }), false);
});

test('removeStagedFile: неожиданная ошибка превращается в STORAGE_FAILED', async () => {
  const storage = fakeStorage({ removeError: domError('UnknownError', 'сбой диска') });
  await assert.rejects(
    () => removeStagedFile('job-x.bin', { getRoot: getRoot(storage) }),
    (error) => {
      assert.equal(error.code, ERROR_CODES.STORAGE_FAILED);
      assert.equal(error.details.phase, 'remove');
      return true;
    },
  );
});

test('write: запись сбрасывается на диск пачками по 32 МиБ (T14.4)', async () => {
  await withBlobUrl(async () => {
    const storage = fakeStorage();
    const file = await openStagedFile('job-flush', { getRoot: getRoot(storage) });
    const chunk = new Uint8Array(1024 * 1024);
    // 31 МиБ — ещё не пора; 32-й запускает flush; 33-й снова копит.
    for (let i = 0; i < 31; i += 1) await file.write(chunk);
    assert.equal(storage.flushCalls(), 0);
    await file.write(chunk);
    assert.equal(storage.flushCalls(), 1);
    await file.write(chunk);
    assert.equal(storage.flushCalls(), 1);
    await file.finish();
    assert.equal(storage.entries.get(file.key).closed, true);
  });
});

test('pruneStaleStaging: сироты удалены, живые задачи сохранены', async () => {
  const storage = fakeStorage();
  for (const id of ['job-a', 'job-b', 'job-c']) {
    const file = await openStagedFile(id, { getRoot: getRoot(storage) });
    await file.write(new Uint8Array([1]));
  }

  const result = await pruneStaleStaging({
    keep: new Set(['job-b.bin']),
    getRoot: getRoot(storage),
  });

  assert.deepEqual(
    { removed: result.removed, kept: result.kept, failed: result.failed },
    { removed: 2, kept: 1, failed: [] },
  );
  assert.deepEqual([...storage.entries.keys()], ['job-b.bin']);

  // Без keep удаляется всё содержимое staging-каталога.
  const rest = await pruneStaleStaging({ getRoot: getRoot(storage) });
  assert.equal(rest.removed, 1);
  assert.equal(storage.entries.size, 0);
});

test('stagedKeysForJob: ключи совпадают с файлами раннеров до их finish', async () => {
  const storage = fakeStorage();
  const jobId = 'job-1700000000000-7';
  // Финальный файл и payload склейки создаются самими раннерами — имена
  // должны совпасть с выведенными из job id (иначе prune съест живое).
  const final = await openStagedFile(jobId, { getRoot: getRoot(storage) });
  const payload = await openStagedFile(`${jobId}-payload`, { getRoot: getRoot(storage) });
  await final.write(new Uint8Array([1]));
  await payload.write(new Uint8Array([2]));

  const keys = stagedKeysForJob(jobId);
  assert.deepEqual([...keys].sort(), [final.key, payload.key].sort());
  assert.deepEqual([...keys].sort(), [`${jobId}.bin`, `${jobId}-payload.bin`].sort());

  // prune с этим keep не трогает ни один из файлов.
  const result = await pruneStaleStaging({ keep: keys, getRoot: getRoot(storage) });
  assert.deepEqual({ removed: result.removed, kept: result.kept }, { removed: 0, kept: 2 });
});
