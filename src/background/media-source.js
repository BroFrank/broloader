// Мост медиа-транспорта (ADR-19, T14.2): googlevideo качает вкладка, а не фон.
// Range-запросы со страницы youtube.com проходят без CORS-претензий и без
// host-permission на момент запроса; фон лишь координирует: OPEN → чанки по
// одному (pull) → ABORT. Основной пайплайн T14.3 тянет медиа сам в content
// script (shared/fetch-file.js); мост оставлен совместимым транспортным слоем
// и отдаёт тот же AsyncGenerator<ArrayBuffer>.
//
// Проводник чанков — base64: Chrome сериализует сообщения в JSON, и ArrayBuffer
// границу не переживает (Firefox клонирует структуру, но один код на оба
// браузера дешевле двух путей).
//
// Без tabId (Node-харнесссы тестов, вызов без вкладки) мост отдаёт локальный
// fetchStream/fetchWhole — прежний транспорт внутри того же процесса.
//
// Транспорт запроса к вкладке зависит от контекста: в фоне tabs API есть, и
// запрос идёт напрямую; в offscreen-документе Chrome поддерживается только
// runtime, поэтому там запрос ретранслирует фон (MEDIA_RELAY: offscreen →
// фон → вкладка, ответ тем же путём). Потребителю путь не виден — мост
// отдаёт тот же AsyncGenerator.
import { MESSAGE } from '../shared/constants.js';
import { base64ToBuffer } from '../shared/base64.js';
import { BroLoaderError, ERROR_CODES } from '../shared/errors.js';
import { logInfo } from '../shared/log.js';
import { canSendToTab, sendToBackground, sendToTab } from '../shared/messaging.js';
import { fetchStream, fetchWhole } from '../shared/fetch-file.js';

// OPEN ждёт заголовки и первый чанк (включая повторы чанка): запас над
// сетевым временем — 20 секунд. CHUNK — один чанк с повторами: 60 секунд.
// Оба заметно больше DEFAULT_TIMEOUT_MS моста (8 с): чанк 1 МиБ на медленной
// линии таймаутом считаться не должен.
const MEDIA_OPEN_TIMEOUT_MS = 20_000;
const MEDIA_CHUNK_TIMEOUT_MS = 60_000;
const MEDIA_ABORT_TIMEOUT_MS = 2_000;

// Запас внешнего таймаута ретрансляции над внутренним: offscreen ждёт фон,
// а фон в это время ждёт вкладку — два хода обязаны уложиться вместе.
const MEDIA_RELAY_MARGIN_MS = 5_000;

let sequence = 0;

function abortError() {
  return new BroLoaderError(ERROR_CODES.CANCELLED, 'загрузка отменена');
}

// Отмена не обязана дожидаться ответа на полетевший CHUNK: сигнал рвёт ожидание
// сразу, а сам запрос добивает MEDIA_ABORT в finally генератора.
// Promise создаётся лениво (thunk): при уже сорвавшемся сигнале запрос не
// отправляется вовсе — иначе его таймаут отклонился бы без слушателя.
function raceAbort(makePromise, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => reject(abortError());
    signal?.addEventListener('abort', onAbort, { once: true });
    makePromise().then(
      (value) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal?.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function abortRemote(tabId, streamId) {
  tabRequest(tabId, MESSAGE.MEDIA_ABORT, { streamId }, MEDIA_ABORT_TIMEOUT_MS).catch(() => {
    // Вкладка могла закрыться: зачистка и так умрёт вместе с документом.
  });
}

// Запрос к вкладке: напрямую (фон — tabs API есть) или через ретрансляцию
// фоном (offscreen-документ Chrome: tabs там не поддерживается — только
// runtime). Таймаут ретрансляции больше внутреннего на величину запаса.
function tabRequest(tabId, type, payload, timeoutMs) {
  if (canSendToTab) return sendToTab(tabId, type, payload, { timeoutMs });
  return sendToBackground(
    MESSAGE.MEDIA_RELAY,
    { tabId, type, payload, timeoutMs },
    { timeoutMs: timeoutMs + MEDIA_RELAY_MARGIN_MS },
  );
}

// Ответ вкладки обязан быть данными состояния ({ chunk, received, total,
// done }): null — признак того, что ответ подменил слушатель без разбора
// типа, и тянуть дальше pull бессмысленно.
function expectState(value) {
  if (!value || typeof value !== 'object') {
    throw new BroLoaderError(ERROR_CODES.NO_RECEIVER, 'вкладка вернула пустой ответ');
  }
  return value;
}

/**
 * Открывает медиа-поток. С tabId — удалённый: чанками владеет контент-скрипт
 * вкладки (MEDIA_OPEN/CHUNK/ABORT), мост тянет их по одному, сохраняя
 * backpressure и семантику отмены. Без tabId — локальный fetch (прежний путь).
 * @param {{
 *   tabId?: number | null,
 *   url: string,
 *   expectedBytes?: number,
 *   noRange?: boolean,
 *   signal?: AbortSignal,
 *   onProgress?: (value: { received: number, total: number }) => void,
 * }} spec
 * @returns {AsyncGenerator<ArrayBuffer, { received: number, total: number }, void>}
 */
export async function* openMediaStream(spec) {
  const { tabId, url, expectedBytes = 0, noRange = false, signal, onProgress } = spec ?? {};

  if (tabId == null) {
    // Возврат значения генератора ({ received, total }) обязан пройти наружу.
    return yield* noRange
      ? fetchWhole({ url, expectedBytes, signal, onProgress })
      : fetchStream({ url, expectedBytes, signal, onProgress });
  }

  const streamId = `st-${++sequence}`;
  logInfo('net', 'media_open', {
    tabId,
    streamId,
    noRange,
    expectedBytes: Number(expectedBytes) || null,
  });

  let state;
  try {
    state = expectState(
      await raceAbort(
        () =>
          tabRequest(
            tabId,
            MESSAGE.MEDIA_OPEN,
            { streamId, url, expectedBytes, noRange },
            MEDIA_OPEN_TIMEOUT_MS,
          ),
        signal,
      ),
    );

    for (;;) {
      onProgress?.({ received: state.received ?? 0, total: state.total ?? 0 });
      if (state.done) break;
      yield base64ToBuffer(state.chunk);
      state = expectState(
        await raceAbort(
          () => tabRequest(tabId, MESSAGE.MEDIA_CHUNK, { streamId }, MEDIA_CHUNK_TIMEOUT_MS),
          signal,
        ),
      );
    }
    return { received: state.received ?? 0, total: state.total ?? 0 };
  } catch (error) {
    if (signal?.aborted && !(error instanceof BroLoaderError && error.code === ERROR_CODES.CANCELLED)) {
      throw abortError();
    }
    throw error;
  } finally {
    // Уборка на всех исходах: done (вкладке уже нечего держать), ошибка, отмена,
    // return() потребителя. Стримы, дожившие до конца документа, ей не страшны.
    abortRemote(tabId, streamId);
    logInfo('net', 'media_done', {
      tabId,
      streamId,
      received: state?.received ?? null,
      total: state?.total ?? null,
      done: state?.done === true,
    });
  }
}

/**
 * Обработчик MEDIA_RELAY в фоне: offscreen-документ Chrome не имеет tabs API
 * (поддерживается только runtime), поэтому его медиа-запросы к вкладке
 * пересылает фон — с тем же таймаутом, что поставил потребитель, и тем же
 * конвертом ответа. Ретрансляция сквозная: данные и ошибки идут как есть.
 * @param {{ tabId?: number, type?: string, payload?: Record<string, unknown>, timeoutMs?: number }} [request]
 */
export async function relayToTab(request) {
  const { tabId, type, payload, timeoutMs } = request ?? {};
  if (!Number.isInteger(tabId) || typeof type !== 'string') {
    throw new BroLoaderError(ERROR_CODES.UNKNOWN, 'ретрансляция без вкладки или типа');
  }
  return sendToTab(tabId, type, payload ?? {}, { timeoutMs });
}