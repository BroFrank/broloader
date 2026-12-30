// Общие константы фона, контента и popup.

// Сайт сообщения по умолчанию: фон принимает siteId в GET_FORMATS/START_JOB/
// GET_JOBS, но senders ещё его не шлют (совместимость — T2.3). Переименование
// videoId в mediaId — отдельная будущая задача при появлении второго сайта.
export const DEFAULT_SITE_ID = 'youtube';

// Типы сообщений единого канала (shared/messaging.js).
export const MESSAGE = Object.freeze({
  PING: 'ping',
  GET_FORMATS: 'get_formats',
  PLAYER_FETCH: 'player_fetch',
  GET_JOBS: 'get_jobs',
  START_JOB: 'start_job',
  JOB_PROGRESS: 'job_progress',
  CANCEL_JOB: 'cancel_job',
  // Тяжёлый медиа-пайплайн теперь выполняется в content script страницы
  // (ADR-19, T14.3): фон поручает запуск вкладке и получает прогресс/итог
  // отдельными сообщениями. PIPELINE_RUN отвечает сразу { started: true },
  // результат приходит PIPELINE_DONE/FAILED; отмена — PIPELINE_CANCEL.
  PIPELINE_RUN: 'pipeline_run',
  PIPELINE_PROGRESS: 'pipeline_progress',
  PIPELINE_DONE: 'pipeline_done',
  PIPELINE_FAILED: 'pipeline_failed',
  PIPELINE_CANCEL: 'pipeline_cancel',
  // Мост записи staged-файла (ADR-19): content script шлёт готовые чанки
  // mux/mp3, хранилище ведёт контекст с OPFS и URL.createObjectURL —
  // offscreen в Chrome или background page в Firefox. STAGED_COPY копирует
  // payload-файл склейки в финальный внутри этого контекста, не гоняя
  // мегабайты обратно на страницу.
  STAGED_OPEN: 'staged_open',
  STAGED_WRITE: 'staged_write',
  STAGED_FINISH: 'staged_finish',
  STAGED_COPY: 'staged_copy',
  STAGED_CANCEL: 'staged_cancel',
  STAGED_RELEASE: 'staged_release',
  // Обмен с offscreen-документом Chrome (мост сохранения): отзыв blob:-URL.
  OFFSCREEN_REVOKE: 'offscreen_revoke',
  // Сообщения диагностического журнала — в diagnostics/constants.js (T4.1),
  // чтобы не попадать в release-бандл.
  CONTENT_PING: 'content_ping',
  // Медиа-транспорт со страницы (ADR-19, T14.2): фон просит вкладку качать
  // googlevideo чанками, контент отдаёт их по одному (pull-модель). Обработчик
  // живёт в контентном адаптере сайта (sites/youtube/content/media-streams.js),
  // мост — background/media-source.js.
  MEDIA_OPEN: 'media_open',
  MEDIA_CHUNK: 'media_chunk',
  MEDIA_ABORT: 'media_abort',
  // Ретрансляция медиа-запроса через фон: в offscreen-документе Chrome
  // поддерживается только runtime (tabs там нет), поэтому запрос к вкладке
  // едет offscreen → фон → вкладка. Payload: { tabId, type, payload,
  // timeoutMs }; обработчик — media-source.relayToTab.
  MEDIA_RELAY: 'media_relay',
  // Host permissions (docs/architecture.md): проверка и запрос живут в фоне —
  // контент и popup обращаются к нему единым каналом.
  GET_PERMISSIONS: 'get_permissions',
  REQUEST_PERMISSIONS: 'request_permissions',
});

// Типы staged-моста: в Chrome их обрабатывает offscreen напрямую (SW может
// спать), в Firefox — фоновая страница.
export const STAGED_MESSAGE_TYPES = Object.freeze(new Set([
  MESSAGE.STAGED_OPEN,
  MESSAGE.STAGED_WRITE,
  MESSAGE.STAGED_FINISH,
  MESSAGE.STAGED_COPY,
  MESSAGE.STAGED_CANCEL,
  MESSAGE.STAGED_RELEASE,
]));

// Ключи storage.local. Ключи журнала (log:head, log:chunk:, log:errors) и флаг
// подробного журнала (debug) — в diagnostics/constants.js (T4.1).
export const STORAGE_KEYS = Object.freeze({
  JOBS: 'jobs',
});

// Префикс ключа кэша ответа InnerTube в storage.session.
export const PLAYER_CACHE_PREFIX = 'player:';

export const PLAYER_CACHE_TTL_MS = 10 * 60 * 1000;
// Негативный кэш провала цепочки InnerTube (разбор лога 10.12, пункт 7): повторные
// попытки не прогоняют VISIONOS → IOS → ANDROID заново раньше, чем истечёт срок.
export const PLAYER_FAIL_CACHE_TTL_MS = 3 * 60 * 1000;
// Лимиты размера по типу файла (T15.1): видео — 2,5 ГиБ (видеопоток + аудио
// либо muxed), аудио (MP3) — 1,5 ГиБ. Результат пишется на диск (ADR-18),
// поэтому размер больше не диктуется памятью пайплайна. Лимиты проверяются
// до первого байта загрузки (TOO_BIG) и помечают сверхлимитные пункты списка.
export const MAX_VIDEO_BYTES = 2.5 * 1024 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 1.5 * 1024 * 1024 * 1024;
// Слот загрузки один (T11.1, AGENTS.md §6.2): видео и аудио не качаются
// параллельно — вторая задача встаёт в FIFO-очередь и стартует после терминала
// первой. Хвост очереди ограничен: сверх предела startJob отклоняется
// TOO_MANY_JOBS.
export const MAX_RUNNING_JOBS = 1;
export const MAX_QUEUED_JOBS = 8;
// MP3 декодируется целиком в память страницы: Float32-стерео 44,1 кГц — ≈ 0,34 МБ
// в секунду. Два часа — ≈ 2,5 ГБ на пике; дольше decodeAudioData переполняет
// память вкладки (разбор лога 10.12, пункт 6).
export const MAX_MP3_DURATION_SEC = 2 * 60 * 60;
