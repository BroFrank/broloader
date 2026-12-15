#!/usr/bin/env node
// T4.5: ворота release-сборки. Ловит то, что не видит ни esbuild, ни web-ext:
// утечку журнала и диагностики в релизный бандл, запрещённые DOM-хаки,
// удалённый код, разбухший пакет и расхождение версий манифеста.
//
// Запуск:
//   npm run verify:release                  # dist должен быть собран `npm run build:release`
//   node tools/verify-release.mjs --mode dev
//   node tools/verify-release.mjs --json [--report /tmp/opencode/verify-release.json]
//
// Режим dev гоняет тот же структурный набор (версия, размер, манифест, DOM,
// удалённый код), но требует журнал в бандле: так доказывается, что алиасы T4.2
// действительно что-то отрезали, а не что журнал просто никогда не собирался.
//
// Проверки на оба каталога dist/{chrome,firefox}:
//   1. версия манифеста = версия package.json, manifest_version 3, локали на месте;
//   2. нет строк журнала: log:head, log:errors, log:chunk:, LOG_APPEND,
//      broloader-log, popupDiagnostics, verbose;
//   3. нет innerHTML, eval(, new Function, outerHTML, insertAdjacentHTML;
//   4. нет import()/importScripts() с http(s)-адресом (удалённый код, AGENTS.md §5.1);
//   5. суммарный размер каталога < 2 МиБ (бюджет пакета, AGENTS.md §3);
//   6. манифест содержит фон и иконки: chrome — background.service_worker,
//      firefox — background.scripts; иконки 16/32/48/128 и все файлы из манифеста существуют.
//
// Выход: 0 — проверки пройдены, 1 — провал, 2 — аргументы или нет dist.

import { access, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BROWSERS = ['chrome', 'firefox'];
const SIZE_LIMIT_BYTES = 2 * 1024 * 1024;
const ICON_SIZES = ['16', '32', '48', '128'];

// Текстовые файлы для скана: PNG/SVG-растровые бинарники искать смысла нет,
// но SVG — текст, и в нём тоже может приехать чужая строка.
const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.json', '.html', '.css', '.svg', '.txt']);

// Запрещённые строки. Регистр не важен: в бандл имя может приехать из любого
// модуля и в любом написании. Группы — для отчёта и для режима dev.
const FORBIDDEN = [
  { group: 'log', label: 'log:head', pattern: /log:head/i },
  { group: 'log', label: 'log:errors', pattern: /log:errors/i },
  { group: 'log', label: 'log:chunk:', pattern: /log:chunk:/i },
  { group: 'log', label: 'LOG_APPEND', pattern: /log_append/i },
  { group: 'log', label: 'broloader-log', pattern: /broloader-log/i },
  { group: 'log', label: 'popupDiagnostics', pattern: /popupdiagnostics/i },
  { group: 'log', label: 'verbose', pattern: /verbose/i },
  // \b перед eval: иначе срабатывало бы на «retrieval(».
  { group: 'dom', label: 'innerHTML', pattern: /\binnerHTML\b/i },
  { group: 'dom', label: 'eval(', pattern: /\beval\s*\(/i },
  { group: 'dom', label: 'new Function', pattern: /new\s+Function\s*\(/i },
  { group: 'dom', label: 'outerHTML', pattern: /\bouterHTML\b/i },
  { group: 'dom', label: 'insertAdjacentHTML', pattern: /\binsertAdjacentHTML\b/i },
];

// Удалённый код: динамический import/importScripts по внешнему адресу.
const REMOTE_SCRIPTS = [
  { label: 'import() по URL', pattern: /\bimport\s*\(\s*['"`]https?:\/\//i },
  { label: 'importScripts() по URL', pattern: /\bimportScripts\s*\(\s*['"`]https?:\/\//i },
];

function parseArgs(argv) {
  const opts = { mode: 'release', json: false, report: null };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === '--mode') opts.mode = next();
    else if (arg === '--json') opts.json = true;
    else if (arg === '--report') opts.report = next();
    else {
      console.error(`Неизвестный аргумент: ${arg}`);
      process.exit(2);
    }
  }
  if (opts.mode !== 'release' && opts.mode !== 'dev') {
    console.error(`Неизвестный режим: ${opts.mode} (ожидается release или dev)`);
    process.exit(2);
  }
  return opts;
}

const exists = async (file) => {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
};

const mib = (bytes) => `${(bytes / (1024 * 1024)).toFixed(2)} МиБ`;

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

// Каталог пакета: размер считаем по файлам (du include ином каталогов —
// бюджет меряем по тому, что реально уедет в zip).
async function dirStats(dir) {
  let bytes = 0;
  let files = 0;
  for await (const file of walk(dir)) {
    bytes += (await stat(file)).size;
    files += 1;
  }
  return { bytes, files };
}

// Сканирование текста: для каждого паттерна — первое совпадение с номером
// строки и обрезком строки (отчёт должен быть читабельным, а не «где-то тут»).
async function scanForPatterns(dir, rules) {
  const hits = [];
  for await (const file of walk(dir)) {
    if (!TEXT_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
    const text = await readFile(file, 'utf8');
    const lines = text.split('\n');
    for (const rule of rules) {
      const lineIndex = lines.findIndex((line) => rule.pattern.test(line));
      if (lineIndex === -1) continue;
      hits.push({
        label: rule.label,
        group: rule.group,
        file: path.relative(dir, file),
        line: lineIndex + 1,
        snippet: lines[lineIndex].trim().slice(0, 120),
      });
    }
  }
  return hits;
}

// Все пути, на которые ссылается манифест: браузер показывает ошибку только
// при загрузке расширения, поэтому проверяем заранее (build.mjs делает то же —
// здесь независимая проверка уже собранного dist).
function manifestPaths(manifest) {
  const files = [
    ...Object.values(manifest.icons ?? {}),
    ...Object.values(manifest.action?.default_icon ?? {}),
    manifest.action?.default_popup,
    manifest.background?.service_worker,
    ...(manifest.background?.scripts ?? []),
  ];
  for (const script of manifest.content_scripts ?? []) {
    files.push(...(script.js ?? []), ...(script.css ?? []));
  }
  return files.filter((file) => typeof file === 'string');
}

export async function verify({ mode = 'release' } = {}) {
  const { version } = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
  const checks = [];
  const details = {};

  for (const browser of BROWSERS) {
    const dir = path.join(ROOT, 'dist', browser);

    if (!(await exists(dir))) {
      const build = mode === 'release' ? 'build:release' : 'build';
      checks.push({ browser, id: 'dist', ok: false, detail: `нет каталога dist/${browser} — выполни npm run ${build}` });
      continue;
    }

    const add = (id, ok, detail) => checks.push({ browser, id, ok: Boolean(ok), detail });

    // --- Манифест ---
    let manifest = null;
    try {
      manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
    } catch (error) {
      add('manifest', false, `manifest.json не читается: ${error.message}`);
    }

    if (manifest) {
      add('version', manifest.version === version, `манифест ${manifest.version}, package.json ${version}`);
      add('manifest_version', manifest.manifest_version === 3, `manifest_version ${manifest.manifest_version}`);

      const locale = manifest.default_locale;
      add('locales', typeof locale === 'string' && (await exists(path.join(dir, '_locales', locale, 'messages.json'))),
        locale ? `_locales/${locale}/messages.json` : 'default_locale не задан');

      const background = manifest.background ?? {};
      if (browser === 'chrome') {
        const worker = background.service_worker;
        add('background', typeof worker === 'string' && (await exists(path.join(dir, worker))),
          `background.service_worker = ${JSON.stringify(worker ?? null)}`);
      } else {
        const scripts = background.scripts;
        const filesExist = Array.isArray(scripts) && scripts.length > 0
          && (await Promise.all(scripts.map((s) => exists(path.join(dir, s))))).every(Boolean);
        add('background', filesExist && typeof background.service_worker !== 'string',
          `background.scripts = ${JSON.stringify(scripts ?? null)}`);
      }

      // Иконки проверяются в обеих картах отдельно: 48 px может быть только в
      // action.default_icon, и тогда браузер всё равно покажет дефолтную иконку.
      const problems = [];
      let iconLinks = 0;
      for (const [mapName, map] of [['icons', manifest.icons ?? {}], ['action.default_icon', manifest.action?.default_icon ?? {}]]) {
        for (const size of ICON_SIZES) {
          const file = map[size];
          if (!file) problems.push(`${mapName}: нет ${size}`);
          else if (!(await exists(path.join(dir, file)))) problems.push(`${mapName}/${size} → ${file}`);
        }
        iconLinks += Object.keys(map).length;
      }
      add('icons', problems.length === 0,
        problems.length > 0 ? problems.join(', ') : `${iconLinks} ссылок (${ICON_SIZES.join('/')}), файлы на месте`);

      const missing = [];
      for (const file of manifestPaths(manifest)) {
        if (!(await exists(path.join(dir, file)))) missing.push(file);
      }
      add('manifest_files', missing.length === 0,
        missing.length > 0 ? `нет файлов: ${missing.join(', ')}` : 'все пути манифеста на месте');
    }

    // --- Размер пакета ---
    const { bytes, files } = await dirStats(dir);
    add('size', bytes < SIZE_LIMIT_BYTES, `${mib(bytes)} (${bytes} Б, ${files} файлов), лимит ${mib(SIZE_LIMIT_BYTES)}`);

    // --- Запрещённые строки и удалённый код ---
    const hits = await scanForPatterns(dir, FORBIDDEN);
    const remote = await scanForPatterns(dir, REMOTE_SCRIPTS.map((rule) => ({ ...rule, group: 'remote' })));
    const logHits = hits.filter((hit) => hit.group === 'log');
    const domHits = hits.filter((hit) => hit.group === 'dom');

    if (mode === 'release') {
      add('no_log_strings', logHits.length === 0,
        logHits.length > 0 ? `${logHits.length} вхождений: ${logHits.map((h) => `${h.label} (${h.file}:${h.line})`).join(', ')}`
          : 'лог, диагностика и verbose — не найдены');
    } else {
      const expected = ['log:head', 'log:errors', 'LOG_APPEND'];
      const found = new Set(logHits.map((h) => h.label));
      const missingExpected = expected.filter((label) => !found.has(label));
      add('log_present', missingExpected.length === 0,
        missingExpected.length > 0 ? `нет строк журнала: ${missingExpected.join(', ')}`
          : `журнал в бандле: ${expected.join(', ')}`);
    }

    add('no_dom_hacks', domHits.length === 0,
      domHits.length > 0 ? `${domHits.length} вхождений: ${domHits.map((h) => `${h.label} (${h.file}:${h.line})`).join(', ')}`
        : 'innerHTML/eval/new Function/outerHTML — не найдены');

    add('no_remote_code', remote.length === 0,
      remote.length > 0 ? `${remote.length} вхождений: ${remote.map((h) => `${h.label} (${h.file}:${h.line})`).join(', ')}`
        : 'import()/importScripts() по URL — не найдены');

    details[browser] = { dir, bytes, files, logHits, domHits, remote };
  }

  const ok = checks.length > 0 && checks.every((check) => check.ok);
  return { mode, version, checks, details, ok };
}

function render(report) {
  const lines = [`verify:${report.mode === 'release' ? 'release' : 'dev'} — v${report.version}`];
  let current = null;
  for (const check of report.checks) {
    if (check.browser !== current) {
      current = check.browser;
      lines.push(`\n[${current}]`);
    }
    lines.push(`  ${check.ok ? 'ok  ' : 'FAIL'} ${check.id.padEnd(18)} ${check.detail}`);
  }
  const failed = report.checks.filter((check) => !check.ok);
  lines.push(`\nитог: ${report.checks.length - failed.length}/${report.checks.length} проверок OK`);
  return lines.join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const opts = parseArgs(process.argv);
  let report;
  try {
    report = await verify(opts);
  } catch (error) {
    console.error('[broloader] verify упал:', error);
    process.exit(2);
  }

  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${render(report)}\n`);
  // Отчёт — всегда JSON: его читают скрипты (релизный workflow, T7.2), а не человек.
  if (opts.report) await writeFile(opts.report, `${JSON.stringify(report, null, 2)}\n`);
  process.exit(report.ok ? 0 : 1);
}