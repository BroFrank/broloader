// Keep-alive фона во время задач (Firefox, docs/architecture.md, ADR-19).
// Медиа-пайплайн с T14.3 исполняется в content script страницы, но в Firefox
// фон — event page, и он оркестрирует задачу и очередь, принимает PIPELINE_*
// и держит staged-мост (OPFS + blob:-URL). Gecko выгружает event page через
// extensions.background.idle.timeout мс простоя (по умолчанию 30 000).
// Таймер простоя сбрасывают только parent-API (storage.*, tabs.sendMessage, …)
// и persistent-слушатели (onMessage, onAlarm); собственные setTimeout/setInterval
// и тихие окна пайплайна (сеть, decodeAudioData) его не сбрасывают. Без
// будильника фон выгружается посреди задачи: задача остаётся без контроллера
// (зомби), очередь за ней стоит, а мост теряет открытые дескрипторы.
// Будильник alarms живёт таймером в родительском процессе: срабатывание
// сбрасывает idle и будит страницу даже после выгрузки. В Chrome фон —
// service worker: его будят входящие сообщения задачи, а offscreen остаётся
// только мостом сохранения, поэтому будильник там не нужен.
import { logDebug, logInfo } from '../shared/log.js';
import { api, isFirefox } from '../shared/platform.js';

export const KEEP_ALIVE_ALARM = 'broloader-keep-alive';
// Gecko период не клипает (в отличие от Chrome, но Chrome отключён):
// 15 с — половина таймаута простоя по умолчанию, будильник успевает
// сработать дважды в каждое окно простоя.
export const KEEP_ALIVE_PERIOD_MINUTES = 0.25;

let armed = false;

/**
 * Ставит или снимает будильник. Идемпотентно: API дёргается только при смене
 * состояния, поэтому вызов из горячего пути (прогресс на каждый чанк) дёшев.
 * @param {boolean} active есть ли работа: ведомая задача или непустая очередь
 *   (T11.4) — будильник держится, пока очередь не пуста
 */
export function syncKeepAlive(active) {
  if (!isFirefox || !api?.alarms) return;
  const next = Boolean(active);
  if (next === armed) return;
  armed = next;
  const call = next
    ? api.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: KEEP_ALIVE_PERIOD_MINUTES })
    : api.alarms.clear(KEEP_ALIVE_ALARM);
  Promise.resolve(call).catch(() => {
    // Страница может умирать: будильник поставит следующая задача.
  });
  logInfo('bg', 'keepalive', { active: next, periodSec: KEEP_ALIVE_PERIOD_MINUTES * 60 });
}

/**
 * Снимает будильник безусловно. Нужно для зомби-задач после выгрузки страницы:
 * будильник прежнего экземпляра пережил выгрузку (таймер живёт в родителе),
 * а у нового экземпляра armed === false — syncKeepAlive его не заметит,
 * и страница просыпалась бы раз в период вечно.
 */
export function clearKeepAlive() {
  if (!isFirefox || !api?.alarms) return;
  armed = false;
  Promise.resolve(api.alarms.clear(KEEP_ALIVE_ALARM)).catch(() => {});
}

/**
 * Слушатель onAlarm нашего будильника. На живой странице — пульс раз в период;
 * после пробуждения выгруженной страницы событие тоже приходит (таймер в родителе),
 * так что обработчик перепроверяет очередь задач — см. jobs.keepAliveTick.
 * @param {(alarm: { name?: string }) => void} handler
 */
export function onKeepAliveTick(handler) {
  api?.alarms?.onAlarm?.addListener?.((alarm) => {
    if (alarm?.name !== KEEP_ALIVE_ALARM) return;
    logDebug('bg', 'keepalive_tick', {});
    handler(alarm);
  });
}