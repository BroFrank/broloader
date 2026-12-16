// Фасад журнала: публичный API (logInfo/logWarn/logError/logDebug/initLogging/
// flushLog/…) живёт в src/diagnostics/index.js (T4.1). Потребители импортируют
// его через этот путь, поэтому release-сборка подменяет фасад no-op'ом
// (src/diagnostics/noop.js) через alias esbuild (T4.2), и места вызова не меняются.
export * from '../diagnostics/index.js';