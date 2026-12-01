import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { bytesToHex } from '@noble/hashes/utils.js';
import { renderSVG } from 'uqr';
import { formatAmount, legacyAddress, parseAddress, parseAmount, planPayment, signPayment } from '../lib/kotia.mjs';
import { createSeed, exportBackup, restoreBackup, restoreSeed } from '../lib/recovery.mjs';
import { languages, translate, WalletError } from '../lib/locales.mjs';

const errorKeys = new Set(['unavailable', 'offline', 'rejected', 'invalid', 'rate', 'invalidSeed', 'invalidJson', 'invalidBackup', 'wrongNetwork', 'wrongAddress', 'fileSize', 'invalidAddress', 'invalidAmount', 'minimum', 'funds', 'stale', 'wait', 'spent']);
const successKeys = new Set(['sent', 'copied']);
const fadeUp = {
  initial: { opacity: 0, y: 12 },
  animate: { opacity: 1, y: 0 },
  exit: { opacity: 0, y: -8 },
  transition: { duration: 0.22, ease: 'easeOut' },
};
const stagger = { animate: { transition: { staggerChildren: 0.04 } } };

function getInitialLang() {
  try {
    const saved = localStorage.getItem('kotia-language');
    if (Object.hasOwn(languages, saved)) return saved;
  } catch {}
  return navigator.languages.map(v => v.split('-')[0]).find(v => Object.hasOwn(languages, v)) || 'en';
}
function getInitialTheme() {
  try {
    const saved = localStorage.getItem('kotia-theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {}
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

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

function shortTxid(txid) { return `${txid.slice(0, 10)}…${txid.slice(-8)}`; }

export default function WalletApp() {
  const [lang, setLang] = useState(getInitialLang);
  const [theme, setTheme] = useState(getInitialTheme);
  const [status, setStatus] = useState(null);
  const [wallet, setWallet] = useState(null);
  const [snapshot, setSnapshot] = useState(null);
  const [candidate, setCandidate] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const [draft, setDraft] = useState(null);
  const [copied, setCopied] = useState('');
  const refreshId = useRef(0);
  const walletRef = useRef(null);
  const candidateRef = useRef(null);
  walletRef.current = wallet;
  candidateRef.current = candidate;

  const t = useCallback((key, values) => translate(lang, key, values), [lang]);
  const number = useCallback((value) => new Intl.NumberFormat(lang).format(value), [lang]);
  const amountText = useCallback((amount) => formatAmount(amount, lang === 'en' ? '.' : ','), [lang]);
  const formatDate = useCallback((unix) => {
    try { return new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(unix * 1000)); }
    catch { return new Date(unix * 1000).toLocaleString(); }
  }, [lang]);

  const showMessage = useCallback((key, values) => setNotice(key ? { key, values } : null), []);
  const clearMessage = useCallback(() => setNotice(null), []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.getElementById('theme-color-meta')?.setAttribute('content', theme === 'dark' ? '#151a14' : '#f5f4f0');
    try { localStorage.setItem('kotia-theme', theme); } catch {}
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = lang;
    document.title = t('title');
    try { localStorage.setItem('kotia-language', lang); } catch {}
  }, [lang, t]);

  const wipe = useCallback((w) => { w?.key?.fill(0); }, []);
  const closePayment = useCallback(() => { setDraft(null); setSendOpen(false); }, []);

  const refresh = useCallback(async () => {
    const id = ++refreshId.current;
    try {
      const nextStatus = await api('status');
      let nextSnapshot = null;
      const w = walletRef.current;
      if (w) nextSnapshot = await api('wallet', { keyHash: bytesToHex(w.hash) });
      if (id !== refreshId.current) return;
      setStatus(nextStatus);
      if (w) setSnapshot(nextSnapshot);
    } catch (error) {
      if (id !== refreshId.current) return;
      setStatus(null);
      setSnapshot(null);
      showMessage(error.code || 'unavailable', error.values);
    } finally {
      if (id === refreshId.current) refreshId.current = 0;
    }
  }, [showMessage]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 12000);
    return () => clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    const onHide = () => {
      wipe(walletRef.current);
      wipe(candidateRef.current);
      setWallet(null); setCandidate(null); setSnapshot(null); setDraft(null); setSendOpen(false);
    };
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, [wipe]);

  const run = useCallback(async (fn) => {
    if (busy) return;
    setBusy(true);
    clearMessage();
    try { await fn(); }
    catch (error) { showMessage(error.code || 'unavailable', error.values); }
    finally { setBusy(false); }
  }, [busy, clearMessage, showMessage]);

  const openWallet = useCallback(async (next) => {
    wipe(walletRef.current);
    wipe(candidateRef.current);
    setWallet(next);
    setCandidate(null);
    setSnapshot(null);
    setDraft(null);
    setSendOpen(false);
    clearMessage();
    refreshId.current = 0;
    await refresh();
  }, [wipe, clearMessage, refresh]);

  const lockWallet = useCallback(() => {
    wipe(walletRef.current);
    wipe(candidateRef.current);
    setWallet(null); setCandidate(null); setSnapshot(null); setDraft(null); setSendOpen(false);
    clearMessage();
  }, [wipe, clearMessage]);

  const network = status?.network ?? 'main';
  const ready = Boolean(status?.enableSend && status?.ready && snapshot?.index?.ready);
  const qrSvg = useMemo(() => wallet?.address ? renderSVG(wallet.address, { ecc: 'M', border: 2, pixelSize: 4, whiteColor: '#ffffff', blackColor: '#1d221c' }) : '', [wallet?.address]);

  const copy = useCallback(async (text, key) => {
    try { await navigator.clipboard.writeText(text); }
    catch { showMessage('copyError'); return; }
    setCopied(key);
    showMessage('copied');
    setTimeout(() => setCopied(c => c === key ? '' : c), 1500);
  }, [showMessage]);

  const doCreate = () => run(async () => setCandidate(restoreSeed(createSeed(), network)));
  const doConfirmBackup = () => run(async () => { if (candidate) await openWallet(candidate); });
  const doRestoreSeed = (e) => run(async () => { const seed = e.target.elements.seed.value; e.target.reset(); await openWallet(restoreSeed(seed, network)); });
  const doRestoreJson = (e) => run(async () => {
    const file = e.target.elements.backup.files[0]; e.target.reset();
    if (!file || file.size > 16384) throw new WalletError('fileSize');
    await openWallet(restoreBackup(await file.text(), network));
  });
  const doExport = (source) => { if (window.confirm(t('exportConfirm'))) { const href = URL.createObjectURL(new Blob([exportBackup(source)], { type: 'application/json' })); const a = document.createElement('a'); a.href = href; a.download = `kotia-backup-${source.network}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(href), 1000); } };

  const doMax = () => run(async () => {
    const read = await api('wallet', { keyHash: bytesToHex(wallet.hash) });
    if (!read.index.ready || !status?.enableSend) throw new WalletError('wait');
    const rate = BigInt(read.index.feeRate) * 2n;
    const total = read.inputs.reduce((s, i) => s + BigInt(i.value), 0n);
    let lo = 0n, hi = total, best = 0n;
    while (lo <= hi) {
      const mid = (lo + hi) / 2n;
      try { planPayment(read.inputs, mid, rate, wallet.publicKey.length); best = mid; lo = mid + 1n; }
      catch { hi = mid - 1n; }
    }
    if (best <= 0n) throw new WalletError('funds');
    const form = document.getElementById('payment-form');
    if (form) form.elements.amount.value = formatAmount(best, '.');
  });

  const doReview = (e) => run(async () => {
    const { address, amount: text } = Object.fromEntries(new FormData(e.target));
    let destination, amount;
    try { destination = parseAddress(address, wallet.network); } catch { throw new WalletError('invalidAddress'); }
    try { amount = parseAmount(text); } catch { throw new WalletError('invalidAmount'); }
    const read = await api('wallet', { keyHash: bytesToHex(wallet.hash) });
    if (!read.index.ready || !status?.enableSend) throw new WalletError('wait');
    let payment;
    try { payment = planPayment(read.inputs, amount, BigInt(read.index.feeRate) * 2n, wallet.publicKey.length); }
    catch (error) { if (error.minimum !== undefined) throw new WalletError('minimum', { amount: String(error.minimum) }); throw new WalletError('funds'); }
    setDraft({
      ...signPayment({ payment, destination, amount, ...wallet, time: Math.floor(Date.now() / 1000) }),
      amount, address: legacyAddress(destination.hash, destination.script, wallet.network), fee: payment.fee,
      expires: Date.now() + 180000,
    });
  });

  const doBroadcast = () => run(async () => {
    if (!draft || draft.expires < Date.now()) { setDraft(null); throw new WalletError('stale'); }
    const result = await api('broadcast', { hex: draft.hex, keyHash: bytesToHex(wallet.hash) });
    if (result.txid !== draft.txid) throw new WalletError('rejected');
    setDraft(null); setSendOpen(false);
    showMessage('sent', { txid: result.txid });
    await refresh();
  });

  const statusText = !status?.online
    ? t('offline')
    : status.ready ? `${t(status.network)} · ${t('peerCount', { peers: number(status.peers) })}`
    : t('sync', { network: t(status.network), index: number(snapshot?.index.indexed ?? status.indexed), blocks: number(status.blocks), headers: number(status.headers) });

  return (
    <div className="shell">
      <aside>
        <div className="brand"><img src="/kotia-logo.webp" width="34" height="34" alt="" /><span className="brand-name">KOTIA</span></div>
        <div className="nav-label">Wallet</div>
        <nav id="wallet-nav" aria-label={t('nav')} hidden={!wallet}>
          <a className="nav-item active" href="#overview"><span className="nav-icon" aria-hidden="true">⌂</span><span className="nav-text">{t('overview')}</span></a>
          <a className="nav-item" href="#activity-section"><span className="nav-icon" aria-hidden="true">↔</span><span className="nav-text">{t('activity')}</span></a>
          <a className="nav-item" href="#receive"><span className="nav-icon" aria-hidden="true">↓</span><span className="nav-text">{t('receive')}</span></a>
          <a className="nav-item" href="#backup" hidden={!wallet}><span className="nav-icon" aria-hidden="true">◈</span><span className="nav-text">{t('backup')}</span></a>
        </nav>
        <div className="network">
          <div className="network-title">{t('network')}</div>
          <div className="network-state"><span className="dot"></span><span className="network-copy" id="network-label">{status?.network ? t(status.network) : ''}</span></div>
        </div>
      </aside>
      <main className="main">
        <header>
          <div className="heading-group">
            <img className="mobile-mark" src="/kotia-logo.webp" width="32" height="32" alt="" />
            <div><div className="eyebrow">{t('title')}</div><h1>{t('workspace')}</h1></div>
          </div>
          <div className="profile">
            <button className="theme-toggle" type="button" onClick={() => setTheme(v => v === 'dark' ? 'light' : 'dark')} aria-label={t(theme === 'dark' ? 'themeLight' : 'themeDark')} title={t(theme === 'dark' ? 'themeLight' : 'themeDark')}>
              {theme === 'dark' ? '☀' : '☾'}
            </button>
            {wallet && <button className="text-button" type="button" onClick={lockWallet}>{t('lock')}</button>}
            <label className="language-control"><span>{t('language')}</span>
              <select value={lang} onChange={e => setLang(e.target.value)}>{Object.entries(languages).map(([code, label]) => <option key={code} value={code} lang={code}>{label}</option>)}</select>
            </label>
          </div>
        </header>

        <div className="notice" role="status"><span className="notice-mark">ⓘ</span><div>{statusText}</div></div>
        <AnimatePresence>{notice && (
          <motion.p key={notice.key + String(notice.values?.txid || '')} className={`status ${errorKeys.has(notice.key) ? 'error' : ''} ${successKeys.has(notice.key) ? 'success' : ''}`} role="status" initial={{opacity:0,y:-8}} animate={{opacity:1,y:0}} exit={{opacity:0,y:-8}}>{t(notice.key, notice.values)}</motion.p>
        )}</AnimatePresence>

        <AnimatePresence mode="wait">
          {!wallet && !candidate && (
            <motion.section key="open" className="form-panel" {...fadeUp}>
              <div className="onboarding-heading">
                <div><h2>{t('open')}</h2><p>{t('intro')}</p></div>
                <img src="/kotia-logo.webp" width="98" height="98" alt="Kotia" />
              </div>
              <motion.button className="button primary" type="button" disabled={!status?.network || busy} onClick={doCreate} whileHover={{scale:1.01}} whileTap={{scale:.98}}>{t('newWallet')}</motion.button>
              <form className="restore-form" onSubmit={e => { e.preventDefault(); doRestoreSeed(e); }} autoComplete="off" noValidate>
                <label><span>{t('seedLabel')}</span><textarea name="seed" rows="2" required maxLength="400" autoCapitalize="off" spellCheck="false"></textarea></label>
                <button className="button ghost" type="submit" disabled={busy}>{t('restore')}</button>
              </form>
              <form className="restore-form" onSubmit={e => { e.preventDefault(); doRestoreJson(e); }} noValidate>
                <label><span>{t('chooseFile')}</span><input name="backup" type="file" accept=".json,application/json" required /></label>
                <button className="button ghost" type="submit" disabled={busy}>{t('restoreJson')}</button>
              </form>
            </motion.section>
          )}

          {!wallet && candidate && (
            <motion.section key="backup-new" className="form-panel" {...fadeUp}>
              <h2>{t('seedHeading')}</h2>
              <p>{t('seedWarning')}</p>
              <motion.ol className="secret" variants={stagger} initial="initial" animate="animate">
                {candidate.phrase.split(' ').map((word, i) => <motion.li key={i} variants={fadeUp}>{word}</motion.li>)}
              </motion.ol>
              <p>{t('backupWarning')}</p>
              <div className="form-actions">
                <button className="button primary" type="button" onClick={doConfirmBackup} disabled={busy}>{t('confirmBackup')}</button>
                <button className="button ghost" type="button" onClick={() => doExport(candidate)}>{t('exportJson')}</button>
                <button className="text-button" type="button" onClick={() => { wipe(candidate); setCandidate(null); }}>{t('cancel')}</button>
              </div>
            </motion.section>
          )}

          {wallet && (
            <motion.div key="dashboard" {...fadeUp}>
              <section className="overview" aria-label={t('overview')} id="overview">
                <motion.div className="balance-panel" layout>
                  <div className="balance-label">{t('available')}</div>
                  <div className="balance-value"><motion.strong key={snapshot?.available ?? 'x'} initial={{opacity:.5, y:6}} animate={{opacity:1, y:0}}>{snapshot ? amountText(BigInt(snapshot.available)) : '—'}</motion.strong><span>KOT</span></div>
                  <div className="balance-sub">{snapshot && BigInt(snapshot.immature) > 0n ? t('immature', { amount: amountText(BigInt(snapshot.immature)) }) : ''}</div>
                  <div className="balance-actions">
                    <motion.button className="button primary" type="button" disabled={!ready || busy} onClick={() => { setDraft(null); setSendOpen(true); }} whileHover={{scale:1.01}} whileTap={{scale:.98}}><span aria-hidden="true">↑</span><span>{t('send')}</span></motion.button>
                    <a className="button ghost" href="#receive"><span aria-hidden="true">↓</span><span>{t('receive')}</span></a>
                  </div>
                </motion.div>

                <motion.div className="quick-panel" id="receive" layout>
                  <div className="receive-grid">
                    <div>
                      <div className="quick-heading">{t('addressHeading')}</div>
                      <div className="quick-copy">{t('addressHelp')}</div>
                      <div className="address-block"><div className="address-label">KOTIA</div><div className="address">{wallet.address}</div></div>
                      <div className="address-block"><div className="address-label">{t('cashAddress')}</div><div className="address secondary">{wallet.cashaddr}</div></div>
                    </div>
                    <motion.div className="qr" aria-label={t('qrLabel')} initial={{opacity:0, scale:.96}} animate={{opacity:1, scale:1}} dangerouslySetInnerHTML={{ __html: qrSvg }} />
                  </div>
                  <div className="quick-actions">
                    <button className="text-button" type="button" onClick={() => copy(wallet.address, 'addr')}>{copied === 'addr' ? t('copied') : t('copy')}</button>
                    <button className="text-button" type="button" onClick={() => copy(wallet.cashaddr, 'cash')}>{copied === 'cash' ? t('copied') : t('copyCash')}</button>
                  </div>
                </motion.div>
              </section>

              <AnimatePresence>{sendOpen && (
                <motion.section className="form-panel security-form" id="send-panel" {...fadeUp}>
                  <div className="section-head"><h2>{t('sendHeading')}</h2><div className="send-available">{snapshot ? t('sendAvailable', { amount: amountText(BigInt(snapshot.available)) }) : ''}</div></div>
                  {!draft ? (
                    <form id="payment-form" onSubmit={e => { e.preventDefault(); doReview(e); }} autoComplete="off" noValidate>
                      <label><span>{t('recipient')}</span><input name="address" required maxLength="74" spellCheck="false" autoCapitalize="off" placeholder="K..." /></label>
                      <label><span>{t('amount')}</span><div className="amount-row"><input name="amount" required inputMode="decimal" maxLength="21" placeholder="0.00" /><button className="button ghost max-btn" type="button" disabled={busy} onClick={doMax}>{t('max')}</button></div></label>
                      <div className="form-actions"><button className="button primary" type="submit" disabled={busy}>{t('review')}</button><button className="button ghost" type="button" onClick={closePayment}>{t('cancel')}</button></div>
                    </form>
                  ) : (
                    <motion.form onSubmit={e => { e.preventDefault(); doBroadcast(); }} initial={{opacity:0}} animate={{opacity:1}}>
                      <div className="review-card">
                        {[ [t('amount'), `${amountText(draft.amount)} KOT`], [t('fee'), `${amountText(draft.fee)} KOT`], [t('total'), `${amountText(draft.amount + draft.fee)} KOT`], [t('recipient'), draft.address] ].map(([label, value]) => (
                          <div className="review-row" key={label}><span className="review-label">{label}</span><span className="review-value">{value}</span></div>
                        ))}
                      </div>
                      <div className="form-actions"><button className="button primary" type="submit" disabled={busy}>{t('confirmSend')}</button><button className="button ghost" type="button" onClick={() => setDraft(null)}>{t('cancel')}</button></div>
                    </motion.form>
                  )}
                </motion.section>
              )}</AnimatePresence>

              <section id="activity-section">
                <div className="section-head"><h2>{t('history')}</h2><button className="text-button" type="button" onClick={() => void refresh()}>{t('refresh')}</button></div>
                <div className="activity">
                  {!snapshot?.history?.length ? (
                    <div className="empty">{t('empty')}</div>
                  ) : (
                    <motion.div variants={stagger} initial="initial" animate="animate">
                      {snapshot.history.map(tx => {
                        const value = BigInt(tx.value);
                        const incoming = value >= 0n;
                        return (
                          <motion.article className="tx" key={`${tx.txid}-${tx.height}`} variants={fadeUp} layout>
                            <div className={`tx-icon${incoming ? '' : ' out'}`}>{incoming ? '↓' : '↑'}</div>
                            <div>
                              <div className="tx-title">{t(incoming ? 'incoming' : 'outgoing')}</div>
                              <div className="tx-meta"><span>{formatDate(tx.time)}</span><span>{t('block', { number: number(tx.height) })}</span><code title={tx.txid}>{shortTxid(tx.txid)}</code></div>
                            </div>
                            <div className={`tx-amount ${incoming ? 'in' : 'out'}`}>{`${incoming ? '+' : ''}${amountText(value)} KOT`}</div>
                          </motion.article>
                        );
                      })}
                    </motion.div>
                  )}
                </div>
              </section>

              <section className="form-panel security-form" id="backup">
                <h2>{t('manage')}</h2>
                <p>{t('backupWarning')}</p>
                <button className="button ghost" type="button" onClick={() => doExport(wallet)}>{t('exportJson')}</button>
              </section>
            </motion.div>
          )}
        </AnimatePresence>
        <p className="footer">{t('footer')}</p>
      </main>
    </div>
  );
}
