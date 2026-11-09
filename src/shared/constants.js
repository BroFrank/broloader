// Общие константы фона, контента и popup.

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
});

// Ключи storage.local.
export const STORAGE_KEYS = Object.freeze({
  DEBUG: 'debug',
  JOBS: 'jobs',
});

// Префикс ключа кэша ответа InnerTube в storage.session.
export const PLAYER_CACHE_PREFIX = 'player:';

export const PLAYER_CACHE_TTL_MS = 10 * 60 * 1000;
export const MAX_FILE_BYTES = 600 * 1024 * 1024;
export const LOG_PREFIX = 'broloader';
