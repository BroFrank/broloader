// Popup, dev-точка входа (T4.4): release-проводка (popup.js — описание,
// сайты, скачивание, разрешения, донат) плюс диагностика в
// #diagnostics-slot: пинг фона, probe, отчёт, копирование, очистка журнала
// и флаг подробного режима. В release-сборке этого слоя нет: точка входа —
// popup.js, и слот остаётся пустым.
import { detectSite } from './popup.js';
import { mountDiagnostics } from './diagnostics.js';

const diagnosticsSlot = document.getElementById('diagnostics-slot');
if (diagnosticsSlot) mountDiagnostics(diagnosticsSlot, { detectSite });