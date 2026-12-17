// FIFO-очередь задач фона (T11.1).
// Слот загрузки один (MAX_RUNNING_JOBS = 1): видео и аудио больше не качаются
// параллельно — вторая задача встаёт в очередь и стартует после терминала
// первой. Очередь не отдельный массив id, а состояние самих задач: `queued`
// живёт в той же карте jobs и в том же snapshot (storage.session), поэтому
// переживает сон service worker и доезжает до UI через GET_JOBS.
//
// Модуль чистый: операции над итерируемым набором задач { id, state,
// createdAt, sequence }. Никакого storage, сообщений и логов — порядок и
// политика хвоста живут здесь, механика (pump, резолв, лимиты) — в jobs.js.
import { MAX_QUEUED_JOBS } from '../shared/constants.js';

// Состояние задачи в очереди.
export const QUEUED_STATE = 'queued';

/** Задача ждёт своего слота. @param {any} job */
export function isQueued(job) {
  return job?.state === QUEUED_STATE;
}

/**
 * Задачи в очереди по порядку старта: FIFO — раньше созданный раньше
 * стартует. Тай-брейк по sequence: createdAt у задач, рождённых в пределах
 * одного тика, совпадает, а id (`job-${Date.now()}-${sequence}`)
 * лексикографически путает sequence 9 и 10.
 * @param {Iterable<any>} jobs
 * @returns {any[]}
 */
export function queuedJobs(jobs) {
  const list = [];
  for (const job of jobs) {
    if (isQueued(job)) list.push(job);
  }
  list.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.sequence ?? 0) - (b.sequence ?? 0));
  return list;
}

/** Сколько задач в очереди. @param {Iterable<any>} jobs */
export function queuedCount(jobs) {
  let count = 0;
  for (const job of jobs) {
    if (isQueued(job)) count += 1;
  }
  return count;
}

/**
 * Есть ли место в хвосте очереди: предел — MAX_QUEUED_JOBS, дальше
 * startJob отклоняет TOO_MANY_JOBS.
 * @param {Iterable<any>} jobs
 */
export function canEnqueue(jobs) {
  return queuedCount(jobs) < MAX_QUEUED_JOBS;
}

/**
 * Ближайшая к старту задача очереди (либо null).
 * @param {Iterable<any>} jobs
 */
export function nextQueued(jobs) {
  const list = queuedJobs(jobs);
  return list.length ? list[0] : null;
}