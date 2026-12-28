// Коды ошибок общие для фона и интерфейса: UI показывает текст по коду,
// а не английское сообщение исключения.

export const ERROR_CODES = Object.freeze({
  UNKNOWN: 'UNKNOWN',
  NETWORK: 'NETWORK',
  FORBIDDEN: 'FORBIDDEN',
  TIMEOUT: 'TIMEOUT',
  NO_RECEIVER: 'NO_RECEIVER',
  PAGE_UNAVAILABLE: 'PAGE_UNAVAILABLE',
  HOST_PERMISSIONS: 'HOST_PERMISSIONS',
  LOGIN_REQUIRED: 'LOGIN_REQUIRED',
  UNPLAYABLE: 'UNPLAYABLE',
  NO_FORMATS: 'NO_FORMATS',
  NO_AUDIO: 'NO_AUDIO',
  NO_VIDEO: 'NO_VIDEO',
  TOO_BIG: 'TOO_BIG',
  TOO_LONG: 'TOO_LONG',
  MUX_FAILED: 'MUX_FAILED',
  MP3_FAILED: 'MP3_FAILED',
  DOWNLOAD_FAILED: 'DOWNLOAD_FAILED',
  // Провал OPFS-staging: квота/диск или недоступность хранилища (ADR-18, T9.3).
  STORAGE_FAILED: 'STORAGE_FAILED',
  BUSY: 'BUSY',
  TOO_MANY_JOBS: 'TOO_MANY_JOBS',
  CANCELLED: 'CANCELLED',
  // Задачу снял сторож: фон перезапустился, а её конвейер молчал дольше
  // окна зомби (T11.4). Отличается от CANCELLED (решение пользователя) и от
  // PAGE_UNAVAILABLE (резолв): загрузка уже шла и была прервана.
  INTERRUPTED: 'INTERRUPTED',
});

export class BroLoaderError extends Error {
  /**
   * @param {string} code код из ERROR_CODES
   * @param {string} [message] техническое описание для журнала
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message || code);
    this.name = 'BroLoaderError';
    this.code = code in ERROR_CODES ? code : ERROR_CODES.UNKNOWN;
    this.details = details;
  }
}

// Ошибка пересекает границу сообщений как простой объект: Error не сериализуется.
export function toErrorPayload(error) {
  if (error instanceof BroLoaderError) {
    return { code: error.code, message: error.message, details: error.details };
  }
  return {
    code: ERROR_CODES.UNKNOWN,
    message: error instanceof Error ? error.message : String(error ?? ''),
    details: {},
  };
}

export function fromErrorPayload(payload) {
  const code = payload?.code ?? ERROR_CODES.UNKNOWN;
  return new BroLoaderError(code, payload?.message ?? '', payload?.details ?? {});
}

// Ключ локали для кода: LOGIN_REQUIRED → errorLoginRequired.
export function errorMessageKey(code) {
  const suffix = String(code ?? '')
    .toLowerCase()
    .split('_')
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('');
  return `error${suffix || 'Unknown'}`;
}

// Ключ локали с учётом типа файла: у TOO_BIG лимиты разные (видео — 2,5 ГиБ,
// аудио — 1,5 ГиБ, T15.2), поэтому один общий ключ не годится — текст ошибки
// обязан называть лимит своего типа. TOO_BIG показывают контролы и popup,
// каждый знает свой kind; вызов без kind (диагностика) получает общий
// ключ errorMessageKey — при отсутствии строки вызывающий показывает
// сообщение самой ошибки.
export function errorKeyFor(code, kind) {
  if (code === ERROR_CODES.TOO_BIG) {
    if (kind === 'video') return 'errorTooBigVideo';
    if (kind === 'audio') return 'errorTooBigAudio';
  }
  return errorMessageKey(code);
}
