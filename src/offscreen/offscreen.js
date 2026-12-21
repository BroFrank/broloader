// Offscreen-документ Chrome — мост сохранения (ADR-19, T14.3): только хост
// staged-файлов (OPFS + URL.createObjectURL) и отзыв blob:-URL. Медиа-запросы,
// склейка MP4 и кодирование MP3 идут в content script страницы; offscreen их
// не исполняет. Отвечает только на свои сообщения, чтобы не конкурировать с
// фоном за ответы на запросы content script.
import { MESSAGE } from '../shared/constants.js';
import { toErrorPayload } from '../shared/errors.js';
import { initLogging, logError } from '../shared/log.js';
import { api } from '../shared/platform.js';
import { handleStageMessage } from '../background/stage-host.js';

initLogging({ context: 'offscreen' });

const STAGED_TYPES = new Set([
  MESSAGE.STAGED_OPEN,
  MESSAGE.STAGED_WRITE,
  MESSAGE.STAGED_FINISH,
  MESSAGE.STAGED_COPY,
  MESSAGE.STAGED_CANCEL,
  MESSAGE.STAGED_RELEASE,
]);

const OFFSCREEN_TYPES = new Set([...STAGED_TYPES, MESSAGE.OFFSCREEN_REVOKE]);

async function handle(message) {
  switch (message.type) {
    case MESSAGE.STAGED_OPEN:
    case MESSAGE.STAGED_WRITE:
    case MESSAGE.STAGED_FINISH:
    case MESSAGE.STAGED_COPY:
    case MESSAGE.STAGED_CANCEL:
    case MESSAGE.STAGED_RELEASE:
      return handleStageMessage(message);
    case MESSAGE.OFFSCREEN_REVOKE: {
      const url = message.payload?.url;
      if (typeof url === 'string' && url.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // уже отозван
        }
      }
      return { revoked: true };
    }
    default:
      return { ignored: true };
  }
}

globalThis.addEventListener?.('unhandledrejection', (event) => {
  logError('offscreen', 'unhandled_rejection', event?.reason ?? 'unknown');
});
globalThis.addEventListener?.('error', (event) => {
  logError('offscreen', 'unhandled_error', event?.error ?? event?.message ?? 'unknown');
});

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !OFFSCREEN_TYPES.has(message.type)) return undefined;
  // Оригинал STAGED_* от content-скрипта (sender.tab) обрабатывает фон и
  // пересылает сюда сам: принять оба экземпляра значило бы открыть два
  // дескриптора и раздвоить запись.
  if (STAGED_TYPES.has(message.type) && sender?.tab) return undefined;
  handle(message).then(
    (data) => sendResponse({ ok: true, data }),
    (error) => sendResponse({ ok: false, error: toErrorPayload(error) }),
  );
  return true;
});
