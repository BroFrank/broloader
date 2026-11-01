// Журнал только по флагу debug в storage.local; в обычном режиме — тишина (AGENTS.md §10).
import { LOG_PREFIX, STORAGE_KEYS } from './constants.js';
import { api, promisify } from './platform.js';

const readLocal = promisify((...args) => api.storage.local.get(...args));
const writeLocal = promisify((...args) => api.storage.local.set(...args));

let debugEnabled = null;
let loading = null;

async function loadDebugFlag() {
  try {
    const stored = await readLocal({ [STORAGE_KEYS.DEBUG]: false });
    return stored?.[STORAGE_KEYS.DEBUG] === true;
  } catch {
    return false;
  }
}

export function isDebugEnabled() {
  if (debugEnabled !== null) return Promise.resolve(debugEnabled);
  loading ??= loadDebugFlag().then((value) => {
    debugEnabled = value;
    loading = null;
    return value;
  });
  return loading;
}

export async function setDebug(value) {
  debugEnabled = value === true;
  await writeLocal({ [STORAGE_KEYS.DEBUG]: debugEnabled });
}

function write(level, scope, args) {
  void isDebugEnabled()
    .then((enabled) => {
      if (!enabled) return;
      const method = console[level] ?? console.log;
      method(`[${LOG_PREFIX}:${scope}]`, ...args);
    })
    .catch(() => {});
}

export const log = (scope, ...args) => write('log', scope, args);
export const logWarn = (scope, ...args) => write('warn', scope, args);
export const logError = (scope, ...args) => write('error', scope, args);

// Переключатель в popup меняет флаг без перезагрузки страницы.
api.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes?.[STORAGE_KEYS.DEBUG]) return;
  debugEnabled = changes[STORAGE_KEYS.DEBUG].newValue === true;
});
