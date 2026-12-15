// No-op кольцевой буфер для release-сборки (T4.2): те же экспорты, что и
// diagnostics/store.js, но storage и таймеры не трогает. Release-сборка
// подменяет этим файлом src/background/log-store.js через alias esbuild.
export function appendLogs() {
  return { accepted: true };
}

export async function flushLogs() {
  return { flushed: true };
}

export async function clearLogs() {
  return { cleared: true };
}

export async function getLogReport() {
  return { markdown: '', entries: [], errors: [] };
}