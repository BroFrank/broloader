// Хост staged-моста (ADR-19, T14.3): принимает чанки пайплайна из content
// script и пишет их в OPFS, потому что OPFS и URL.createObjectURL живут в
// контексте расширения. В Chrome это offscreen-документ (мост сохранения),
// в Firefox — background page; content script не знает, кто именно держит
// дескрипторы, и шлёт те же сообщения единого канала (shared/messaging.js).
//
// Дескриптор stageId живёт в карте хоста до STAGED_RELEASE (успех) или
// STAGED_CANCEL (ошибка/отмена). Копирование payload → final для faststart
// (STAGED_COPY) выполняется здесь же: blob:-URL payload'а доступен только
// этому контексту, и гонять мегабайты обратно на страницу незачем.
import { base64ToBuffer } from '../shared/base64.js';
import { MESSAGE } from '../shared/constants.js';
import { BroLoaderError, ERROR_CODES } from '../shared/errors.js';
import { logInfo } from '../shared/log.js';
import { createLocalStaged } from './staging.js';

const staged = createLocalStaged();
// stageId → { handle, controller }.
const handles = new Map();
let sequence = 0;

function entryOrThrow(stageId) {
  const entry = handles.get(stageId);
  if (!entry) {
    throw new BroLoaderError(ERROR_CODES.STORAGE_FAILED, `staged: неизвестный дескриптор ${stageId || '?'}`);
  }
  return entry;
}

async function openHandle(payload) {
  const name = payload?.name;
  if (typeof name !== 'string' || !name) {
    throw new BroLoaderError(ERROR_CODES.STORAGE_FAILED, 'staged: не задано имя файла');
  }
  const handle = await staged.open(name);
  const stageId = `st-${++sequence}`;
  handles.set(stageId, { handle, controller: null });
  logInfo('staging', 'bridge_open', { stageId, key: handle.key });
  return { stageId, key: handle.key };
}

async function writeHandle(payload) {
  const entry = entryOrThrow(payload?.stageId);
  let bytes;
  if (typeof payload?.data === 'string') {
    bytes = new Uint8Array(base64ToBuffer(payload.data));
  } else if (payload?.data instanceof ArrayBuffer) {
    bytes = new Uint8Array(payload.data);
  } else if (ArrayBuffer.isView(payload?.data)) {
    bytes = new Uint8Array(payload.data.buffer, payload.data.byteOffset, payload.data.byteLength);
  } else {
    throw new BroLoaderError(ERROR_CODES.STORAGE_FAILED, 'staged: нет данных для записи');
  }
  await entry.handle.write(bytes);
  return { written: bytes.byteLength };
}

async function finishHandle(payload) {
  const entry = entryOrThrow(payload?.stageId);
  return entry.handle.finish({ mimeType: payload?.mimeType });
}

async function copyHandles(payload) {
  const sourceId = payload?.sourceId;
  const targetId = payload?.targetId;
  const source = entryOrThrow(sourceId);
  const target = entryOrThrow(targetId);
  const controller = new AbortController();
  source.controller = controller;
  target.controller = controller;
  try {
    const result = await source.handle.copyTo(target.handle, { signal: controller.signal });
    // Payload уже удалён и его blob:-URL отозван внутри copyStagedFile:
    // дескриптор больше не нужен. Финальный файл остаётся до release.
    handles.delete(sourceId);
    return { sizeBytes: result.sizeBytes, key: target.handle.key };
  } finally {
    if (source.controller === controller) source.controller = null;
    if (target.controller === controller) target.controller = null;
  }
}

async function cancelHandle(payload) {
  const stageId = payload?.stageId;
  const entry = handles.get(stageId);
  if (!entry) return { cancelled: false };
  entry.controller?.abort();
  let removed = false;
  try {
    removed = await entry.handle.cancel();
  } finally {
    handles.delete(stageId);
  }
  logInfo('staging', 'bridge_cancel', { stageId });
  return { cancelled: true, removed };
}

function releaseHandle(payload) {
  // Файл и blob:-URL остаются жить: ими распоряжается фон (downloads +
  // removeStagedFile/revoke). Освобождаем только карту дескрипторов.
  return { released: handles.delete(payload?.stageId) };
}

/**
 * Обрабатывает сообщение staged-моста. Вызывается из offscreen (Chrome)
 * или из фонового обработчика app.js (Firefox).
 * @param {{ type?: string, payload?: Record<string, any> }} message
 */
export async function handleStageMessage(message) {
  switch (message?.type) {
    case MESSAGE.STAGED_OPEN:
      return openHandle(message.payload ?? {});
    case MESSAGE.STAGED_WRITE:
      return writeHandle(message.payload ?? {});
    case MESSAGE.STAGED_FINISH:
      return finishHandle(message.payload ?? {});
    case MESSAGE.STAGED_COPY:
      return copyHandles(message.payload ?? {});
    case MESSAGE.STAGED_CANCEL:
      return cancelHandle(message.payload ?? {});
    case MESSAGE.STAGED_RELEASE:
      return releaseHandle(message.payload ?? {});
    default:
      return { ignored: true };
  }
}

/** Сколько дескрипторов открыто (для тестов и диагностики). */
export function stageHandleCount() {
  return handles.size;
}
