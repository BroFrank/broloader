// Чистые функции InnerTube-клиента (AGENTS.md §10).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchPlayerResponse, parseYtcfg } from '../src/sites/youtube/innertube.js';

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

// --- Добор muxed у следующего клиента (разбор лога 10.12, пункт 1) ---

function jsonResponse(data) {
  return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
}

function adapt(itag, height, mimeType = 'video/mp4; codecs="avc1.640028"') {
  return {
    itag,
    mimeType,
    url: `https://r1---sn-test.googlevideo.com/videoplayback?id=${itag}`,
    contentLength: '50000000',
    bitrate: 4000000,
    approxDurationMs: 234200,
    height,
    width: Math.round((height * 16) / 9),
    qualityLabel: `${height}p`,
  };
}

function mux18() {
  return {
    itag: 18,
    mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
    url: 'https://r1---sn-test.googlevideo.com/videoplayback?id=18',
    contentLength: '20000000',
    bitrate: 800000,
    approxDurationMs: 234200,
    height: 360,
    width: 640,
    qualityLabel: '360p',
  };
}

function okResponse({ videoId, muxed = [], adaptive = [] }) {
  return {
    playabilityStatus: { status: 'OK' },
    videoDetails: { videoId, title: 'Тест', lengthSeconds: '234' },
    streamingData: { formats: muxed, adaptiveFormats: adaptive },
  };
}

// Стаб fetch: страница ytcfg + ответ на каждый клиент цепочки.
function installFetchStub(routes) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const text = String(url);
    calls.push(text);
    if (text === 'https://www.youtube.com/') {
      return { ok: true, status: 200, text: async () => HTML };
    }
    if (text.startsWith('https://www.youtube.com/youtubei/')) {
      const body = JSON.parse(init.body ?? '{}');
      const name = body?.context?.client?.clientName;
      const handler = routes[name];
      if (!handler) throw new Error(`нет стаба для клиента ${name}`);
      return handler();
    }
    throw new Error(`неожиданный URL ${text}`);
  };
  return {
    calls,
    innertubeCalls: () => calls.filter((url) => url.startsWith('https://www.youtube.com/youtubei/')).length,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test('fetchPlayerResponse: muxed добирается у IOS, ссылки помечаются Range-совместимыми', async () => {
  const stub = installFetchStub({
    VISIONOS: () => jsonResponse(okResponse({ videoId: 'topupios001', adaptive: [adapt(137, 1080)] })),
    IOS: () => jsonResponse(okResponse({ videoId: 'topupios001', muxed: [mux18()], adaptive: [adapt(136, 720)] })),
  });
  try {
    const result = await fetchPlayerResponse('topupios001', { force: true });
    assert.equal(result.client, 'VISIONOS');
    const muxed = result.data.streamingData.formats.filter((format) => format.itag === 18);
    assert.equal(muxed.length, 1);
    assert.equal(muxed[0].noRange, false);
    // Адаптивные ссылки VISIONOS остались на месте.
    assert.ok(result.data.streamingData.adaptiveFormats.some((format) => format.itag === 137));
  } finally {
    stub.restore();
  }
});

test('fetchPlayerResponse: IOS не отвечает — muxed берётся у ANDROID с noRange', async () => {
  const stub = installFetchStub({
    VISIONOS: () => jsonResponse(okResponse({ videoId: 'topupand001', adaptive: [adapt(137, 1080)] })),
    IOS: () => jsonResponse({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'нужен вход' } }),
    ANDROID: () => jsonResponse(okResponse({ videoId: 'topupand001', muxed: [mux18()] })),
  });
  try {
    const result = await fetchPlayerResponse('topupand001', { force: true });
    const muxed = result.data.streamingData.formats.filter((format) => format.itag === 18);
    assert.equal(muxed.length, 1);
    // ANDROID отдаёт 403 на повторные Range-запросы — весь файл одним запросом.
    assert.equal(muxed[0].noRange, true);
  } finally {
    stub.restore();
  }
});

test('fetchPlayerResponse: muxed уже есть — добор не тратит запросы', async () => {
  const stub = installFetchStub({
    VISIONOS: () => jsonResponse(okResponse({ videoId: 'topupno0001', muxed: [mux18()], adaptive: [adapt(137, 1080)] })),
  });
  try {
    const result = await fetchPlayerResponse('topupno0001', { force: true });
    assert.equal(result.client, 'VISIONOS');
    assert.equal(stub.innertubeCalls(), 1);
  } finally {
    stub.restore();
  }
});

// --- Негативный кэш и агрегированная ошибка (разбор лога 10.12, пункт 7) ---

function loginRequired() {
  return jsonResponse({
    playabilityStatus: {
      status: 'LOGIN_REQUIRED',
      reason: 'This video may be inappropriate for some users.',
    },
  });
}

test('fetchPlayerResponse: провал цепочки — агрегированная ошибка со всеми клиентами', async () => {
  const stub = installFetchStub({
    VISIONOS: loginRequired,
    IOS: loginRequired,
    ANDROID: loginRequired,
  });
  try {
    await assert.rejects(
      () => fetchPlayerResponse('negagg00001'),
      (error) => {
        assert.equal(error.code, 'LOGIN_REQUIRED');
        assert.equal(error.details.failures.length, 3);
        assert.deepEqual(
          error.details.failures.map((failure) => failure.client),
          ['VISIONOS', 'IOS', 'ANDROID'],
        );
        assert.ok(
          error.details.failures.every((failure) => failure.code === 'LOGIN_REQUIRED'),
        );
        // Агрегат виден в сообщении: раньше уходила ошибка только последнего клиента.
        assert.match(error.message, /VISIONOS/);
        assert.match(error.message, /IOS/);
        assert.match(error.message, /ANDROID/);
        return true;
      },
    );
  } finally {
    stub.restore();
  }
});

test('fetchPlayerResponse: негативный кэш не повторяет цепочку, force обходит его', async () => {
  const stub = installFetchStub({
    VISIONOS: loginRequired,
    IOS: loginRequired,
    ANDROID: loginRequired,
  });
  try {
    await assert.rejects(() => fetchPlayerResponse('negfail0001'));
    assert.equal(stub.innertubeCalls(), 3);

    // Повтор без force: цепочка не прогоняется, ошибка та же и с деталями цепочки.
    await assert.rejects(
      () => fetchPlayerResponse('negfail0001'),
      (error) => {
        assert.equal(error.code, 'LOGIN_REQUIRED');
        assert.equal(error.details.failures.length, 3);
        return true;
      },
    );
    assert.equal(stub.innertubeCalls(), 3);

    // force обходит негативный кэш и прогоняет цепочку заново.
    await assert.rejects(() => fetchPlayerResponse('negfail0001', { force: true }));
    assert.equal(stub.innertubeCalls(), 6);
  } finally {
    stub.restore();
  }
});
