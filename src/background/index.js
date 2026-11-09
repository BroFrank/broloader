// Фон расширения. Chrome запускает его как service worker, Firefox — как event page.
import { MESSAGE } from '../shared/constants.js';
import { BroLoaderError, ERROR_CODES } from '../shared/errors.js';
import { log } from '../shared/log.js';
import { onMessage } from '../shared/messaging.js';
import { api } from '../shared/platform.js';
import {
  cancelJob,
  getJobs,
  handleOffscreenDone,
  handleOffscreenFailed,
  handleOffscreenProgress,
  resolveFormats,
  startJob,
} from './jobs.js';

onMessage(async (message, sender) => {
  const senderTabId = Number.isInteger(sender?.tab?.id) ? sender.tab.id : null;
  const requestedTabId = Number.isInteger(message.payload?.tabId) ? message.payload.tabId : null;
  const tabId = requestedTabId ?? senderTabId;
  switch (message.type) {
    case MESSAGE.PING:
      return {
        ready: true,
        version: api.runtime.getManifest().version,
        at: Date.now(),
      };

    case MESSAGE.GET_FORMATS:
      return resolveFormats(message.payload?.videoId, tabId);

    case MESSAGE.GET_JOBS:
      return getJobs(message.payload?.videoId);

    case MESSAGE.START_JOB:
      return startJob({ ...(message.payload ?? {}), tabId });

    case MESSAGE.CANCEL_JOB:
      return cancelJob(message.payload?.jobId);

    case MESSAGE.OFFSCREEN_PROGRESS:
      return handleOffscreenProgress(message.payload ?? {});

    case MESSAGE.OFFSCREEN_DONE:
      return handleOffscreenDone(message.payload ?? {});

    case MESSAGE.OFFSCREEN_FAILED:
      return handleOffscreenFailed(message.payload ?? {});

    default:
      throw new BroLoaderError(ERROR_CODES.UNKNOWN, `неизвестный тип сообщения: ${message.type}`);
  }
});

log('bg', 'broloader ready');
