// Base64-проводник чанков между вкладкой и фоном (ADR-19, T14.2): Chrome
// сериализует сообщения в JSON, ArrayBuffer границу не переживает.
import assert from 'node:assert/strict';
import test from 'node:test';
import { base64ToBuffer, bufferToBase64 } from '../src/shared/base64.js';

test('bufferToBase64/base64ToBuffer: round-trip', () => {
  const bytes = new Uint8Array([0, 1, 127, 128, 254, 255, 42]);
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
  const encoded = bufferToBase64(buffer);
  assert.equal(typeof encoded, 'string');
  const decoded = new Uint8Array(base64ToBuffer(encoded));
  assert.deepEqual([...decoded], [...bytes]);
});

test('base64: пустой буфер', () => {
  assert.equal(bufferToBase64(new ArrayBuffer(0)), '');
  assert.equal(base64ToBuffer('').byteLength, 0);
});

test('base64: пачка больше стека символов (0x8000 байт за шаг)', () => {
  // Больше CHAR_STACK — проверка склейки пачек, а не одного String.fromCharCode.
  const size = 0x8000 * 2 + 777;
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) bytes[i] = (i * 31 + 7) & 0xff;
  const decoded = new Uint8Array(base64ToBuffer(bufferToBase64(bytes.buffer)));
  assert.equal(decoded.length, size);
  assert.deepEqual([...decoded.slice(0, 64)], [...bytes.slice(0, 64)]);
  assert.deepEqual([...decoded.slice(-64)], [...bytes.slice(-64)]);
});

test('base64ToBuffer: свой буфер, а не вид в общий пул', () => {
  const encoded = bufferToBase64(new Uint8Array([1, 2, 3]).buffer);
  const first = base64ToBuffer(encoded);
  const second = base64ToBuffer(encoded);
  assert.notEqual(first, second);
  assert.deepEqual([...new Uint8Array(first)], [1, 2, 3]);
});