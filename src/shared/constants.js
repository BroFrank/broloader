// Общие константы фона, контента и popup.

// Типы сообщений единого канала (shared/messaging.js).
export const MESSAGE = Object.freeze({
  PING: 'ping',
  GET_FORMATS: 'get_formats',
  START_JOB: 'start_job',
  JOB_PROGRESS: 'job_progress',
  CANCEL_JOB: 'cancel_job',
});

// Ключи storage.local.
export const STORAGE_KEYS = Object.freeze({
  DEBUG: 'debug',
});

export const LOG_PREFIX = 'broloader';

