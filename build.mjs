#!/usr/bin/env node
// Сборка расширения: один код — два манифеста (chrome + firefox).
// Каталог dist/ — артефакт, правится только этой сборкой.
// Два режима (T4.2): dev (`npm run build`) — журнал и диагностика включены;
// release (`npm run build:release`) — журнал подменяется no-op'ами,
// локации режутся без diagnostics-only ключей.
import { context } from 'esbuild';
import { access, cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const WATCH = process.argv.includes('--watch');
const RELEASE = process.argv.includes('--release');
const BROWSERS = ['chrome', 'firefox'];

// Точки входа esbuild: имя в dist -> исходник.
// Фон расщеплён (T4.3): index.js — проводка без журнала, index-dev.js —
// плюс log-store и log-сообщения. Popup расщеплён (T4.4): popup.js —
// release-вид, popup-dev.js — плюс диагностика в #diagnostics-slot.
const ENTRY_POINTS = RELEASE
  ? {
      background: 'src/background/index.js',
      content: 'src/content/index.js',
      popup: 'src/popup/popup.js',
      offscreen: 'src/offscreen/offscreen.js',
    }
  : {
      background: 'src/background/index-dev.js',
      content: 'src/content/index.js',
      popup: 'src/popup/popup-dev.js',
      offscreen: 'src/offscreen/offscreen.js',
    };

// Статика копируется как есть: имя в dist -> путь в репозитории.
// _locales копируется отдельно (writeLocales): в release без diagnostics-only ключей.
const STATIC_FILES = [
  ['src/popup/popup.html', 'popup.html'],
  ['src/popup/popup.css', 'popup.css'],
  ['src/offscreen/offscreen.html', 'offscreen.html'],
  ['src/sites/youtube/content/style.css', 'content.css'],
  ['icons', 'icons'],
  ['assets/qr', 'qr'],
];

// В release журнал заменяется no-op'ами: те же экспорты, storage и сообщения
// не трогаются (AGENTS.md §10.1). Алиас ищем по относительному пути импортированного
// модуля, а не по сигнатуре импорта: потребители пишут его по-разному
// ('../shared/log.js', '../../shared/log.js', './log-store.js').
const RELEASE_ALIASES = [
  ['src/shared/log.js', 'src/diagnostics/noop.js'],
  ['src/background/log-store.js', 'src/diagnostics/store-noop.js'],
];

function releaseAliasPlugin() {
  return {
    name: 'broloader-release-aliases',
    setup(build) {
      build.onResolve({ filter: /^\.{1,2}\// }, (args) => {
        const abs = path.resolve(args.resolveDir, args.path);
        const rel = path.relative(ROOT, abs).split(path.sep).join('/');
        const target = RELEASE_ALIASES.find(([from]) => from === rel);
        return target ? { path: path.join(ROOT, target[1]) } : null;
      });
    },
  };
}

// Ключи локалей, которые имеет смысл только вместе с журналом:
// в release-архиве не должно быть даже их строк (T4.2).
const DIAGNOSTIC_KEY_PREFIXES = [
  'popupDiagnostics',
  'popupVerbose',
  'popupProbe',
  'popupReport',
  'popupLog',
  'popupPing',
];
const DIAGNOSTIC_KEYS_EXACT = ['popupDownloadReport', 'popupCopyReport', 'popupClearLogs'];

// Экспорт — для тестов (test/locales.test.js): фильтр проверяется тем же
// кодом, что и сборка, — расхождение поймано здесь, а не в браузере.
export const isDiagnosticKey = (key) =>
  DIAGNOSTIC_KEYS_EXACT.includes(key) || DIAGNOSTIC_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));

/**
 * Таблица локалей без diagnostics-only ключей (writeLocales,
 * releaseLocalesPlugin и тесты используют одну и ту же функцию).
 * @param {Record<string, { message: string }>} messages
 * @returns {Record<string, { message: string }>}
 */
export function filterDiagnosticKeys(messages) {
  return Object.fromEntries(
    Object.entries(messages).filter(([key]) => !isDiagnosticKey(key)),
  );
}

// Локали, вшитые в бандлы: shared/i18n.js импортирует _locales JSON прямо,
// и esbuild инлайнит таблицу в каждый бандл (content, popup). В release
// режем и вшитые таблицы тем же фильтром, что и копируемые _locales: иначе
// diag-строки (popupDiagnostics*, popupVerbose*, …) остаются в архиве через
// JSON-таблицу, даже когда кода диагностики в бандле уже нет (гейт T4.4/T4.5).
function releaseLocalesPlugin() {
  return {
    name: 'broloader-release-locales',
    setup(build) {
      build.onLoad({ filter: /_locales\/(ru|en)\/messages\.json$/ }, async (args) => {
        const messages = JSON.parse(await readFile(args.path, 'utf8'));
        return { contents: JSON.stringify(filterDiagnosticKeys(messages)), loader: 'json' };
      });
    },
  };
}

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// Массивы объединяются без повторов, объекты — рекурсивно.
// Так chrome.json дополняет base.json, а не затирает общие ключи.
function mergeManifest(base, over) {
  const result = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const previous = result[key];
    if (Array.isArray(previous) && Array.isArray(value)) {
      const merged = [...previous];
      for (const item of value) {
        if (!merged.some((existing) => JSON.stringify(existing) === JSON.stringify(item))) {
          merged.push(item);
        }
      }
      result[key] = merged;
    } else if (isPlainObject(previous) && isPlainObject(value)) {
      result[key] = mergeManifest(previous, value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

async function readJson(relativePath) {
  return JSON.parse(await readFile(path.join(ROOT, relativePath), 'utf8'));
}

async function buildManifest(browser, version) {
  const base = await readJson('manifests/base.json');
  const override = await readJson(`manifests/${browser}.json`);
  const manifest = mergeManifest(base, override);
  manifest.version = version;

  const background = manifest.background ?? {};
  const hasWorker = typeof background.service_worker === 'string';
  const hasScripts = Array.isArray(background.scripts) && background.scripts.length > 0;
  if (browser === 'firefox' && hasWorker) {
    throw new Error('firefox: background.service_worker не поддерживается, нужен background.scripts');
  }
  if (!hasWorker && !hasScripts) {
    throw new Error(`${browser}: в манифесте нет ни background.service_worker, ни background.scripts`);
  }
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

// Проверяем, что манифест не ссылается на отсутствующие файлы:
// такие ошибки браузер показывает только при загрузке расширения.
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

// Локации: dev — как есть; release — без diagnostics-only ключей, чтобы
// архив не содержал даже строк журнала. Паритет ключей ru/en сохраняется:
// фильтр применяется к обоим локалям одинаково.
async function writeLocales(outDir) {
  const srcDir = path.join(ROOT, '_locales');
  const outDirLocales = path.join(outDir, '_locales');
  for (const locale of await readdir(srcDir)) {
    const messages = JSON.parse(
      await readFile(path.join(srcDir, locale, 'messages.json'), 'utf8'),
    );
    const filtered = RELEASE ? filterDiagnosticKeys(messages) : messages;
    await mkdir(path.join(outDirLocales, locale), { recursive: true });
    await writeFile(
      path.join(outDirLocales, locale, 'messages.json'),
      `${JSON.stringify(filtered, null, 2)}\n`,
    );
  }
}

async function writeStatic(browser, manifestJson) {
  const outDir = path.join(ROOT, 'dist', browser);
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, 'manifest.json'), manifestJson);
  for (const [from, to] of STATIC_FILES) {
    await cp(path.join(ROOT, from), path.join(outDir, to), { recursive: true });
  }
  await writeLocales(outDir);

  const missing = [];
  for (const file of manifestPaths(JSON.parse(manifestJson))) {
    try {
      await access(path.join(outDir, file));
    } catch {
      missing.push(file);
    }
  }
  if (missing.length > 0) {
    throw new Error(`${browser}: манифест ссылается на отсутствующие файлы: ${missing.join(', ')}`);
  }
}

function staticPlugin(browser, manifestJson) {
  return {
    name: 'broloader-static',
    setup(build) {
      build.onEnd(async (result) => {
        if (result.errors.length > 0) return;
        try {
          await writeStatic(browser, manifestJson);
        } catch (error) {
          console.error(`[broloader] не удалось записать статику для ${browser}:`, error);
          process.exitCode = 1;
        }
      });
    },
  };
}

async function main() {
  const { version } = await readJson('package.json');

  if (!WATCH) {
    await rm(path.join(ROOT, 'dist'), { recursive: true, force: true });
  }

  for (const browser of BROWSERS) {
    const manifestJson = await buildManifest(browser, version);
    const ctx = await context({
      absWorkingDir: ROOT,
      entryPoints: ENTRY_POINTS,
      outdir: path.join('dist', browser),
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: ['es2022'],
      charset: 'utf8',
      sourcemap: WATCH ? 'inline' : false,
      legalComments: 'none',
      logLevel: 'warning',
      define: { __BROLOADER_DEV__: JSON.stringify(!RELEASE) },
      plugins: RELEASE
        ? [releaseAliasPlugin(), releaseLocalesPlugin(), staticPlugin(browser, manifestJson)]
        : [staticPlugin(browser, manifestJson)],
    });

    if (WATCH) {
      await ctx.watch();
      console.log(`[broloader] ${browser}: смотрю за изменениями → dist/${browser}`);
    } else {
      await ctx.rebuild();
      await ctx.dispose();
      console.log(`[broloader] ${browser}: dist/${browser} готов (v${version}, ${RELEASE ? 'release' : 'dev'})`);
    }
  }

  if (!WATCH) {
    console.log('[broloader] сборка завершена');
  }
}

// CLI-обвязка под guard'ом (как в tools/verify-release.mjs): модуль можно
// импортировать из тестов (test/locales.test.js), не запуская сборку.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    console.error('[broloader] сборка упала:', error);
    process.exit(1);
  });
}
