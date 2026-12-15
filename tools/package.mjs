#!/usr/bin/env node
// T7.2: упаковка релизных архивов. Читает dist/chrome и dist/firefox (собранные
// `npm run build:release`) и пакует каждый в dist/broloader-<browser>-vX.Y.Z.zip
// так, чтобы manifest.json лежал в корне архива — тогда архив ставится через
// «Load unpacked»/«Install add-on from file» без вложенной папки.
//
// Потребитель — релизный workflow (T7.3): `node tools/package.mjs` после
// build:release + verify:release; архивы уходят в GitHub Release
// (`files: dist/*.zip`). Модуль импортируется из тестов без побочного эффекта —
// CLI под guard'ом (как в tools/verify-release.mjs).
//
// Ворота содержимого (в архив не должно попасть):
//   - каталоги node_modules, docs, test (случайные артефакты сборки);
//   - файлы *.map и *.log (карты исходников и журналы);
//   - manifest.json обязан быть в корне пакета, и его версия равна версии
//     пакета — иначе имя архива врёт (пересобери или передай --version).
//
// Печатает размеры и SHA256 каждого архива. Выход: 0 — ok, 1 — провал,
// 2 — аргументы.
//
// CLI:
//   node tools/package.mjs                 # версия из package.json
//   node tools/package.mjs --version 1.0.0
//   node tools/package.mjs --json

import { createHash } from 'node:crypto';
import { access, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BROWSERS = ['chrome', 'firefox'];
const VERSION_RE = /^\d+\.\d+\.\d+$/;

// Запрещённые каталоги (совпадение по сегменту пути) и расширения файлов.
const FORBIDDEN_DIRS = new Set(['node_modules', 'docs', 'test']);
const FORBIDDEN_EXTS = new Set(['.map', '.log']);

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

const exists = async (file) => {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
};

/**
 * Упаковать dist/{chrome,firefox} в zip-архивы dist/broloader-<browser>-v<version>.zip.
 * Возвращает { version, archives: [{ browser, file, bytes, entries, sha256 }] }.
 * Версия по умолчанию — из package.json каталога root.
 */
export async function packageDist({ root = ROOT, version } = {}) {
  if (!version) {
    ({ version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')));
  }
  if (!VERSION_RE.test(String(version).trim())) throw new Error(`Неверная версия: ${version}`);

  const archives = [];
  for (const browser of BROWSERS) {
    const dir = path.join(root, 'dist', browser);
    if (!(await exists(dir))) {
      throw new Error(`нет каталога dist/${browser} — выполни npm run build:release`);
    }

    // Один проход: файлы архива и нарушения содержимого.
    const files = [];
    const violations = [];
    for await (const file of walk(dir)) {
      const rel = path.relative(dir, file).split(path.sep).join('/');
      if (rel.split('/').some((seg) => FORBIDDEN_DIRS.has(seg)) || FORBIDDEN_EXTS.has(path.extname(rel))) {
        violations.push(rel);
      } else {
        files.push(rel);
      }
    }
    if (violations.length > 0) {
      throw new Error(`dist/${browser}: в архив не должно попасть: ${violations.join(', ')}`);
    }
    if (!files.includes('manifest.json')) {
      throw new Error(`dist/${browser}: нет manifest.json в корне пакета`);
    }

    const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
    if (manifest.version !== version) {
      throw new Error(
        `dist/${browser}: манифест ${manifest.version}, версия пакета ${version}`
        + ' — пересобери (npm run build:release) или передай --version',
      );
    }

    // Порядок имён фиксируем сортировкой: архив воспроизводим при одном входе.
    const zipped = {};
    for (const rel of [...files].sort()) {
      zipped[rel] = new Uint8Array(await readFile(path.join(dir, ...rel.split('/'))));
    }
    const packed = zipSync(zipped, { level: 9 });

    const file = path.join('dist', `broloader-${browser}-v${version}.zip`);
    await writeFile(path.join(root, file), packed);
    archives.push({
      browser,
      file,
      bytes: packed.byteLength,
      entries: files.length,
      sha256: createHash('sha256').update(packed).digest('hex'),
    });
  }
  return { version, archives };
}

function mib(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} МиБ`;
}

function render(report) {
  const lines = [`package — v${report.version}`];
  for (const archive of report.archives) {
    lines.push(
      `  ${archive.file} — ${mib(archive.bytes)} (${archive.bytes} Б, ${archive.entries} файлов),`
      + ` sha256 ${archive.sha256}`,
    );
  }
  return lines.join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const opts = { json: false, version: undefined };
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--version') {
      const value = process.argv[++i];
      if (!value || value.startsWith('--')) {
        console.error('--version требует значение');
        process.exit(2);
      }
      opts.version = value;
    } else {
      console.error(`Неизвестный аргумент: ${arg}`);
      process.exit(2);
    }
  }

  let report;
  try {
    report = await packageDist(opts);
  } catch (error) {
    console.error('[broloader] package упал:', error.message);
    process.exit(1);
  }
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${render(report)}\n`);
}