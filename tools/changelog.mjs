#!/usr/bin/env node
// T7.1: инструменты версии и changelog для релизных команд (T7.2) и релизного
// workflow (T7.3). Потребители пишут `node tools/changelog.mjs` или импортируют
// функции напрямую; модуль импортируется из тестов без побочного эффекта
// (CLI — под guard'ом, как в tools/verify-release.mjs).
//
// Чистые функции (nextVersion, extractUnreleased, renderReleaseNotes,
// renderResetChangelog) покрыты test/release.test.js. Функции с fs
// (archiveRelease, resetChangelog, updatePackageVersion) принимают `{ root }` —
// в тестах это temp-каталог, в проде — корень репозитория.
//
// Контракт архива — docs/releases/README.md: файл `docs/releases/vX.Y.Z.md`,
// имя равно тегу (workflow читает его как body_path), заметка — тело
// `## [Unreleased]` на момент релиза.
//
// CLI:
//   node tools/changelog.mjs bump 0.8.1 major   # → 1.0.0
//   node tools/changelog.mjs extract            # тело Unreleased из CHANGELOG.md
//   node tools/changelog.mjs reset              # сброс CHANGELOG (шаг 8 --no-wait)

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const UNRELEASED_HEADING = '## [Unreleased]';
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;

/** Следующая версия: `0.8.1` + major → `1.0.0`, + patch → `0.8.2` (TASKS §1.3). */
export function nextVersion(current, kind) {
  const match = VERSION_RE.exec(String(current).trim());
  if (!match) throw new Error(`Неверная версия: ${current}`);
  const [major, minor, patch] = match.slice(1).map(Number);
  if (kind === 'major') return `${major + 1}.0.0`;
  if (kind === 'patch') return `${major}.${minor}.${patch + 1}`;
  throw new Error(`Неизвестный тип bump: ${kind} (ожидается major или patch)`);
}

/**
 * Тело секции `## [Unreleased]` — от заголовка до следующего заголовка `## `.
 * Пустое тело — ошибка: архивировать нечего (релизный сценарий T7.2 шаг 1).
 */
export function extractUnreleased(text) {
  const lines = String(text).split('\n');
  const start = lines.findIndex((line) => line.trim() === UNRELEASED_HEADING);
  if (start === -1) throw new Error(`В тексте нет секции «${UNRELEASED_HEADING}»`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## '));
  const body = (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
  if (!body) throw new Error(`Секция «${UNRELEASED_HEADING}» пуста — нечего архивировать`);
  return body;
}

/** Заметка релиза: заголовок `# vX.Y.Z` и тело Unreleased (формат — docs/releases/README.md). */
export function renderReleaseNotes(version, notes) {
  if (!VERSION_RE.test(String(version).trim())) throw new Error(`Неверная версия: ${version}`);
  return `# v${version}\n\n${String(notes).trim()}\n`;
}

/** Заголовок CHANGELOG (всё до `## [Unreleased]`) + пустая секция Unreleased. */
export function renderResetChangelog(text) {
  const lines = String(text).split('\n');
  const start = lines.findIndex((line) => line.trim() === UNRELEASED_HEADING);
  if (start === -1) throw new Error(`В тексте нет секции «${UNRELEASED_HEADING}»`);
  const header = lines.slice(0, start).join('\n').trimEnd();
  return `${header}\n\n${UNRELEASED_HEADING}\n`;
}

/** Архивировать заметку релиза в `docs/releases/vX.Y.Z.md`. Перезапись запрещена — история. */
export async function archiveRelease(version, notes, { root = ROOT } = {}) {
  const rel = path.join('docs', 'releases', `v${version}.md`);
  const file = path.join(root, rel);
  if (existsSync(file)) {
    throw new Error(`Заметка релиза уже существует: ${rel} — история релизов не перезаписывается`);
  }
  const content = renderReleaseNotes(version, notes);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  return { file: rel, bytes: Buffer.byteLength(content) };
}

/** Очистить CHANGELOG.md: заголовок + пустой Unreleased (после успешного workflow, T7.2 шаг 7). */
export async function resetChangelog({ root = ROOT } = {}) {
  const file = path.join(root, 'CHANGELOG.md');
  const content = renderResetChangelog(await readFile(file, 'utf8'));
  await writeFile(file, content);
  return { file: 'CHANGELOG.md', bytes: Buffer.byteLength(content) };
}

/**
 * Поднять версию в package.json и package-lock.json (оба поля lock-файла:
 * верхний `version` и `packages[""]`). Формат вывода — как у npm:
 * два пробела и перевод строки на конце (сверено с файлами репозитория).
 */
export async function updatePackageVersion(version, { root = ROOT } = {}) {
  if (!VERSION_RE.test(String(version).trim())) throw new Error(`Неверная версия: ${version}`);
  const pkgFile = path.join(root, 'package.json');
  const pkg = JSON.parse(await readFile(pkgFile, 'utf8'));
  pkg.version = version;
  await writeFile(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);

  let lockUpdated = false;
  const lockFile = path.join(root, 'package-lock.json');
  if (existsSync(lockFile)) {
    const lock = JSON.parse(await readFile(lockFile, 'utf8'));
    lock.version = version;
    if (lock.packages && lock.packages['']) lock.packages[''].version = version;
    await writeFile(lockFile, `${JSON.stringify(lock, null, 2)}\n`);
    lockUpdated = true;
  }
  return { version, lockUpdated };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'bump') {
      process.stdout.write(`${nextVersion(args[0], args[1])}\n`);
    } else if (command === 'extract') {
      const text = await readFile(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
      process.stdout.write(`${extractUnreleased(text)}\n`);
    } else if (command === 'reset') {
      // Ручной сброс после --no-wait: релизный сценарий (tools/release.mjs)
      // ждёт успеха workflow только в боевом режиме с ожиданием.
      const result = await resetChangelog();
      process.stdout.write(`CHANGELOG сброшен: ${result.file} (${result.bytes} Б)\n`);
    } else {
      if (command) console.error(`Неизвестная команда: ${command}`);
      console.error('usage: node tools/changelog.mjs bump <version> <major|patch>');
      console.error('       node tools/changelog.mjs extract');
      console.error('       node tools/changelog.mjs reset');
      process.exit(command ? 2 : 0);
    }
  } catch (error) {
    console.error('[broloader] changelog упал:', error.message);
    process.exit(1);
  }
}