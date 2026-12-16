import assert from 'node:assert/strict';
import test from 'node:test';
import { parseVideoId } from '../src/sites/youtube/url.js';

test('parseVideoId: обычная страница просмотра', () => {
  assert.equal(
    parseVideoId('https://www.youtube.com/watch?v=dcKxYScvUsU'),
    'dcKxYScvUsU',
  );
});

test('parseVideoId: мобильный и музыкальный домены', () => {
  assert.equal(
    parseVideoId('https://m.youtube.com/watch?v=dcKxYScvUsU&t=30'),
    'dcKxYScvUsU',
  );
  assert.equal(
    parseVideoId('https://music.youtube.com/watch?v=dcKxYScvUsU'),
    'dcKxYScvUsU',
  );
});

test('parseVideoId: прямые эфиры', () => {
  assert.equal(parseVideoId('https://www.youtube.com/live/dcKxYScvUsU'), 'dcKxYScvUsU');
});

test('parseVideoId: Shorts и чужие сайты не поддерживаются', () => {
  assert.equal(parseVideoId('https://www.youtube.com/shorts/dcKxYScvUsU'), null);
  assert.equal(parseVideoId('https://example.com/watch?v=dcKxYScvUsU'), null);
  assert.equal(parseVideoId('https://www.youtube.com/'), null);
});

test('parseVideoId: локальный стенд preview на localhost', () => {
  assert.equal(parseVideoId('http://localhost:8923/watch?v=dcKxYScvUsU'), 'dcKxYScvUsU');
  assert.equal(parseVideoId('http://127.0.0.1:8923/watch?v=dcKxYScvUsU'), 'dcKxYScvUsU');
});

test('parseVideoId: некорректный videoId и пустой вход', () => {
  assert.equal(parseVideoId('https://www.youtube.com/watch?v=short'), null);
  assert.equal(parseVideoId(''), null);
  assert.equal(parseVideoId('not a url'), null);
});
