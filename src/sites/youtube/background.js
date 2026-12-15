// Фоновый адаптер YouTube: фасад над модулями, которые уже есть.
// Сейчас — прозрачная перепродажа экспортов; в T2.2 сюда собираются
// resolvePlayer/buildFormatOptions/findOption/pickLowerVideoOption/
// isTooBig/isMp3TooLong/describeFormats/defaultAudioId/filenameTokens,
// чтобы jobs.js не импортировал YouTube-модули напрямую.
export { resolvePlayer } from './background/api.js';
export {
  buildFormatOptions,
  describeFormats,
  findOption,
  isMp3TooLong,
  isTooBig,
  pickLowerVideoOption,
} from './background/picker.js';