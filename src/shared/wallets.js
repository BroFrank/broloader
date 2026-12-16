// Кошельки для донат-экрана popup. Единственный источник адресов:
// из него же генерируются QR (tools/make-qr.mjs) и проверяются тестами.
// Адреса не менять (TASKS.md §1.4) и не логировать.
export const WALLETS = Object.freeze([
  Object.freeze({
    id: 'solana',
    name: 'Solana',
    ticker: 'SOL',
    address: 'HZAvWSQXwHQLEh617MgKN5YwpJ5s4PR5ZEFVtPqQo5Z6',
    qr: 'qr/solana.svg',
  }),
  Object.freeze({
    id: 'bitcoin',
    name: 'Bitcoin',
    ticker: 'BTC',
    address: 'bc1qrjpr9ve7sutyfstfrg3he40957gg23c7xfxcq9',
    qr: 'qr/bitcoin.svg',
  }),
  Object.freeze({
    id: 'ethereum',
    name: 'Ethereum',
    ticker: 'ETH',
    address: '0x56be221a3EDe7d50777e884798A32493C64Beb93',
    qr: 'qr/ethereum.svg',
  }),
]);