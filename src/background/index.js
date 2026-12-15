// Фон, release-точка входа (T4.3): только общая проводка (app.js) —
// core-сообщения, задания, разрешения, keep-alive. Без log-store, без
// log-сообщений единого канала и без log-ключей в storage.local:
// в release-сборке журнала нет (AGENTS.md §10.1). Журнал в dev —
// в index-dev.js.
import './app.js';