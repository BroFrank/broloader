// Кольцевой журнал в storage.local. Пишет только фон, поэтому гонок между
// вкладками нет. Чанки по 50 записей не переписывают весь журнал на каждый flush.
import { STORAGE_KEYS } from '../shared/constants.js';
import { collectLogEnvironment } from '../shared/log-env.js';
import { sanitizeData, truncateString } from '../shared/log-redact.js';
import { buildReport } from '../shared/log-report.js';
import {
  clearLogSnapshot,
  LOG_CHUNK_BYTES,
  LOG_CHUNK_SIZE,
  LOG_MAX_BYTES,
  LOG_MAX_ENTRIES,
  LOG_MAX_ERRORS,
  LOG_VERSION,
  pruneStaleErrors,
  readLogSnapshot,
} from '../shared/log-storage.js';
import { api, promisify } from '../shared/platform.js';

const localGet = promisify((...args) => api.storage.local.get(...args));
const localSet = promisify((...args) => api.storage.local.set(...args));
const localRemove = promisify((...args) => api.storage.local.remove(...args));

let head = null;
let errors = [];
let currentChunk = null;
let pending = [];
let flushTimer = null;
let writeChain = Promise.resolve();
let loadPromise = null;

function createHead() {
  return {
    version: LOG_VERSION,
    nextChunk: 1,
    chunks: [],
    total: 0,
    bytes: 0,
    updatedAt: Date.now(),
  };
}

function entryBytes(entry) {
  try {
    return JSON.stringify(entry).length + 1;
  } catch {
    return 200;
  }
}

function chunkBytes(entries) {
  return entries.reduce((sum, entry) => sum + entryBytes(entry), 0);
}

function chunkMeta(chunk) {
  const entries = chunk?.entries ?? [];
  return {
    id: chunk.id,
    count: entries.length,
    bytes: chunkBytes(entries),
    firstT: entries[0]?.t ?? 0,
    lastT: entries[entries.length - 1]?.t ?? 0,
  };
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const level = ['debug', 'info', 'warn', 'error'].includes(raw.lvl) ? raw.lvl : 'info';
  const entry = {
    t: Number.isFinite(raw.t) ? raw.t : Date.now(),
    seq: Number.isFinite(raw.seq) ? raw.seq : 0,
    sid: truncateString(raw.sid ?? '', 64),
    ctx: truncateString(raw.ctx ?? 'unknown', 24),
    lvl: level,
    scope: truncateString(raw.scope ?? 'app', 48),
    event: truncateString(raw.event ?? 'message', 80),
  };
  if (Number.isInteger(raw.tab)) entry.tab = raw.tab;
  if (raw.data !== undefined) entry.data = sanitizeData(raw.data);
  return entry;
}

async function recoverHead() {
  try {
    const all = await localGet(null);
    const chunks = Object.keys(all ?? {})
      .filter((key) => key.startsWith(STORAGE_KEYS.LOG_CHUNK_PREFIX))
      .map((key) => {
        const id = Number(key.slice(STORAGE_KEYS.LOG_CHUNK_PREFIX.length));
        const entries = Array.isArray(all[key]?.entries) ? all[key].entries : [];
        return {
          id,
          count: entries.length,
          bytes: chunkBytes(entries),
          firstT: entries[0]?.t ?? 0,
          lastT: entries[entries.length - 1]?.t ?? 0,
        };
      })
      .filter((chunk) => Number.isInteger(chunk.id))
      .sort((a, b) => a.id - b.id);

    if (chunks.length === 0) return null;
    return {
      version: LOG_VERSION,
      nextChunk: Math.max(...chunks.map((chunk) => chunk.id)) + 1,
      chunks,
      total: chunks.reduce((sum, chunk) => sum + chunk.count, 0),
      bytes: chunks.reduce((sum, chunk) => sum + chunk.bytes, 0),
      updatedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

async function ensureLoaded() {
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    let storedHead = null;
    try {
      const stored = await localGet({ [STORAGE_KEYS.LOG_HEAD]: null });
      storedHead = stored?.[STORAGE_KEYS.LOG_HEAD] ?? null;
      const storedErrors = await localGet({ [STORAGE_KEYS.LOG_ERRORS]: [] });
      errors = Array.isArray(storedErrors?.[STORAGE_KEYS.LOG_ERRORS])
        ? storedErrors[STORAGE_KEYS.LOG_ERRORS].slice(-LOG_MAX_ERRORS)
        : [];
    } catch {
      storedHead = null;
      errors = [];
    }

    if (!storedHead || typeof storedHead !== 'object' || !Array.isArray(storedHead.chunks)) {
      storedHead = await recoverHead();
    }
    head = storedHead ?? createHead();
    head.chunks = (head.chunks ?? []).filter((chunk) => chunk && Number.isInteger(chunk.id));
    head.total = head.chunks.reduce((sum, chunk) => sum + (Number(chunk.count) || 0), 0);
    head.bytes = head.chunks.reduce((sum, chunk) => sum + (Number(chunk.bytes) || 0), 0);
    if (!Number.isInteger(head.nextChunk)) {
      head.nextChunk = Math.max(0, ...head.chunks.map((chunk) => chunk.id)) + 1;
    }

    const last = head.chunks[head.chunks.length - 1];
    if (last) {
      try {
        const key = `${STORAGE_KEYS.LOG_CHUNK_PREFIX}${last.id}`;
        const storedChunk = await localGet({ [key]: null });
        const entries = Array.isArray(storedChunk?.[key]?.entries) ? storedChunk[key].entries : [];
        if (entries.length > 0) {
          currentChunk = { id: last.id, entries };
          head.chunks[head.chunks.length - 1] = chunkMeta(currentChunk);
        }
      } catch {
        // чанк мог быть удалён при обрезке
      }
    }
    trimHead();
    // Буфер ошибок подчиняем окну кольца и персистим сразу: popup для
    // отчёта читает storage напрямую, до flush'а фона (разбор лога 10.12, §4).
    const pruned = pruneStaleErrors(errors, head.chunks);
    if (pruned !== errors) {
      errors = pruned;
      await localSet({ [STORAGE_KEYS.LOG_ERRORS]: errors });
    }
  })().catch(() => {
    head = createHead();
    errors = [];
    currentChunk = null;
  });
  return loadPromise;
}

function trimHead() {
  if (!head) return [];
  const removed = [];
  while (
    (head.total > LOG_MAX_ENTRIES || head.bytes > LOG_MAX_BYTES)
    && head.chunks.length > 1
  ) {
    const chunk = head.chunks.shift();
    if (!chunk) break;
    head.total -= Number(chunk.count) || 0;
    head.bytes -= Number(chunk.bytes) || 0;
    removed.push(`${STORAGE_KEYS.LOG_CHUNK_PREFIX}${chunk.id}`);
  }
  return removed;
}

async function writeChunk(chunk) {
  if (!chunk || chunk.entries.length === 0) return;
  await localSet({
    [`${STORAGE_KEYS.LOG_CHUNK_PREFIX}${chunk.id}`]: { entries: chunk.entries },
  });
}

async function doFlush() {
  await ensureLoaded();
  if (pending.length === 0) return;

  const batch = pending.splice(0, pending.length);
  const newErrors = [];

  for (const raw of batch) {
    const entry = normalizeEntry(raw);
    if (!entry) continue;
    if (entry.lvl === 'error') newErrors.push(entry);

    if (
      !currentChunk
      || currentChunk.entries.length >= LOG_CHUNK_SIZE
      || chunkBytes(currentChunk.entries) >= LOG_CHUNK_BYTES
    ) {
      await writeChunk(currentChunk);
      currentChunk = { id: head.nextChunk, entries: [] };
      head.nextChunk += 1;
      head.chunks.push({ id: currentChunk.id, count: 0, bytes: 0, firstT: 0, lastT: 0 });
    }

    currentChunk.entries.push(entry);
    const meta = head.chunks[head.chunks.length - 1];
    const size = entryBytes(entry);
    meta.count += 1;
    meta.bytes += size;
    meta.firstT ||= entry.t;
    meta.lastT = entry.t;
    head.total += 1;
    head.bytes += size;
  }

  await writeChunk(currentChunk);

  if (newErrors.length > 0) {
    errors.push(...newErrors);
    if (errors.length > LOG_MAX_ERRORS) errors = errors.slice(-LOG_MAX_ERRORS);
    await localSet({ [STORAGE_KEYS.LOG_ERRORS]: errors });
  }

  const removed = trimHead();
  // Обрезка кольца могла сдвинуть начало окна вперёд: старые ошибки не
  // должны сидеть рядом со свежими событиями (разбор лога 10.12, §4).
  const pruned = pruneStaleErrors(errors, head.chunks);
  if (pruned !== errors) {
    errors = pruned;
    await localSet({ [STORAGE_KEYS.LOG_ERRORS]: errors });
  }
  head.updatedAt = Date.now();
  await localSet({ [STORAGE_KEYS.LOG_HEAD]: head });
  if (removed.length > 0) await localRemove(removed);
}

function enqueueFlush(immediate = false) {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  flushTimer = setTimeout(() => {
    flushTimer = null;
    writeChain = writeChain.then(doFlush).catch(() => {
      // storage временно недоступен: следующая запись попробует снова
    });
  }, immediate ? 0 : 500);
}

/**
 * @param {Array<Record<string, unknown>>} entries
 * @param {{ tabId?: number|null }} [options]
 */
export function appendLogs(entries, { tabId = null } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return { accepted: true };
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const copy = { ...entry };
    if (Number.isInteger(tabId) && !Number.isInteger(copy.tab)) copy.tab = tabId;
    pending.push(copy);
  }
  if (pending.length > 2000) pending.splice(0, pending.length - 2000);
  const hasError = entries.some((entry) => entry?.lvl === 'error');
  enqueueFlush(hasError);
  return { accepted: true };
}

export async function flushLogs() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  writeChain = writeChain.then(doFlush).catch(() => {});
  await writeChain;
  return { flushed: true };
}

export async function clearLogs() {
  pending = [];
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  await writeChain.catch(() => {});
  await clearLogSnapshot();
  head = createHead();
  errors = [];
  currentChunk = null;
  loadPromise = null;
  await localSet({
    [STORAGE_KEYS.LOG_HEAD]: head,
    [STORAGE_KEYS.LOG_ERRORS]: [],
  });
  return { cleared: true };
}

/**
 * @param {{ page?: string|null, videoId?: string|null, viewport?: { width: number, height: number, dpr: number }|null }} [extra]
 */
export async function getLogReport(extra = {}) {
  await flushLogs();
  const snapshot = await readLogSnapshot();
  const meta = await collectLogEnvironment(extra);
  return buildReport({ ...snapshot, meta });
}
