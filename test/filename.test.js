import assert from 'node:assert/strict';
import test from 'node:test';
import { buildFilename, sanitizeFilenamePart } from '../src/shared/filename.js';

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
