// Чистые функции диагностического журнала: очистка данных и сборка отчёта.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildJsonl, buildReport } from '../src/shared/log-report.js';
import { pruneStaleErrors } from '../src/shared/log-storage.js';
import { createDebugLimiter } from '../src/shared/log-throttle.js';
import {
  redactUrl,
  sanitizeData,
  sanitizeValue,
  serializeError,
  truncateString,
} from '../src/shared/log-redact.js';

test('redactUrl: оставляет origin и путь, убирает query и hash', () => {
  assert.equal(
    redactUrl('https://rr1---sn.googlevideo.com/videoplayback?expire=1&sig=secret#frag'),
    'https://rr1---sn.googlevideo.com/videoplayback?[redacted]#[redacted]',
  );
  assert.equal(redactUrl('blob:https://www.youtube.com/123'), 'blob:[redacted]');
  assert.equal(redactUrl('data:text/plain;base64,AAAA'), 'data:[redacted]');
  assert.equal(redactUrl('не url'), 'не url');
});

test('truncateString: обрезает длинные строки', () => {
  assert.equal(truncateString('abcdef', 4), 'abcd…');
  assert.equal(truncateString('abc', 4), 'abc');
});

test('serializeError: сохраняет код и не больше пяти строк стека', () => {
  const error = new Error('boom');
  error.name = 'BroLoaderError';
  error.code = 'NETWORK';
  error.details = { status: 403 };
  error.stack = ['Error: boom', 'line1', 'line2', 'line3', 'line4', 'line5', 'line6'].join('\n');

  const result = serializeError(error);
  assert.equal(result.name, 'BroLoaderError');
  assert.equal(result.message, 'boom');
  assert.equal(result.code, 'NETWORK');
  assert.deepEqual(result.details, { status: 403 });
  assert.equal(result.stack.length, 5);
});

test('sanitizeData: скрывает токены, visitorData, ключи и названия', () => {
  const result = sanitizeData({
    videoId: 'dcKxYScvUsU',
    visitorData: 'Cgt2aXNpdG9yMTIz',
    apiKey: 'AIzaTESTKEY',
    hasVisitor: true,
    hasApiKey: false,
    nested: { title: 'Секретное название', itag: 140 },
    url: 'https://rr1.googlevideo.com/videoplayback?sig=secret',
    cookie: 'SID=secret',
  });

  assert.equal(result.videoId, 'dcKxYScvUsU');
  assert.equal(result.visitorData, '[redacted]');
  assert.equal(result.apiKey, '[redacted]');
  assert.equal(result.hasVisitor, true);
  assert.equal(result.hasApiKey, false);
  assert.equal(result.nested.title, '[redacted]');
  assert.equal(result.nested.itag, 140);
  assert.equal(result.url, 'https://rr1.googlevideo.com/videoplayback?[redacted]');
  assert.equal(result.cookie, '[redacted]');
});

test('sanitizeValue: глубина и циклические ссылки не роняют сериализацию', () => {
  const value = { a: { b: { c: { d: { e: 1 } } } } };
  value.self = value;

  const result = sanitizeValue(value);
  assert.equal(result.self, '[circular]');
  assert.ok(JSON.stringify(result).length > 0);
});

test('buildReport: собирает итог, таймлайн и не пропускает название видео', () => {
  const entries = [
    {
      t: 1_700_000_000_000,
      seq: 1,
      sid: 'session-1',
      ctx: 'content',
      lvl: 'info',
      scope: 'content',
      event: 'boot',
      data: { page: 'https://www.youtube.com/watch', videoId: 'dcKxYScvUsU' },
    },
    {
      t: 1_700_000_001_000,
      seq: 2,
      sid: 'session-1',
      ctx: 'content',
      lvl: 'warn',
      scope: 'ui',
      event: 'anchor_missing',
      data: { videoId: 'dcKxYScvUsU', watchMetadata: true, topButtons: 0, reason: 'no_top_buttons', tries: 12 },
    },
    {
      t: 1_700_000_002_000,
      seq: 3,
      sid: 'session-1',
      ctx: 'bg',
      lvl: 'error',
      scope: 'job',
      event: 'error',
      data: {
        jobId: 'job-1',
        title: 'Секретное название',
        code: 'DOWNLOAD_FAILED',
        message: 'downloads: NETWORK_FAILED',
        progress: 52,
      },
    },
  ];
  const errors = [entries[2]];

  const report = buildReport({
    entries,
    errors,
    meta: {
      version: '0.3.0',
      browser: 'Firefox 145',
      platform: 'Linux',
      locale: 'ru',
      timezone: 'Europe/Moscow',
      page: 'https://www.youtube.com/watch?v=dcKxYScvUsU',
      videoId: 'dcKxYScvUsU',
      viewport: { width: 1440, height: 900, dpr: 1 },
      generatedAt: 1_700_000_010_000,
    },
  });

  assert.match(report.markdown, /# BroLoader diagnostics/);
  assert.match(report.markdown, /Версия: 0\.3\.0/);
  assert.match(report.markdown, /Инъекция: якорь не найден/);
  assert.match(report.markdown, /видео=dcKxYScvUsU, причина=no_top_buttons/);
  assert.match(report.markdown, /Последняя ошибка: error/);
  assert.match(report.markdown, /DOWNLOAD_FAILED/);
  assert.ok(!report.markdown.includes('Секретное название'));
  assert.equal(report.entries.length, 3);
  assert.equal(report.errors.length, 1);

  const jsonl = buildJsonl(report.entries);
  assert.equal(jsonl.split('\n').length, 3);
  assert.ok(!jsonl.includes('Секретное название'));
});

test('buildReport: сторож без videoId — «нет видео», а не «якорь не найден»', () => {
  const entries = [
    {
      t: 1_700_000_000_000,
      seq: 1,
      sid: 'session-1',
      ctx: 'content',
      lvl: 'warn',
      scope: 'ui',
      event: 'retry_exhausted',
      // Главная/Shorts: polling раньше жёг попытки и писал ложный сторож.
      data: { videoId: null, page: 'https://www.youtube.com/', watchMetadata: false, topButtons: 0, tries: 101 },
    },
  ];

  const report = buildReport({ entries, errors: [], meta: {} });
  assert.match(report.markdown, /Инъекция: на странице нет видео/);
  assert.match(report.markdown, /ui\.retry_exhausted/);
  assert.ok(!report.markdown.includes('якорь не найден'));
});

test('buildReport: свежая инъекция важнее старого сторожа', () => {
  const entries = [
    {
      t: 1_700_000_000_000,
      seq: 1,
      sid: 'session-1',
      ctx: 'content',
      lvl: 'warn',
      scope: 'ui',
      event: 'retry_exhausted',
      // Ложный сторож с главной...
      data: { videoId: null, page: 'https://www.youtube.com/', watchMetadata: false, topButtons: 0, tries: 101 },
    },
    {
      t: 1_700_000_005_000,
      seq: 2,
      sid: 'session-1',
      ctx: 'content',
      lvl: 'info',
      scope: 'ui',
      event: 'inject',
      // ...и уже смонтированный блок на watch-странице.
      data: { videoId: '1xL6guJphYg', selector: 'ytd-menu-renderer', action: 'created' },
    },
  ];

  const report = buildReport({ entries, errors: [], meta: {} });
  assert.match(report.markdown, /Инъекция: блок смонтирован через ytd-menu-renderer/);
  assert.ok(!report.markdown.includes('Инъекция: якорь не найден'));
  assert.ok(!report.markdown.includes('на странице нет видео'));
});

test('createDebugLimiter: пропускает первое и отсекает дубли внутри окна', () => {
  const allow = createDebugLimiter(1000);
  assert.equal(allow('ui', 'inject', 0), true);
  assert.equal(allow('ui', 'inject', 500), false);
  assert.equal(allow('ui', 'inject', 999), false);
  assert.equal(allow('ui', 'inject', 1000), true);
  // Другое событие — независимый счётчик.
  assert.equal(allow('ui', 'spa', 1001), true);
});

test('pruneStaleErrors: отсекает ошибки старше самой старой записи кольца', () => {
  const errors = [
    { t: 1_700_000_000_000, lvl: 'error', scope: 'job', event: 'old' },
    { t: 1_700_000_500_000, lvl: 'error', scope: 'job', event: 'mid' },
    { t: 1_700_000_900_000, lvl: 'error', scope: 'save', event: 'new' },
  ];
  const chunks = [{ firstT: 1_700_000_400_000 }, { firstT: 1_700_000_800_000 }];
  assert.deepEqual(pruneStaleErrors(errors, chunks), [errors[1], errors[2]]);
});

test('pruneStaleErrors: пустое окно или пустой буфер — буфер без изменений', () => {
  const errors = [{ t: 100, lvl: 'error' }];
  // Кольцо пусто: окно неизвестно — ничего не отсекаем, тот же массив.
  assert.equal(pruneStaleErrors(errors, []), errors);
  assert.equal(pruneStaleErrors(errors, [{ firstT: 0 }]), errors);
  // Нечего отсеивать — тоже тот же массив (важно для сравнения по ссылке).
  assert.equal(pruneStaleErrors(errors, [{ firstT: 50 }]), errors);
  assert.deepEqual(pruneStaleErrors([], [{ firstT: 200 }]), []);
});
