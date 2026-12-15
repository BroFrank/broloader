// Донат-экран popup: список кошельков, копирование адреса и QR.
// Второй экран внутри popup (не новое окно): заменяет основной контент,
// «Назад» возвращает на него и ставит фокус на кнопку доната.
// Разметка строится через createElement/textContent — innerHTML запрещён
// (правило действует и в popup). Адреса кошельков не логируем (TASKS.md §5).
import { getMessage } from '../shared/i18n.js';
import { WALLETS } from '../shared/wallets.js';

// Сколько держится статус «Скопировано»: 2–3 с по контракту задачи.
const COPIED_STATUS_MS = 2500;

function translate(key, substitutions) {
  return getMessage(key, substitutions) || key;
}

// Адрес длиннее ширины popup, поэтому показываем усечённый; полный адрес
// живёт в title и уходит в буфер обмена.
export function shortenAddress(address) {
  const value = String(address ?? '');
  return value.length <= 20 ? value : `${value.slice(0, 10)}…${value.slice(-8)}`;
}

function el(tag, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

/**
 * Монтирует донат-экран. Возвращает { open, close, renderWallets } —
 * renderWallets вызывается при смене языка popup.
 * @param {{
 *   main: HTMLElement | null, screen: HTMLElement | null,
 *   list: HTMLElement | null, status: HTMLElement | null,
 *   donateButton: HTMLElement | null, backButton: HTMLElement | null,
 * }} elements
 */
export function mountDonateScreen(elements) {
  const { main, screen, list, status, donateButton, backButton } = elements;

  // Открытые QR переживают перерисовку при смене языка, но одновременно
  // открыт максимум один.
  const openQrIds = new Set();
  const qrRows = new Map(); // wallet.id -> { toggle, box }
  let statusTimer = 0;

  function setStatus(text, tone) {
    if (!status) return;
    status.textContent = text;
    if (tone) status.dataset.tone = tone;
    else delete status.dataset.tone;
  }

  function clearStatus() {
    if (statusTimer) {
      clearTimeout(statusTimer);
      statusTimer = 0;
    }
    setStatus('', undefined);
  }

  function showCopied() {
    setStatus(translate('popupCopied'), 'ok');
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      statusTimer = 0;
      setStatus('', undefined);
    }, COPIED_STATUS_MS);
  }

  async function copyAddress(address) {
    try {
      await navigator.clipboard.writeText(address);
      showCopied();
    } catch {
      // Отказ буфера (фокус/права) — понятный статус, адрес остаётся в title.
      setStatus(translate('popupCopyFail'), 'error');
    }
  }

  function setQrLabel(toggle, visible) {
    toggle.dataset.i18n = visible ? 'popupHideQr' : 'popupShowQr';
    toggle.textContent = translate(visible ? 'popupHideQr' : 'popupShowQr');
  }

  function toggleQr(id) {
    const willOpen = !openQrIds.has(id);
    for (const row of qrRows.values()) {
      const visible = willOpen && row.id === id;
      row.box.hidden = !visible;
      setQrLabel(row.toggle, visible);
    }
    if (willOpen) openQrIds.add(id);
    else openQrIds.delete(id);
  }

  function walletRow(wallet) {
    const item = el('li', 'popup__wallet');

    const head = el('div', 'popup__wallet-head');
    const name = el('span', 'popup__wallet-name');
    name.textContent = wallet.name;
    const ticker = el('span', 'popup__wallet-ticker');
    ticker.textContent = wallet.ticker;
    name.appendChild(ticker);

    const actions = el('span', 'popup__wallet-actions');
    const copy = el('button', 'popup__button');
    copy.type = 'button';
    copy.className = 'popup__button popup__button--small';
    copy.dataset.i18n = 'popupCopyAddress';
    copy.textContent = translate('popupCopyAddress');
    copy.addEventListener('click', () => {
      void copyAddress(wallet.address);
    });

    const qrToggle = el('button', 'popup__button');
    qrToggle.type = 'button';
    qrToggle.className = 'popup__button popup__button--small';
    setQrLabel(qrToggle, openQrIds.has(wallet.id));
    qrToggle.addEventListener('click', () => toggleQr(wallet.id));

    actions.append(copy, qrToggle);
    head.append(name, actions);

    const address = el('code', 'popup__wallet-address');
    address.textContent = shortenAddress(wallet.address);
    address.title = wallet.address;

    const box = el('div', 'popup__wallet-qr');
    box.hidden = !openQrIds.has(wallet.id);
    const img = document.createElement('img');
    // QR — локальный SVG из пакета (assets/qr), никаких внешних сервисов.
    img.src = wallet.qr;
    img.width = 160;
    img.height = 160;
    img.alt = translate('popupQrAlt', [wallet.name]);
    box.appendChild(img);

    qrRows.set(wallet.id, { id: wallet.id, toggle: qrToggle, box });
    item.append(head, address, box);
    return item;
  }

  function renderWallets() {
    if (!list) return;
    list.replaceChildren();
    for (const wallet of WALLETS) list.appendChild(walletRow(wallet));
  }

  function open() {
    if (!main || !screen) return;
    main.hidden = true;
    screen.hidden = false;
    backButton?.focus();
  }

  function close() {
    if (!main || !screen) return;
    screen.hidden = true;
    main.hidden = false;
    clearStatus();
    donateButton?.focus();
  }

  donateButton?.addEventListener('click', open);
  backButton?.addEventListener('click', close);
  // Esc на донат-экране возвращает на основной (клик вне popup закрывает
  // сам браузер, ломать здесь нечего).
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && screen && !screen.hidden) close();
  });

  renderWallets();

  return { open, close, renderWallets };
}