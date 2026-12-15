// Инструменты версии и changelog (T7.1): bump, извлечение Unreleased,
// архивирование заметки, сброс CHANGELOG и версия в package-lock. Плюс
// разбор аргументов релизного сценария (T7.2, tools/release.mjs parseArgs).
// Функции с fs гоняются на temp-каталоге (/tmp/opencode — рабочий temp этого
// окружения; fallback на os.tmpdir()), git и файлы репозитория не трогают.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  archiveRelease,
  extractUnreleased,
  nextVersion,
  renderReleaseNotes,
  renderResetChangelog,
  resetChangelog,
  updatePackageVersion,
} from '../tools/changelog.mjs';
import { parseArgs } from '../tools/release.mjs';

const TMP_BASE = existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir();

async function tempRoot() {
  return mkdtemp(path.join(TMP_BASE, 'broloader-release-'));
}

// CHANGELOG-образец: заголовок с преамбулой и заполненная секция Unreleased.
const CHANGELOG_SAMPLE = `# CHANGELOG

Формат — Keep a Changelog.

## [Unreleased]

### Добавлено

- Что-то новое.

### Исправлено

- Что-то починили.
`;

// --- nextVersion -----------------------------------------------------------

test('nextVersion: major — 0.8.1 → 1.0.0, 1.2.3 → 2.0.0', () => {
  assert.equal(nextVersion('0.8.1', 'major'), '1.0.0');
  assert.equal(nextVersion('1.2.3', 'major'), '2.0.0');
  assert.equal(nextVersion('10.42.7', 'major'), '11.0.0');
});

test('nextVersion: patch — минор и мажор не трогаются', () => {
  assert.equal(nextVersion('0.8.1', 'patch'), '0.8.2');
  assert.equal(nextVersion('1.2.9', 'patch'), '1.2.10');
});

test('nextVersion: мусор — понятная ошибка', () => {
  assert.throws(() => nextVersion('0.8', 'patch'), /Неверная версия/);
  assert.throws(() => nextVersion('v1.0.0', 'patch'), /Неверная версия/);
  assert.throws(() => nextVersion('1.0.0', 'minor'), /Неизвестный тип bump/);
});

// --- extractUnreleased -----------------------------------------------------

test('extractUnreleased: тело секции до следующего заголовка', () => {
  const body = extractUnreleased(CHANGELOG_SAMPLE);
  assert.equal(body, '### Добавлено\n\n- Что-то новое.\n\n### Исправлено\n\n- Что-то починили.');
});

test('extractUnreleased: следующий заголовок `## ` отрезает, `###` — нет', () => {
  const text = `${CHANGELOG_SAMPLE}\n## [1.0.0] — 2026-12-15\n\n- старая заметка\n`;
  assert.ok(!extractUnreleased(text).includes('старая заметка'));
});

test('extractUnreleased: пустая секция — ошибка (нечего архивировать)', () => {
  assert.throws(
    () => extractUnreleased('# CHANGELOG\n\n## [Unreleased]\n\n   \n'),
    /нечего архивировать|пуста/,
  );
  assert.throws(
    () => extractUnreleased('# CHANGELOG\n\n## [Unreleased]'),
    /нечего архивировать|пуста/,
  );
});

test('extractUnreleased: секции нет вообще — ошибка', () => {
  assert.throws(() => extractUnreleased('# CHANGELOG\n\nпусто\n'), /нет секции/);
});

// --- renderReleaseNotes ----------------------------------------------------

test('renderReleaseNotes: заголовок `# vX.Y.Z` и тело', () => {
  const notes = renderReleaseNotes('1.0.0', '### Добавлено\n\n- x\n');
  assert.equal(notes, '# v1.0.0\n\n### Добавлено\n\n- x\n');
  assert.throws(() => renderReleaseNotes('1.0', 'x'), /Неверная версия/);
});

// --- archiveRelease (temp-dir) ----------------------------------------------

test('archiveRelease: пишет docs/releases/vX.Y.Z.md, повтор — ошибка', async () => {
  const root = await tempRoot();
  const result = await archiveRelease('1.0.0', '### Добавлено\n\n- x', { root });
  assert.equal(result.file, path.join('docs', 'releases', 'v1.0.0.md'));

  const file = path.join(root, 'docs', 'releases', 'v1.0.0.md');
  assert.ok(existsSync(file));
  const content = await readFile(file, 'utf8');
  assert.equal(content, renderReleaseNotes('1.0.0', '### Добавлено\n\n- x'));

  // История не перезаписывается.
  await assert.rejects(archiveRelease('1.0.0', 'другое тело', { root }), /уже существует/);
});

// --- renderResetChangelog / resetChangelog (temp-dir) ----------------------

test('renderResetChangelog: преамбула сохраняется, секция пуста, повтор идемпотентен', () => {
  const reset = renderResetChangelog(CHANGELOG_SAMPLE);
  assert.equal(reset, '# CHANGELOG\n\nФормат — Keep a Changelog.\n\n## [Unreleased]\n');
  assert.ok(!reset.includes('Что-то'));
  assert.equal(renderResetChangelog(reset), reset, 'сброс не идемпотентен');
  assert.throws(() => renderResetChangelog('# CHANGELOG\n'), /нет секции/);
});

test('resetChangelog: переписывает CHANGELOG.md в temp-каталоге', async () => {
  const root = await tempRoot();
  await writeFile(path.join(root, 'CHANGELOG.md'), CHANGELOG_SAMPLE);
  const result = await resetChangelog({ root });
  assert.equal(result.file, 'CHANGELOG.md');
  const content = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
  assert.equal(content, renderResetChangelog(CHANGELOG_SAMPLE));
});

// --- updatePackageVersion (temp-dir) ----------------------------------------

test('updatePackageVersion: версия в package.json и обоих полях lock-файла', async () => {
  const root = await tempRoot();
  const pkg = { name: 'broloader', version: '0.8.1', private: true, type: 'module' };
  const lock = {
    name: 'broloader',
    version: '0.8.1',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'broloader', version: '0.8.1', license: 'UNLICENSED' },
      'node_modules/esbuild': { version: '0.28.2' },
    },
  };
  await writeFile(path.join(root, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  await writeFile(path.join(root, 'package-lock.json'), `${JSON.stringify(lock, null, 2)}\n`);

  const result = await updatePackageVersion('1.0.0', { root });
  assert.deepEqual(result, { version: '1.0.0', lockUpdated: true });

  const pkgAfter = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkgAfter.version, '1.0.0');
  assert.equal(pkgAfter.name, 'broloader');
  assert.equal(pkgAfter.private, true, 'прочие поля package.json не потеряны');

  const lockAfter = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
  assert.equal(lockAfter.version, '1.0.0');
  assert.equal(lockAfter.packages[''].version, '1.0.0');
  assert.equal(lockAfter.packages['node_modules/esbuild'].version, '0.28.2', 'зависимости не тронуты');

  // Формат как у npm: два пробела + перевод строки на конце.
  const raw = await readFile(path.join(root, 'package.json'), 'utf8');
  assert.ok(raw.endsWith('}\n') && raw.includes('\n  "version"'), 'формат вывода отличен от npm');

  await assert.rejects(updatePackageVersion('1.0', { root }), /Неверная версия/);
});

test('updatePackageVersion: lock-файла нет — package.json всё равно обновляется', async () => {
  const root = await tempRoot();
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify({ name: 'x', version: '0.8.1' }, null, 2)}\n`,
  );
  const result = await updatePackageVersion('0.8.2', { root });
  assert.equal(result.lockUpdated, false);
  const pkgAfter = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkgAfter.version, '0.8.2');
});

// --- parseArgs (T7.2, tools/release.mjs) -------------------------------------

test('parseArgs: тип bump обязателен, остальное — флаги', () => {
  assert.deepEqual(parseArgs(['node', 'release.mjs', '--major']), {
    kind: 'major', dryRun: false, noWait: false, branch: 'main',
  });
  assert.equal(parseArgs(['node', 'r.mjs', '--patch']).kind, 'patch');
  assert.equal(parseArgs(['x', 'r.mjs', '--patch', '--dry-run']).dryRun, true);
  assert.equal(parseArgs(['x', 'r.mjs', '--major', '--no-wait']).noWait, true);
  assert.equal(parseArgs(['x', 'r.mjs', '--major', '--branch', 'refactor/x']).branch, 'refactor/x');
  // Один и тот же тип дважды — не ошибка.
  assert.equal(parseArgs(['x', 'r.mjs', '--major', '--major']).kind, 'major');
});

test('parseArgs: ошибки — нет типа, два типа, --branch без значения, мусор', () => {
  assert.throws(() => parseArgs(['x', 'r.mjs', '--dry-run']), /тип bump/);
  assert.throws(() => parseArgs(['x', 'r.mjs', '--major', '--patch']), /один тип/);
  assert.throws(() => parseArgs(['x', 'r.mjs', '--major', '--branch']), /требует значение/);
  assert.throws(() => parseArgs(['x', 'r.mjs', '--major', '--branch', '--dry-run']), /требует значение/);
  assert.throws(() => parseArgs(['x', 'r.mjs', '--major', '--wat']), /Неизвестный аргумент/);
});