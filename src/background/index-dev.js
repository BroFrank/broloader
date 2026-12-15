// Dev-точка входа фона (T4.2): пока идентична release-входу — тот же
// src/background/index.js. Расщепление на app.js + log-проводку (LOG_APPEND,
// LOG_FLUSH, GET_LOG_REPORT, CLEAR_LOGS и логирование onSuspend/onInstalled/
// onStartup только в dev-ветке) — задача T4.3.
import './index.js';