// Сборка человекочитаемого отчёта из кольцевого журнала.
// Модуль чистый: вход — записи и окружение, выход — Markdown + JSONL.
import { sanitizeValue } from './log-redact.js';

const TIMELINE_LIMIT = 300;
const SNAPSHOT_LIMIT = 8;
const ERROR_LIMIT = 20;

const SNAPSHOT_EVENTS = new Set([
  'ui.anchor_missing',
  'ui.retry_exhausted',
  'ui.mode',
  'player.resolved',
  'innertube.exhausted',
  'innertube.client_fail',
  'formats.options',
  'job.error',
  'job.stalled',
  'save.interrupted',
]);

function lastWhere(entries, predicate) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (predicate(entry)) return entry;
  }
  return null;
}

function eventKey(entry) {
  return `${entry.scope ?? '?'}.${entry.event ?? '?'}`;
}

function lastEvent(entries, key) {
  return lastWhere(entries, (entry) => eventKey(entry) === key);
}

function lastLevel(entries, level) {
  return lastWhere(entries, (entry) => entry.lvl === level);
}

function dataOf(entry) {
  return entry?.data && typeof entry.data === 'object' ? entry.data : {};
}

function short(value, max = 120) {
  if (value === null || value === undefined) return '—';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function timeOf(t) {
  if (!Number.isFinite(t)) return '—';
  return new Date(t).toISOString().replace('T', ' ').replace('Z', ' UTC');
}

function clockOf(t) {
  if (!Number.isFinite(t)) return '--:--:--.---';
  return new Date(t).toISOString().slice(11, 23);
}

function formatEntry(entry) {
  const data = entry.data ? ` ${JSON.stringify(entry.data)}` : '';
  const line = `${clockOf(entry.t)} ${String(entry.lvl ?? 'info').padEnd(5)} `
    + `${entry.ctx ?? '?'}/${entry.scope ?? '?'} ${entry.event ?? '?'}${data}`;
  return line.length > 600 ? `${line.slice(0, 600)}…` : line;
}

function buildSummary(entries, errors) {
  const lines = [];
  const boot = lastWhere(entries, (entry) => entry.event === 'boot' && entry.ctx === 'content');
  const inject = lastEvent(entries, 'ui.inject');
  const missing = lastEvent(entries, 'ui.anchor_missing');
  const exhausted = lastEvent(entries, 'ui.retry_exhausted');
  // Сторожевое событие об инъекции — то, что свежее из двух.
  const injectionProblem = missing && exhausted
    ? (missing.t >= exhausted.t ? missing : exhausted)
    : (missing ?? exhausted);
  const mode = lastEvent(entries, 'ui.mode');
  const state = lastEvent(entries, 'ui.state');
  const formats = lastEvent(entries, 'formats.options') ?? lastEvent(entries, 'ui.formats_loaded');
  const player = lastEvent(entries, 'player.resolved');
  // Свежее из двух: за ошибкой могла следовать новая задача с успешным
  // состоянием — в «Итог» должен попадать более позднее событие (разбор лога 10.12, §5).
  const jobError = lastEvent(entries, 'job.error');
  const jobState = lastEvent(entries, 'job.state');
  const job = jobError && jobState
    ? (jobState.t >= jobError.t ? jobState : jobError)
    : (jobError ?? jobState);
  const probe = lastEvent(entries, 'popup.probe');
  const probeFailed = lastEvent(entries, 'popup.probe_failed');
  // Ошибку берём из окна кольца (того же, что таймлайн); хвост буфера —
  // только резерв: он может содержать записи старше окна, поэтому время
  // ошибки печатается явно (разбор лога 10.12, §5).
  const lastError = lastLevel(entries, 'error') ?? errors[errors.length - 1] ?? null;
  const lastWarn = lastLevel(entries, 'warn');

  if (probe || probeFailed) {
    if (probe && (!probeFailed || probe.t > probeFailed.t)) {
      lines.push(`Проверка страницы: content script отвечает (${short(dataOf(probe).videoId)}).`);
    } else {
      lines.push(`Проверка страницы: content script не отвечает — ${short(dataOf(probeFailed).message)}.`);
    }
  }

  if (boot) {
    lines.push(`Контент-скрипт: запущен (${short(dataOf(boot).page ?? dataOf(boot).url, 100)}).`);
  } else {
    lines.push('Контент-скрипт: записи о запуске нет — возможно, скрипт не внедрился.');
  }

  // Разделяем три случая (разбор лога 10.12, §3/§5): блок смонтирован (свежая инъекция
  // важнее старого сторожа), сторож свежее — и в нём videoId null («нет видео»,
  // например главная) либо настоящий якорь так и не появился.
  if (inject && (!injectionProblem || inject.t > injectionProblem.t)) {
    lines.push(
      `Инъекция: блок смонтирован через ${short(dataOf(inject).selector)} `
      + `(видео=${short(dataOf(inject).videoId)}, ${clockOf(inject.t)} UTC).`,
    );
  } else if (injectionProblem) {
    const data = dataOf(injectionProblem);
    const problemKey = eventKey(injectionProblem);
    if (!data.videoId) {
      lines.push(
        `Инъекция: на странице нет видео — блок не монтировался это норма `
        + `(${problemKey}, ${clockOf(injectionProblem.t)} UTC, страница=${short(data.page, 60)}).`,
      );
    } else {
      lines.push(
        `Инъекция: якорь не найден (видео=${short(data.videoId)}, `
        + `причина=${short(data.reason ?? 'unknown')}, `
        + `watchMetadata=${short(data.watchMetadata)}, `
        + `topButtons=${short(data.topButtons)}, попыток=${short(data.tries)}, `
        + `${clockOf(injectionProblem.t)} UTC)`.replace(/\s+/g, ' '),
      );
    }
  }

  if (mode) {
    const data = dataOf(mode);
    lines.push(
      `Режим блока: ${short(data.mode)} (free=${short(data.free)}, `
      + `block=${short(data.blockWidth)}, viewport=${short(data.viewport)}).`,
    );
  }

  if (state) {
    const data = dataOf(state);
    lines.push(
      `Последнее состояние контрола: ${short(data.kind)} → ${short(data.to)}`
      + (data.reason ? ` (${short(data.reason)})` : '') + '.',
    );
  }

  if (formats || player) {
    const data = dataOf(formats ?? player);
    const videoCount = data.videoCount
      ?? (Array.isArray(data.video) ? data.video.length : data.video);
    const audioCount = data.audioCount
      ?? (Array.isArray(data.audio) ? data.audio.length : data.audio);
    lines.push(
      `Форматы: клиент=${short(data.client)}, видео=${short(videoCount)}, `
      + `аудио=${short(audioCount)}, форматов в player=${short(data.formats ?? data.player?.total)}.`,
    );
  }

  if (job) {
    const data = dataOf(job);
    // Статус человеческим языком: сырое имя события («state») и застрявшая
    // стадия давали строку «state audio —, стадия=saving, прогресс=100 %»
    // у завершённой задачи (разбор лога 10.12, §5). optionId теперь есть и в
    // payload события job.state.
    let status;
    if (job.event === 'error') {
      const code = data.error?.code ?? data.code;
      status = `ошибка${code ? `, код=${short(code)}` : ''}`;
    } else if (data.to === 'done') {
      status = 'задача завершена';
    } else if (data.to) {
      status = `состояние ${short(data.from)} → ${short(data.to)}`;
    } else {
      status = short(eventKey(job));
    }
    lines.push(
      `Последняя задача: ${short(data.kind)} ${short(data.optionId ?? data.id)} — ${status}`
      + (data.stage ? `, стадия=${short(data.stage)}` : '')
      + (data.progress !== undefined ? `, прогресс=${short(data.progress)} %` : '')
      + `, ${clockOf(job.t)} UTC.`,
    );
  }

  if (lastError) {
    const data = dataOf(lastError);
    // Сообщение пишет logErrorFrom в data.error.message; плоские
    // data.message / data.reason остаются для записей старого формата.
    const message = data.error?.message ?? data.message ?? data.reason;
    lines.push(
      `Последняя ошибка: ${eventKey(lastError)} — ${short(message ?? 'без сообщения')}`
      + ` (${clockOf(lastError.t)} UTC).`,
    );
  } else if (lastWarn) {
    lines.push(`Последнее предупреждение: ${short(lastWarn.event)}.`);
  } else {
    lines.push('Ошибок и предупреждений нет.');
  }

  return lines;
}

function buildHeader(meta, entries, errors) {
  const first = entries[0]?.t;
  const last = entries[entries.length - 1]?.t;
  const contexts = [...new Set(entries.map((entry) => entry.ctx).filter(Boolean))].join(', ');
  const sessions = [...new Set(entries.map((entry) => entry.sid).filter(Boolean))];
  const lines = [
    '# BroLoader diagnostics',
    '',
    `- Сформирован: ${timeOf(meta.generatedAt ?? Date.now())}`,
    `- Версия: ${short(meta.version)}`,
    `- Браузер: ${short(meta.browser)}`,
    `- Платформа: ${short(meta.platform)}`,
    `- Язык: ${short(meta.locale)}; часовой пояс: ${short(meta.timezone)}`,
    `- Страница: ${short(meta.page)}; videoId: ${short(meta.videoId)}`,
    `- Окно: ${short(meta.viewport?.width ?? meta.viewport)}×${short(meta.viewport?.height)}`
      + ` @${short(meta.viewport?.dpr ?? meta.dpr)}`,
    `- События: ${entries.length}; ошибок: ${errors.length}; контексты: ${short(contexts)}`,
    `- Период: ${timeOf(first)} — ${timeOf(last)}`,
    `- Сессии: ${sessions.length > 0 ? sessions.map((sid) => short(sid, 12)).join(', ') : '—'}`,
    '',
  ];
  return lines;
}

/**
 * @param {{
 *   entries?: Array<Record<string, any>>,
 *   errors?: Array<Record<string, any>>,
 *   meta?: Record<string, any>,
 * }} input
 * @returns {{ markdown: string, entries: Array<Record<string, any>>, errors: Array<Record<string, any>> }}
 */
export function buildReport({ entries = [], errors = [], meta = {} } = {}) {
  const safeEntries = entries
    .filter((entry) => entry && Number.isFinite(entry.t))
    .map((entry) => ({
      ...entry,
      data: entry.data ? sanitizeValue(entry.data) : undefined,
    }));
  const safeErrors = errors
    .filter((entry) => entry && Number.isFinite(entry.t))
    .map((entry) => ({
      ...entry,
      data: entry.data ? sanitizeValue(entry.data) : undefined,
    }));
  const safeMeta = sanitizeValue(meta) ?? {};

  const summary = buildSummary(safeEntries, safeErrors);
  const timeline = safeEntries.slice(-TIMELINE_LIMIT);
  const snapshots = safeEntries
    .filter((entry) => SNAPSHOT_EVENTS.has(eventKey(entry)))
    .slice(-SNAPSHOT_LIMIT);
  const errorEntries = safeErrors.slice(-ERROR_LIMIT);

  const parts = [
    ...buildHeader(safeMeta, safeEntries, safeErrors),
    '## Итог',
    '',
    ...summary.map((line) => `- ${line}`),
    '',
  ];

  if (safeEntries.length > TIMELINE_LIMIT) {
    parts.push(
      '## Таймлайн',
      '',
      `Показаны последние ${TIMELINE_LIMIT} событий из ${safeEntries.length}.`,
      '',
      '```text',
      ...timeline.map(formatEntry),
      '```',
      '',
    );
  } else {
    parts.push(
      '## Таймлайн',
      '',
      '```text',
      ...timeline.map(formatEntry),
      '```',
      '',
    );
  }

  if (snapshots.length > 0) {
    parts.push('## Снимки', '');
    for (const entry of snapshots) {
      parts.push(
        `### ${entry.event} · ${clockOf(entry.t)}`,
        '',
        '```json',
        JSON.stringify({ ctx: entry.ctx, scope: entry.scope, data: entry.data }, null, 2),
        '```',
        '',
      );
    }
  }

  if (errorEntries.length > 0) {
    parts.push('## Ошибки', '');
    for (const entry of errorEntries) {
      parts.push(
        `### ${entry.event} · ${clockOf(entry.t)}`,
        '',
        '```json',
        JSON.stringify({ ctx: entry.ctx, scope: entry.scope, data: entry.data }, null, 2),
        '```',
        '',
      );
    }
  }

  parts.push(
    '## Сырой JSONL',
    '',
    '```jsonl',
    ...safeEntries.map((entry) => JSON.stringify(entry)),
    '```',
    '',
    '## Для агента',
    '',
    'Смотри в первую очередь `ui.anchor_missing`, `ui.retry_exhausted`, `popup.probe`,',
    '`player.resolved`, `innertube.exhausted`, `formats.options`, `job.error`, `job.stalled`,',
    '`save.interrupted`.',
    'Полные URL, токены, cookies и названия видео в отчёт не попадают.',
    '',
  );

  return {
    markdown: parts.join('\n'),
    entries: safeEntries,
    errors: safeErrors,
  };
}

/**
 * @param {Array<Record<string, unknown>>} entries
 * @returns {string}
 */
export function buildJsonl(entries = []) {
  return entries.map((entry) => JSON.stringify(entry)).join('\n');
}
