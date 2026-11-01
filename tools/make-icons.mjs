#!/usr/bin/env node
// Генератор иконок расширения: PNG 16/32/48/128 без внешних зависимостей.
// Рисуем аналитически с суперсэмплингом, поэтому иконки остаются чёткими на всех размерах.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT_DIR = path.join(ROOT, 'icons');
const SIZES = [16, 32, 48, 128];
const SAMPLES = 4; // подпикселей на ось: сглаживание краёв

const BG_TOP = [255, 45, 85];
const BG_BOTTOM = [176, 0, 38];
const ARROW = [255, 255, 255];

// Всё в единичных координатах: (0,0) — левый верхний угол иконки.
const ARROW_SHAPE = [
  [0.405, 0.185],
  [0.595, 0.185],
  [0.595, 0.475],
  [0.705, 0.475],
  [0.5, 0.735],
  [0.295, 0.475],
  [0.405, 0.475],
];
const TRAY = { x0: 0.27, y0: 0.775, x1: 0.73, y1: 0.865, radius: 0.045 };

function insideRoundedRect(x, y, { x0, y0, x1, y1, radius }) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + radius), x1 - radius);
  const cy = Math.min(Math.max(y, y0 + radius), y1 - radius);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function insidePolygon(x, y, points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    const crosses = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (crosses) inside = !inside;
  }
  return inside;
}

function mix(from, to, t) {
  return from.map((channel, index) => channel + (to[index] - channel) * t);
}

// Цвет и альфа одной точки; альфа 0 — прозрачный фон за скруглением.
function sample(x, y) {
  if (!insideRoundedRect(x, y, { x0: 0, y0: 0, x1: 1, y1: 1, radius: 0.225 })) {
    return [0, 0, 0, 0];
  }
  if (insidePolygon(x, y, ARROW_SHAPE) || insideRoundedRect(x, y, TRAY)) {
    return [...ARROW, 1];
  }
  const background = mix(BG_TOP, BG_BOTTOM, y * 0.8 + x * 0.2);
  return [...background, 1];
}

function render(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const perPixel = SAMPLES * SAMPLES;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      for (let sy = 0; sy < SAMPLES; sy += 1) {
        for (let sx = 0; sx < SAMPLES; sx += 1) {
          const u = (x + (sx + 0.5) / SAMPLES) / size;
          const v = (y + (sy + 0.5) / SAMPLES) / size;
          const [cr, cg, cb, ca] = sample(u, v);
          r += cr * ca;
          g += cg * ca;
          b += cb * ca;
          a += ca;
        }
      }

      // Цвет взвешен по альфе, иначе полупрозрачная кромка темнеет.
      const alpha = a / perPixel;
      const offset = (y * size + x) * 4;
      rgba[offset] = a > 0 ? Math.round(r / a) : 0;
      rgba[offset + 1] = a > 0 ? Math.round(g / a) : 0;
      rgba[offset + 2] = a > 0 ? Math.round(b / a) : 0;
      rgba[offset + 3] = Math.round(alpha * 255);
    }
  }

  return rgba;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function encodePng(size, rgba) {
  const stride = size * 4;
  const raw = Buffer.alloc(size * (stride + 1));
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0; // фильтр None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // бит на канал
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // фильтры
  ihdr[12] = 0; // без интерлейса

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

await mkdir(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const png = encodePng(size, render(size));
  const file = path.join(OUT_DIR, `${size}.png`);
  await writeFile(file, png);
  console.log(`[broloader] icons/${size}.png — ${png.length} Б`);
}
