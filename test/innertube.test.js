// Чистые функции InnerTube-клиента (AGENTS.md §10).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchPlayerResponse, parseYtcfg } from '../src/shared/innertube.js';

const HTML = `<!doctype html><html><head><script>var ytcfg={"VISITOR_DATA":"Cgt2aXNpdG9yMTIz","INNERTUBE_API_KEY":"AIzaTESTKEY","OTHER":"x"};</script></head></html>`;

test('parseYtcfg: достаёт visitorData и ключ InnerTube', () => {
  assert.deepEqual(parseYtcfg(HTML), {
    visitorData: 'Cgt2aXNpdG9yMTIz',
    apiKey: 'AIzaTESTKEY',
  });
});

test('parseYtcfg: без ytcfg возвращает пустые строки', () => {
  assert.deepEqual(parseYtcfg('<html><body>нет конфига</body></html>'), {
    visitorData: '',
    apiKey: '',
  });
});

test('fetchPlayerResponse: некорректный videoId не уходит в сеть', async () => {
  await assert.rejects(() => fetchPlayerResponse('слишком-короткий'), (error) => {
    assert.equal(error.code, 'NO_VIDEO');
    return true;
  });
});
