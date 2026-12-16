// Фасад кольцевого буфера: реализация живёт в src/diagnostics/store.js (T4.1).
// Release-сборка подменяет фасад no-op'ом (src/diagnostics/store-noop.js)
// через alias esbuild (T4.2), и место вызова в фоне не меняется.
export * from '../diagnostics/store.js';