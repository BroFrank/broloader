#!/usr/bin/env node
// Сборка расширения: один код — два манифеста (chrome + firefox).
// Каталог dist/ — артефакт, правится только этой сборкой.
import { context } from 'esbuild';
import { access, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const WATCH = process.argv.includes('--watch');
const BROWSERS = ['chrome', 'firefox'];

// Точки входа esbuild: имя в dist -> исходник.
const ENTRY_POINTS = {
  background: 'src/background/index.js',
  content: 'src/content/index.js',
  popup: 'src/popup/popup.js',
  offscreen: 'src/offscreen/offscreen.js',
};

// Статика копируется как есть: имя в dist -> путь в репозитории.
const STATIC_FILES = [
  ['src/popup/popup.html', 'popup.html'],
  ['src/popup/popup.css', 'popup.css'],
  ['src/offscreen/offscreen.html', 'offscreen.html'],
  ['src/sites/youtube/content/style.css', 'content.css'],
  ['icons', 'icons'],
  ['assets/qr', 'qr'],
  ['_locales', '_locales'],
];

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

async function writeStatic(browser, manifestJson) {
  const outDir = path.join(ROOT, 'dist', browser);
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, 'manifest.json'), manifestJson);
  for (const [from, to] of STATIC_FILES) {
    await cp(path.join(ROOT, from), path.join(outDir, to), { recursive: true });
  }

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
      plugins: [staticPlugin(browser, manifestJson)],
    });

    if (WATCH) {
      await ctx.watch();
      console.log(`[broloader] ${browser}: смотрю за изменениями → dist/${browser}`);
    } else {
      await ctx.rebuild();
      await ctx.dispose();
      console.log(`[broloader] ${browser}: dist/${browser} готов (v${version})`);
    }
  }

  if (!WATCH) {
    console.log('[broloader] сборка завершена');
  }
}

main().catch((error) => {
  console.error('[broloader] сборка упала:', error);
  process.exit(1);
});
