// Фон расширения. Chrome запускает его как service worker, Firefox — как event page.
import { MESSAGE } from '../shared/constants.js';
import { BroLoaderError, ERROR_CODES } from '../shared/errors.js';
import { onMessage } from '../shared/messaging.js';
import { api } from '../shared/platform.js';

// Фаза 1: фон только подтверждает, что канал сообщений жив.
onMessage((message) => {
  if (message.type === MESSAGE.PING) {
    return {
      ready: true,
      version: api.runtime.getManifest().version,
      at: Date.now(),
    };
  }

  // Фаза 2: mock-ответ на GET_FORMATS и START_JOB.
  if (message.type === MESSAGE.GET_FORMATS) {
    return {
      formats: [
        { kind: 'video', itag: '1080p', label: '1080p', sizeBytes: 123342151 },
        { kind: 'video', itag: '720p', label: '720p', sizeBytes: 54228426 },
        { kind: 'video', itag: '480p', label: '480p', sizeBytes: 34377556 },
        { kind: 'video', itag: '360p', label: '360p', sizeBytes: 20971520 },
        { kind: 'video', itag: '240p', label: '240p', sizeBytes: 10660307 },
        { kind: 'audio', itag: 'mp3_128', label: 'MP3 128', sizeBytes: 3747200 },
        { kind: 'audio', itag: 'mp3_192', label: 'MP3 192', sizeBytes: 5620800 },
        { kind: 'audio', itag: 'mp3_320', label: 'MP3 320', sizeBytes: 9368000 },
      ],
    };
  }

  if (message.type === MESSAGE.START_JOB) {
    const { kind, itag } = message.payload ?? {};
    // Генерируем job id и запускаем mock-прогресс.
    const jobId = `${kind}-${itag}-${Date.now()}`;
    let progress = 0;

    // Отправляем JOB_PROGRESS каждые ~500 мс до 100 %.
    const interval = setInterval(() => {
      progress += Math.floor(Math.random() * 8) + 2; // 2–9 % за шаг.
      if (progress > 100) progress = 100;

      try {
        api.runtime.sendMessage({ type: MESSAGE.JOB_PROGRESS, payload: { jobId, kind, progress } });
      } catch { /* tab может быть закрыт */ }

      if (progress >= 100) clearInterval(interval);
    }, 500);

    return { jobId };
  }

  if (message.type === MESSAGE.CANCEL_JOB) {
    return { cancelled: true };
  }

  throw new BroLoaderError(ERROR_CODES.UNKNOWN, `неизвестный тип сообщения: ${message.type}`);
});
