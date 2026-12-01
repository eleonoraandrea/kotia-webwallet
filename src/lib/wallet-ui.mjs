import { bytesToHex } from '@noble/hashes/utils.js';
import { renderSVG } from 'uqr';
import { cashAddress, formatAmount, legacyAddress, parseAddress, parseAmount, planPayment, signPayment } from './kotia.mjs';
import { createSeed, exportBackup, restoreBackup, restoreSeed } from './recovery.mjs';
import { languages, translate, WalletError } from './locales.mjs';

const $ = id => document.getElementById(id);
let lang = navigator.languages.map(value => value.split('-')[0]).find(value => Object.hasOwn(languages, value)) || 'en';
try {
  const saved = localStorage.getItem('kotia-language');
  if (Object.hasOwn(languages, saved)) lang = saved;
} catch { /* Language persistence is optional. */ }
let theme = 'light';
try {
  const saved = localStorage.getItem('kotia-theme');
  theme = saved === 'light' || saved === 'dark'
    ? saved
    : (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
} catch { theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'; }
let wallet;
let candidate;
let draft;
let busy = false;
let refreshId = 0;
let status;
let snapshot;
let notice;
const t = (key, values) => translate(lang, key, values);
const number = value => new Intl.NumberFormat(lang).format(value);
const amountText = amount => formatAmount(amount, lang === 'en' ? '.' : ',');

async function api(path, body) {
  const response = await fetch(`/api/${path}`, body === undefined ? { cache: 'no-store' } : {
    method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).catch(() => null);
  if (!response) throw new WalletError('unavailable');
  const data = await response.json().catch(() => ({}));
  if (response.ok) return data;
  if (typeof data.error === 'string' && Object.hasOwn(languages.en, data.error)) throw new WalletError(data.error);
  throw new WalletError('unavailable');
}

const errorKeys = new Set(['unavailable', 'offline', 'rejected', 'invalid', 'rate', 'invalidSeed', 'invalidJson', 'invalidBackup', 'wrongNetwork', 'wrongAddress', 'fileSize', 'invalidAddress', 'invalidAmount', 'minimum', 'funds', 'stale', 'wait', 'spent']);
const successKeys = new Set(['sent', 'copied']);
function message(key, values) {
  if (key) notice = { key, values };
  const box = $('message');
  const text = key ? t(key, values) : '';
  box.textContent = text;
  box.hidden = !text;
  box.classList.toggle('error', errorKeys.has(key));
  box.classList.toggle('success', successKeys.has(key));
}

function applyTheme() {
  document.documentElement.dataset.theme = theme;
  document.getElementById('theme-color-meta')?.setAttribute('content', theme === 'dark' ? '#151a14' : '#f5f4f0');
  const button = $('theme-toggle');
  const next = theme === 'dark' ? 'light' : 'dark';
  button.textContent = theme === 'dark' ? '☀' : '☾';
  button.title = t(next === 'dark' ? 'themeDark' : 'themeLight');
  button.setAttribute('aria-label', t(next === 'dark' ? 'themeDark' : 'themeLight'));
}

function formatDate(unix) {
  try {
    return new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(unix * 1000));
  } catch {
    return new Date(unix * 1000).toLocaleString();
  }
}

function shortTxid(txid) {
  return `${txid.slice(0, 10)}…${txid.slice(-8)}`;
}

function renderQr(address) {
  const qr = $('qr');
  if (!address) {
    qr.replaceChildren();
    return;
  }
  qr.innerHTML = renderSVG(address, { ecc: 'M', border: 2, pixelSize: 4, whiteColor: '#ffffff', blackColor: '#1d221c' });
  qr.setAttribute('aria-label', t('qrLabel'));
}

function renderActivity(history) {
  const view = $('activity');
  if (!history?.length) {
    view.replaceChildren(Object.assign(document.createElement('div'), { className: 'empty', textContent: t('empty') }));
    return;
  }
  view.replaceChildren(...history.map(tx => {
    const value = BigInt(tx.value);
    const incoming = value >= 0n;
    const row = document.createElement('article');
    row.className = 'tx';
    const icon = document.createElement('div');
    icon.className = `tx-icon${incoming ? '' : ' out'}`;
    icon.textContent = incoming ? '↓' : '↑';
    const body = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'tx-title';
    title.textContent = t(incoming ? 'incoming' : 'outgoing');
    const meta = document.createElement('div');
    meta.className = 'tx-meta';
    const date = document.createElement('span');
    date.textContent = formatDate(tx.time);
    const block = document.createElement('span');
    block.textContent = t('block', { number: number(tx.height) });
    const txid = document.createElement('code');
    txid.textContent = shortTxid(tx.txid);
    txid.title = tx.txid;
    meta.append(date, block, txid);
    body.append(title, meta);
    const amount = document.createElement('div');
    amount.className = `tx-amount ${incoming ? 'in' : 'out'}`;
    amount.textContent = `${incoming ? '+' : ''}${amountText(value)} KOT`;
    row.append(icon, body, amount);
    return row;
  }));
}

function closePayment() {
  draft = null;
  $('payment-form').hidden = false;
  $('payment-form').reset();
  $('confirm-payment').hidden = true;
  $('send-panel').hidden = true;
  const summary = $('payment-summary');
  summary.hidden = true;
  summary.replaceChildren();
}

function renderPayment() {
  const box = $('payment-summary');
  box.hidden = !draft;
  if (!draft) { box.replaceChildren(); return; }
  const rows = [
    [t('amount'), `${amountText(draft.amount)} KOT`],
    [t('fee'), `${amountText(draft.fee)} KOT`],
    [t('total'), `${amountText(draft.amount + draft.fee)} KOT`],
    [t('recipient'), draft.address],
  ];
  box.replaceChildren(...rows.map(([label, value]) => {
    const row = document.createElement('div');
    row.className = 'review-row';
    const l = document.createElement('span');
    l.className = 'review-label';
    l.textContent = label;
    const v = document.createElement('span');
    v.className = 'review-value';
    v.textContent = value;
    row.append(l, v);
    return row;
  }));
}

function renderStatus() {
  const ready = Boolean(status?.enableSend && status.ready && snapshot?.index.ready);
  const node = status?.network ? t(status.network) : '';
  const text = !status?.online
    ? t('offline')
    : status.ready ? `${node} · ${t('peerCount', { peers: number(status.peers) })}`
    : t('sync', { network: node, index: number(snapshot?.index.indexed ?? status.indexed), blocks: number(status.blocks), headers: number(status.headers) });
  $('chain-status').textContent = text;
  $('network-label').textContent = node;
  const langSelect = $('language');
  for (const option of langSelect.options) option.text = languages[option.value];
  langSelect.value = lang;
  $('new-wallet').disabled = !status?.network;
  $('open-send').disabled = !wallet || !ready;
  $('open-send').title = wallet && !ready ? t('wait') : '';
  if (notice && (!status?.online || status.ready)) message();
  $('open-wallet').hidden = Boolean(wallet);
  $('dashboard').hidden = !wallet;
  $('lock').hidden = !wallet;
  $('wallet-nav').hidden = !wallet;
  document.querySelectorAll('[href="#backup"]').forEach(node => { node.hidden = !wallet; });
}

function renderWallet() {
  $('address').textContent = wallet?.address ?? '';
  $('cash-address').textContent = wallet?.cashaddr ?? '';
  renderQr(wallet?.address);
  $('balance').textContent = snapshot ? amountText(BigInt(snapshot.available)) : '—';
  $('immature').textContent = snapshot && BigInt(snapshot.immature) > 0n
    ? t('immature', { amount: amountText(BigInt(snapshot.immature)) }) : '';
  const sendAvail = $('send-available');
  if (sendAvail) sendAvail.textContent = snapshot ? t('sendAvailable', { amount: amountText(BigInt(snapshot.available)) }) : '';
  renderActivity(snapshot?.history);
  renderPayment();
}

function applyLanguage() {
  document.documentElement.lang = lang;
  document.title = t('title');
  document.querySelectorAll('[data-text]').forEach(node => { node.textContent = t(node.dataset.text); });
  document.querySelectorAll('[data-label]').forEach(node => { node.setAttribute('aria-label', t(node.dataset.label)); });
  applyTheme();
  renderStatus();
  renderWallet();
}

async function refresh() {
  if (refreshId === 0) {
    const id = ++refreshId;
    try {
      status = await api('status');
      if (wallet && id === refreshId) snapshot = await api('wallet', { keyHash: bytesToHex(wallet.hash) });
    } catch (error) {
      status = null;
      snapshot = null;
      message(error.code || 'unavailable', error.values);
    } finally {
      if (id === refreshId) refreshId = 0;
    }
    renderStatus();
    renderWallet();
    return;
  }
  if (!wallet) return;
  const id = ++refreshId;
  try {
    const [nextStatus, nextWallet] = await Promise.all([
      api('status'),
      api('wallet', { keyHash: bytesToHex(wallet.hash) }),
    ]);
    if (id !== refreshId) return;
    status = nextStatus;
    snapshot = nextWallet;
  } catch (error) {
    if (id !== refreshId) return;
    status = null;
    snapshot = null;
    message(error.code || 'unavailable', error.values);
  } finally {
    if (id === refreshId) refreshId = 0;
  }
  renderStatus();
  renderWallet();
}

function showWallet(next) {
  wallet?.key.fill(0);
  candidate?.key.fill(0);
  wallet = next;
  candidate = undefined;
  snapshot = undefined;
  notice = undefined;
  closePayment();
  $('open-wallet').hidden = Boolean(next);
  $('new-backup').hidden = true;
  $('dashboard').hidden = !next;
  $('lock').hidden = !next;
  $('wallet-nav').hidden = !next;
  document.querySelectorAll('[href="#backup"]').forEach(node => { node.hidden = !next; });
  message();
  renderStatus();
  renderWallet();
}

async function action(id, event, fn) {
  $(id).addEventListener(event, async e => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    const root = $(id);
    const controls = [root, ...root.querySelectorAll('button, input, select, textarea')].filter(c => 'disabled' in c);
    controls.forEach(c => { c.disabled = true; });
    message();
    try { await fn(e); }
    catch (error) { message(error.code || 'unavailable', error.values); }
    finally {
      busy = false;
      controls.forEach(c => { c.disabled = false; });
      renderStatus();
    }
  });
}

async function openWallet(next) {
  showWallet(next);
  $('lock').focus();
  await refresh();
}

action('new-wallet', 'click', () => {
  candidate = restoreSeed(createSeed(), getNetwork());
  const words = candidate.phrase.split(' ').map(word => {
    const li = document.createElement('li');
    li.textContent = word;
    return li;
  });
  $('new-seed').replaceChildren(...words);
  $('open-wallet').hidden = true;
  $('new-backup').hidden = false;
  $('confirm-backup').focus();
});
action('confirm-backup', 'click', () => openWallet(candidate));
action('cancel-setup', 'click', () => { showWallet(); $('new-wallet').focus(); });
action('seed-form', 'submit', e => {
  const seed = e.target.elements.seed.value;
  e.target.reset();
  return openWallet(restoreSeed(seed, getNetwork()));
});
action('json-form', 'submit', async e => {
  const file = e.target.elements.backup.files[0];
  e.target.reset();
  if (!file || file.size > 16384) throw new WalletError('fileSize');
  await openWallet(restoreBackup(await file.text(), getNetwork()));
});
action('lock', 'click', () => { showWallet(); $('new-wallet').focus(); });

function downloadBackup(source) {
  if (!window.confirm(t('exportConfirm'))) return;
  const href = URL.createObjectURL(new Blob([exportBackup(source)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = href;
  link.download = `kotia-backup-${source.network}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}
action('export-setup', 'click', () => downloadBackup(candidate));
action('export-wallet', 'click', () => downloadBackup(wallet));

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); }
  catch { throw new WalletError('copyError'); }
  message('copied');
}
function copyAction(id, getValue) {
  $(id).addEventListener('click', async () => {
    if (busy) return;
    const btn = $(id);
    const original = btn.textContent;
    try {
      await copyText(getValue());
      btn.textContent = t('copied');
      setTimeout(() => { btn.textContent = t(btn.dataset.text) || original; }, 1500);
    } catch (error) {
      message(error.code || 'unavailable', error.values);
    }
  });
}
copyAction('copy-address', () => wallet.address);
copyAction('copy-cash', () => wallet.cashaddr);

$('cancel-payment').addEventListener('click', () => {
  draft = null;
  $('payment-form').hidden = false;
  $('confirm-payment').hidden = true;
  $('payment-summary').hidden = true;
  $('payment-summary').replaceChildren();
  $('payment-form').elements.address.focus();
});
$('refresh').addEventListener('click', () => { void refresh(); });
$('close-send').addEventListener('click', closePayment);
$('open-send').addEventListener('click', () => {
  if (busy) return;
  closePayment();
  $('send-panel').hidden = false;
  $('send-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  $('payment-form').elements.address.focus();
});

action('max-amount', 'click', async () => {
  const read = await api('wallet', { keyHash: bytesToHex(wallet.hash) });
  if (!read.index.ready || !status?.enableSend) throw new WalletError('wait');
  const rate = BigInt(read.index.feeRate) * 2n;
  const total = read.inputs.reduce((sum, i) => sum + BigInt(i.value), 0n);
  let lo = 0n, hi = total, best = 0n;
  while (lo <= hi) {
    const mid = (lo + hi) / 2n;
    try {
      planPayment(read.inputs, mid, rate, wallet.publicKey.length);
      best = mid;
      lo = mid + 1n;
    } catch {
      hi = mid - 1n;
    }
  }
  if (best <= 0n) throw new WalletError('funds');
  $('payment-form').elements.amount.value = formatAmount(best, '.');
});

$('theme-toggle').addEventListener('click', () => {
  theme = theme === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem('kotia-theme', theme); } catch { /* optional */ }
  applyTheme();
});

$('language').addEventListener('change', e => {
  lang = e.target.value;
  try { localStorage.setItem('kotia-language', lang); } catch { /* optional */ }
  applyLanguage();
});

function getNetwork() {
  return status?.network ?? 'main';
}

action('payment-form', 'submit', async e => {
  const { address, amount: text } = Object.fromEntries(new FormData(e.target));
  let destination, amount;
  try { destination = parseAddress(address, wallet.network); }
  catch { throw new WalletError('invalidAddress'); }
  try { amount = parseAmount(text); }
  catch { throw new WalletError('invalidAmount'); }
  const read = await api('wallet', { keyHash: bytesToHex(wallet.hash) });
  if (!read.index.ready || !status?.enableSend) throw new WalletError('wait');
  let payment;
  try { payment = planPayment(read.inputs, amount, BigInt(read.index.feeRate) * 2n, wallet.publicKey.length); }
  catch (error) {
    if (error.minimum !== undefined) throw new WalletError('minimum', { amount: error.minimum });
    throw new WalletError('funds');
  }
  draft = {
    ...signPayment({ payment, destination, amount, ...wallet, time: Math.floor(Date.now() / 1000) }),
    amount, address: legacyAddress(destination.hash, destination.script, wallet.network), fee: payment.fee,
    expires: Date.now() + 180000,
  };
  renderPayment();
  $('payment-form').hidden = true;
  $('confirm-payment').hidden = false;
  $('confirm-payment').querySelector('button').focus();
});

action('confirm-payment', 'submit', async () => {
  const prepared = draft;
  if (!prepared || prepared.expires < Date.now()) {
    closePayment();
    throw new WalletError('stale');
  }
  const result = await api('broadcast', { hex: prepared.hex, keyHash: bytesToHex(wallet.hash) });
  if (result.txid !== prepared.txid) throw new WalletError('rejected');
  closePayment();
  message('sent', { txid: result.txid });
  await refresh();
});

window.addEventListener('pagehide', () => showWallet());
applyLanguage();
await refresh();
setInterval(() => { if (!document.hidden) void refresh(); }, 12000);
