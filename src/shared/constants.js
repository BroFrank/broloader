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
  // Обмен с offscreen-документом Chrome. В Firefox те же функции
  // вызываются напрямую из background page.
  OFFSCREEN_MUX: 'offscreen_mux',
  OFFSCREEN_FETCH: 'offscreen_fetch',
  OFFSCREEN_MP3: 'offscreen_mp3',
  OFFSCREEN_CANCEL: 'offscreen_cancel',
  OFFSCREEN_REVOKE: 'offscreen_revoke',
  OFFSCREEN_PROGRESS: 'offscreen_progress',
  OFFSCREEN_DONE: 'offscreen_done',
  OFFSCREEN_FAILED: 'offscreen_failed',
  // Диагностический журнал: контент/offscreen/popup присылают записи в фон,
  // фон пишет их в storage.local кольцевым буфером.
  LOG_APPEND: 'log_append',
  LOG_FLUSH: 'log_flush',
  GET_LOG_REPORT: 'get_log_report',
  CLEAR_LOGS: 'clear_logs',
  CONTENT_PING: 'content_ping',
  // Host permissions (PLAN.md фаза 8): проверка и запрос живут в фоне —
  // контент и popup обращаются к нему единым каналом.
  GET_PERMISSIONS: 'get_permissions',
  REQUEST_PERMISSIONS: 'request_permissions',
});

// Ключи storage.local.
export const STORAGE_KEYS = Object.freeze({
  DEBUG: 'debug',
  JOBS: 'jobs',
  LOG_HEAD: 'log:head',
  LOG_CHUNK_PREFIX: 'log:chunk:',
  LOG_ERRORS: 'log:errors',
});

// Префикс ключа кэша ответа InnerTube в storage.session.
export const PLAYER_CACHE_PREFIX = 'player:';

export const PLAYER_CACHE_TTL_MS = 10 * 60 * 1000;
// Негативный кэш провала цепочки InnerTube (разбор лога 10.12, пункт 7): повторные
// попытки не прогоняют VISIONOS → IOS → ANDROID заново раньше, чем истечёт срок.
export const PLAYER_FAIL_CACHE_TTL_MS = 3 * 60 * 1000;
export const MAX_FILE_BYTES = 600 * 1024 * 1024;
// Максимум параллельных задач (PLAN.md фаза 7): видео + аудио, не больше.
export const MAX_PARALLEL_JOBS = 2;
// MP3 декодируется целиком в память: Float32-стерео 44,1 кГц — ≈ 0,34 МБ в секунду.
// Два часа — ≈ 2,5 ГБ на пике; дольше decodeAudioData роняет offscreen
// (разбор лога 10.12, пункт 6).
export const MAX_MP3_DURATION_SEC = 2 * 60 * 60;
export const LOG_PREFIX = 'broloader';
