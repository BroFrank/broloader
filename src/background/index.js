// Фон расширения. Chrome запускает его как service worker, Firefox — как event page.
import { MESSAGE } from '../shared/constants.js';
import { BroLoaderError, ERROR_CODES } from '../shared/errors.js';
import { log } from '../shared/log.js';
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
  throw new BroLoaderError(ERROR_CODES.UNKNOWN, `неизвестный тип сообщения: ${message.type}`);
});

log('bg', 'broloader ready');
