import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_FILENAME_TEMPLATE, buildFilename, sanitizeFilenamePart } from '../src/shared/filename.js';

test('buildFilename: формат {title} [{videoId}] {quality}.{ext}', () => {
  assert.equal(
    buildFilename({
      title: 'HANABIE. - Spicy Queen',
      videoId: 'dcKxYScvUsU',
      quality: '1080p',
      ext: 'mp4',
    }),
    'HANABIE. - Spicy Queen [dcKxYScvUsU] 1080p.mp4',
  );
});

test('buildFilename: MP3 и расширение с точкой', () => {
  assert.equal(
    buildFilename({ title: 'Трек', videoId: 'dcKxYScvUsU', quality: 'MP3 192', ext: '.mp3' }),
    'Трек [dcKxYScvUsU] MP3 192.mp3',
  );
});

test('sanitizeFilenamePart: запрещённые символы заменяются пробелами', () => {
  assert.equal(sanitizeFilenamePart('a/b\\c:d*e?f"g<h>i|j'), 'a b c d e f g h i j');
  assert.equal(sanitizeFilenamePart('  ..имя..  '), 'имя');
});

test('buildFilename: пустое название падает на videoId', () => {
  assert.equal(
    buildFilename({ title: '///', videoId: 'dcKxYScvUsU', quality: '1080p' }),
    'dcKxYScvUsU [dcKxYScvUsU] 1080p.mp4',
  );
});

test('buildFilename: длина не больше 180 символов', () => {
  const name = buildFilename({
    title: 'Ж'.repeat(400),
    videoId: 'dcKxYScvUsU',
    quality: '1080p',
  });
  assert.ok(name.length <= 180, `длина ${name.length}`);
  assert.ok(name.endsWith(' [dcKxYScvUsU] 1080p.mp4'));
});

test('buildFilename: шаблон с токенами', () => {
  const opts = { title: 'Spicy Queen', videoId: 'dcKxYScvUsU', quality: '1080p', ext: 'mp4' };
  assert.equal(buildFilename({ ...opts, template: '{title}.{ext}' }), 'Spicy Queen.mp4');
  assert.equal(buildFilename({ ...opts, template: '{videoId}_{quality}.{ext}' }), 'dcKxYScvUsU_1080p.mp4');
  // Токен {ext} — без точки, точка в шаблоне.
  assert.equal(buildFilename({ ...opts, template: 'a-b.{ext}' }), 'a-b.mp4');
});

test('buildFilename: шаблон санитизируется и режется', () => {
  const opts = { title: 'A/B:C', videoId: 'x1', quality: 'q', ext: 'mp3' };
  assert.equal(buildFilename({ ...opts, template: '{title}-{videoId}.{ext}' }), 'A B C-x1.mp3');
  const long = buildFilename({ ...opts, template: '{title}.{ext}'.replace('.{ext}', '') + '.'.repeat(200) + 'mp3' });
  assert.ok(long.length <= 180, `длина ${long.length}`);
});

test('buildFilename: пустой шаблон откатывается на дефолт через санитайз', () => {
  const opts = { title: 'T', videoId: 'v', quality: '720p', ext: 'mp4' };
  assert.equal(buildFilename({ ...opts, template: '' }), 'T [v] 720p.mp4');
});

test('buildFilename: дефолтный шаблон совпадает со старым форматом', () => {
  const opts = { title: 'Spicy Queen', videoId: 'dcKxYScvUsU', quality: '1080p', ext: 'mp4' };
  assert.equal(
    buildFilename(opts),
    buildFilename({ ...opts, template: DEFAULT_FILENAME_TEMPLATE }),
  );
  assert.equal(buildFilename(opts), 'Spicy Queen [dcKxYScvUsU] 1080p.mp4');
});
