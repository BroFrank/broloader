#!/usr/bin/env node
// Запускает локальный HTTP-сервер, открывает страницу YouTube с контролами BroLoader.
// Используется для визуальной проверки UI до готовности фона (фаза 2).

import { execSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PORT = 8923; // произвольный, не конфликтует с常见 портами.

// Собираем dist/chrome (нужен content.js + content.css).
try {
  execSync('node build.mjs', { cwd: ROOT, stdio: 'inherit' });
} catch {
  console.error('[preview] сборка не удалась — проверьте npm run build');
  process.exit(1);
}

const DIST = path.join(ROOT, 'dist', 'chrome');

// Простой HTTP-сервер, отдающий dist/chrome.
const server = http.createServer((req, res) => {
  let filePath = req.url === '/' ? '/content.html' : req.url.slice(1);
  const fs = await import('node:fs/promises');
  try {
    const data = await fs.readFile(path.join(DIST, filePath));
    const ext = path.extname(filePath);
    const types = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html' };
    res.writeHead(200, { 'Content-Type': types[ext] ?? 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
});

await new Promise((resolve) => server.listen(PORT, resolve));
console.log(`[preview] сервер на http://localhost:${PORT}`);
console.log('[preview] откройте https://www.youtube.com/watch?v=dcKxYScvUsU в Brave/Chrome');
console.log('[preview] затем загрузите unpacked → dist/chrome');

// Открываем локальную страницу-заглушку с inline-скриптом, который подменяет content.js.
const previewHtml = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<title>BroLoader Preview</title>
<style>
  body { font-family: Roboto, sans-serif; margin: 0; padding: 24px; background: #f9f9f9; }
  h1 { font-size: 18px; color: #333; }
  .note { color: #666; font-size: 14px; margin-top: 8px; }
</style>
</head>
<body>
<h1>BroLoader — превью контролов</h1>
<p class="note">Это заглушка. Для полной проверки откройте YouTube и загрузите dist/chrome как unpacked.</p>
<script type="module">
  // Подгружаем content.js из dist, чтобы увидеть контролы в isolation.
  const mod = await import('http://localhost:${PORT}/content.js');
  if (typeof mod.initInjector === 'function') {
    document.documentElement.setAttribute('data-broloader', 'active');
    mod.initInjector();
    if (typeof mod.initPortal === 'function') mod.initPortal();
  }
</script>
</body>
</html>`;

await import('node:fs/promises').then(({ writeFile }) =>
  writeFile(path.join(DIST, 'content.html'), previewHtml)
);

console.log(`[preview] заглушка на http://localhost:${PORT}/content.html`);

// Открываем браузер (если есть).
try {
  execSync(`xdg-open http://localhost:${PORT}/content.html`, { stdio: 'ignore' });
} catch {
  console.log('[preview] xdg-open не доступен — откройте вручную');
}
