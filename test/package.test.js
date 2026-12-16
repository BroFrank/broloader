// Упаковка релизных архивов (T7.2, tools/package.mjs): zip с manifest.json в
// корне, ворота содержимого, версия из package.json. Temp-каталог как в
// release.test.js (/tmp/opencode — рабочий temp окружения; fallback os.tmpdir()),
// git и dist/ репозитория не трогают.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { packageDist } from '../tools/package.mjs';

const TMP_BASE = existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir();

async function tempRoot() {
  return mkdtemp(path.join(TMP_BASE, 'broloader-package-'));
}

// Пакет-образец: manifest.json в корне + пара файлов, как после build:release.
async function makePackage(root, { version = '1.0.0', browsers = ['chrome', 'firefox'] } = {}) {
  await writeFile(path.join(root, 'package.json'), `${JSON.stringify({ name: 'broloader', version }, null, 2)}\n`);
  for (const browser of browsers) {
    const dir = path.join(root, 'dist', browser);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'manifest.json'),
      `${JSON.stringify({ manifest_version: 3, name: 'BroLoader', version }, null, 2)}\n`,
    );
    await writeFile(path.join(dir, 'background.js'), '// фон\n');
    await writeFile(path.join(dir, 'content.js'), '// контент\n');
  }
}

const put = async (root, rel, content = 'x') => {
  const file = path.join(root, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
};

// --- happy path --------------------------------------------------------------

test('packageDist: оба архива, manifest.json в корне, sha256 и размер сверены', async () => {
  const root = await tempRoot();
  await makePackage(root);

  const report = await packageDist({ root });
  assert.equal(report.version, '1.0.0');
  assert.deepEqual(report.archives.map((a) => a.browser), ['chrome', 'firefox']);

  for (const archive of report.archives) {
    const file = path.join(root, archive.file);
    assert.equal(archive.file, `dist/broloader-${archive.browser}-v1.0.0.zip`);
    assert.ok(existsSync(file), `${archive.file} не создан`);

    const packed = await readFile(file);
    assert.equal(archive.bytes, packed.byteLength, 'bytes в отчёте ≠ размеру файла');
    assert.equal(archive.sha256, createHash('sha256').update(packed).digest('hex'), 'sha256 ≠ файлу');

    // Round-trip: manifest.json в корне архива (иначе архив не ставится без вложенной папки).
    const entries = unzipSync(packed);
    const keys = Object.keys(entries).sort();
    assert.ok(keys.includes('manifest.json'), `manifest.json не в корне: ${keys.join(', ')}`);
    assert.ok(keys.includes('background.js') && keys.includes('content.js'));
    const manifest = JSON.parse(new TextDecoder().decode(entries['manifest.json']));
    assert.equal(manifest.version, '1.0.0');
    assert.equal(archive.entries, keys.length, 'entries в отчёте ≠ числу записей');
  }
});

test('packageDist: версия по умолчанию из package.json, явная — переопределяет', async () => {
  const root = await tempRoot();
  await makePackage(root, { version: '2.5.0' });

  const report = await packageDist({ root });
  assert.equal(report.version, '2.5.0');
  assert.ok(report.archives.every((a) => a.file.endsWith('-v2.5.0.zip')));

  // Явная версия — для сценария, когда манифест пересобран под неё.
  for (const browser of ['chrome', 'firefox']) {
    await writeFile(
      path.join(root, 'dist', browser, 'manifest.json'),
      `${JSON.stringify({ manifest_version: 3, name: 'BroLoader', version: '2.5.1' }, null, 2)}\n`,
    );
  }
  const explicit = await packageDist({ root, version: '2.5.1' });
  assert.ok(explicit.archives.every((a) => a.file.endsWith('-v2.5.1.zip')));
  await assert.rejects(packageDist({ root, version: '1.2' }), /Неверная версия/);
});

// --- ворота содержимого -------------------------------------------------------

test('packageDist: node_modules, docs, test, *.map и *.log валят с перечнем', async () => {
  const root = await tempRoot();
  await makePackage(root);
  await put(root, 'dist/chrome/node_modules/left-pad/index.js');
  await put(root, 'dist/chrome/docs/notes.md');
  await put(root, 'dist/chrome/test/fixtures.json');
  await put(root, 'dist/chrome/background.js.map', '{}');
  await put(root, 'dist/firefox/debug.log', 'junk\n');

  await assert.rejects(packageDist({ root }), (error) => {
    assert.match(error.message, /в архив не должно попасть/);
    // Перечень полный: все пять нарушений названы.
    for (const rel of [
      'node_modules/left-pad/index.js',
      'docs/notes.md',
      'test/fixtures.json',
      'background.js.map',
    ]) {
      assert.ok(error.message.includes(rel), `не перечислено: ${rel}`);
    }
    return true;
  });
  // dist/firefox не проверяется: chrome упал первым.
  assert.ok(!existsSync(path.join(root, 'dist/broloader-firefox-v1.0.0.zip')));
});

test('packageDist: нет каталога браузера — подсказка про build:release', async () => {
  const root = await tempRoot();
  await makePackage(root, { browsers: ['chrome'] });
  await assert.rejects(packageDist({ root }), /нет каталога dist\/firefox.*build:release/s);
});

test('packageDist: manifest.json не в корне — ошибка', async () => {
  const root = await tempRoot();
  await makePackage(root);
  await put(root, 'dist/chrome/nested/manifest.json', '{}');
  await rm(path.join(root, 'dist/chrome/manifest.json'));
  await assert.rejects(packageDist({ root }), /нет manifest.json в корне/);
});

test('packageDist: версия манифеста расходится с версией пакета — подсказка пересобрать', async () => {
  const root = await tempRoot();
  await makePackage(root, { version: '1.0.0' });
  await writeFile(
    path.join(root, 'dist/chrome/manifest.json'),
    `${JSON.stringify({ manifest_version: 3, version: '0.9.0' }, null, 2)}\n`,
  );
  await assert.rejects(packageDist({ root }), /манифест 0\.9\.0.*пересобери/s);
});