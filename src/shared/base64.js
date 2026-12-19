// Base64 для сообщений расширения (ADR-19, T14.2). Chrome сериализует сообщения
// в JSON, и ArrayBuffer не переживает границу: чанки медиа едут строками.
// Buffer в браузерах нет, поэтому посимвольный btoa/atob пачками.
const CHAR_STACK = 0x8000;

/**
 * ArrayBuffer → base64-строка.
 * @param {ArrayBuffer} buffer
 * @returns {string}
 */
export function bufferToBase64(buffer) {
  // Вид может быть чужого realm (Firefox: Xray-обёртка буфера из
  // response.arrayBuffer() в контент-скрипте): species-методы вида subarray
  // читают .constructor, а на обёртке это падает с «Permission denied»,
  // тогда как length и индексный доступ разрешены. Поэтому идём по индексам.
  // Строка копится вся и btoa один раз: base64 по пачкам дал бы выравнивание
  // по 3 байта на шов и «=» внутри строки.
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += CHAR_STACK) {
    const end = Math.min(offset + CHAR_STACK, bytes.length);
    for (let i = offset; i < end; i += 1) binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * base64-строка → новый ArrayBuffer (своя память, не вид в пул).
 * @param {string} value
 * @returns {ArrayBuffer}
 */
export function base64ToBuffer(value) {
  const binary = atob(String(value ?? ''));
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return buffer;
}