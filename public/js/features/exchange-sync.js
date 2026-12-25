// ═══════════════════════════════════════════════════════════════════════════
// Exchange sync (Bybit, Binance): the Sync button (calls api/exchange-sync),
// auto-sync while the app is open, and the Settings → Exchanges list.
// Synced trades' P&L reaches the trading balance through the history.
// ═══════════════════════════════════════════════════════════════════════════

// Per-exchange choices, saved in PREFS.exchanges: { binance: { sync } }.
//   sync — include it when syncing (default on)
function exchangePref(id, key) {
  const p = (PREFS.exchanges || {})[id] || {};
  return p[key] !== false;
}

let exchangeSyncInFlight = false;
let lastSync = null;
let lastSyncResults = {};   // exchange id → { ok, imported, updated, error, at }
let linkedExchanges = null; // [{ id, name, linked }] from the server; null = not known (yet)

async function exchangeRequest(method, body) {
  const token = userToken || localStorage.getItem('sb_token') || '';
  return fetch('/api/exchange-sync', {
    method,
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
}

// Which exchanges have API keys on the server (for Settings). Quietly stays
// unknown where there's no server function (local static dev) or no access.
async function fetchLinkedExchanges() {
  if (isDemoMode || !currentUser) return;
  try {
    const res = await exchangeRequest('GET');
    if (!res.ok) return;
    const data = await res.json();
    if (Array.isArray(data.exchanges)) { linkedExchanges = data.exchanges; renderExchangeStatus(); }
  } catch (e) { log.warn('[exchanges] status check failed:', e.message); }
}

// silent: auto-sync mode — no toasts unless something new came in, and no
// button spinner. lookbackDays: how far back to read (Binance; default 7).
// Returns 'ok' | 'unavailable' (no sync endpoint / no keys / nothing switched
// on — auto-sync stops trying) | 'error' | 'busy'.
async function syncExchanges({ silent = false, isRetry = false, lookbackDays } = {}) {
  if (isDemoMode) { if (!silent) demoGuard(); return 'unavailable'; }
  if (exchangeSyncInFlight && !isRetry) return 'busy';
  const only = EXCHANGES.filter(x => exchangePref(x.id, 'sync')).map(x => x.id);
  if (!only.length) {
    if (!silent) toast('Every exchange is switched off in Settings → Exchanges', 'err');
    return 'unavailable';
  }
  exchangeSyncInFlight = true;
  const buttons = silent ? [] : [...document.querySelectorAll('[data-action="sync-exchanges"], [data-action="sync-history"]')];
  const labels = buttons.map(b => b.innerHTML); // icon + text
  buttons.forEach(b => { b.disabled = true; if (b.dataset.action === 'sync-exchanges' || lookbackDays) b.textContent = 'Syncing…'; });
  let outcome = 'ok';

  try {
    // Minutes east of UTC (IST = 330), so synced trades are dated by the
    // user's own calendar day rather than UTC's.
    const res = await exchangeRequest('POST', { tzOffsetMinutes: -new Date().getTimezoneOffset(), exchanges: only, lookbackDays });

    // A session token that happened to be stale refreshes and retries once,
    // like every other Supabase-backed request (sbRequest).
    if (res.status === 401 && !isRetry) {
      log.warn('[syncExchanges] Got 401, attempting token refresh...');
      const refreshed = await forceRefreshToken();
      if (refreshed) return await syncExchanges({ silent, isRetry: true, lookbackDays });
      throw new Error('Session expired — please sign in again');
    }
    // No serverless function here at all (e.g. `npm run dev`, which only
    // serves static files) — nothing to retry.
    if (res.status === 404) {
      outcome = 'unavailable';
      throw new Error('Exchange sync isn\'t available here (run with `npx vercel dev` locally)');
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // not set up on the server, or this login isn't the keys' owner
      if (res.status === 403 || /not configured/i.test(data.error || '')) outcome = 'unavailable';
      throw new Error(data.error || 'Sync failed');
    }
    lastSync = new Date();
    for (const r of data.exchanges || []) lastSyncResults[r.id] = { ...r, at: lastSync };
    updateLastSyncLabel();
    renderExchangeStatus();

    const parts = [];
    if (data.imported > 0) parts.push(`${data.imported} imported`);
    if (data.updated > 0) parts.push(`${data.updated} updated`);
    const failed = (data.exchanges || []).filter(r => !r.ok);
    if (parts.length) toast(`${silent ? 'Auto-sync' : 'Synced'} ✓ ${parts.join(', ')}`);
    else if (!silent && !failed.length) toast('Already up to date — nothing new');
    if (failed.length) {
      const msg = failed.map(r => `${r.name}: ${r.error}`).join(' · ');
      if (!silent) toast(msg, 'err'); else log.warn('[syncExchanges] auto-sync:', msg);
      if (failed.length === (data.exchanges || []).length) outcome = 'error';
    }
    if (data.imported > 0 || data.updated > 0) {
      // The server writes synced trades directly. The balance is worked out
      // from the trades, so reloading them is all it takes. (An older
      // database still stores it: keep this device's offset so the synced
      // P&L moves the stored balance, then save it.)
      await loadAllData({ keepOffsets: true });
      if (!LEDGER_READY) { await persistBalances(); renderAll(); }
    }
  } catch (e) {
    if (outcome === 'ok') outcome = 'error';
    if (!silent) toast(e.message, 'err');
    else log.warn('[syncExchanges] auto-sync failed:', e.message);
  } finally {
    exchangeSyncInFlight = false;
    buttons.forEach((b, i) => { b.innerHTML = labels[i]; b.disabled = false; });
  }
  return outcome;
}

function updateLastSyncLabel() {
  const el = document.getElementById('last-sync-label');
  if (!el) return;
  el.textContent = lastSync
    ? `synced ${lastSync.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    : '';
}

// ─── SETTINGS → EXCHANGES ────────────────────────────────────────────────────
// The rows (with their checkboxes) are built when the form fills; the status
// bits refresh on their own, so a sync never wipes an unsaved tick.
function renderExchangeList() {
  const el = document.getElementById('set-exchanges');
  if (!el) return;
  el.innerHTML = EXCHANGES.map(x => `<div class="exchange-row">
      <div class="exchange-head"><strong>${esc(x.name)}</strong> <span id="set-ex-${x.id}-badge"></span>
        <span class="chart-meta" id="set-ex-${x.id}-last"></span></div>
      <div class="exchange-opts">
        <label class="checkbox-row"><input type="checkbox" id="set-ex-${x.id}-sync"${exchangePref(x.id, 'sync') ? ' checked' : ''}> Sync trades</label>
      </div>
      <div class="chart-meta" id="set-ex-${x.id}-hint"></div>
    </div>`).join('');
  renderExchangeStatus();
}

function renderExchangeStatus() {
  for (const x of EXCHANGES) {
    const info = linkedExchanges && linkedExchanges.find(e => e.id === x.id);
    const linked = info ? info.linked : null; // null = unknown
    setHtml(`set-ex-${x.id}-badge`, isDemoMode ? '<span class="badge badge-breakeven">Demo</span>'
      : linked === true ? '<span class="badge badge-win">Linked</span>'
      : linked === false ? '<span class="badge badge-open">Not linked</span>' : '');
    setHtml(`set-ex-${x.id}-hint`, linked === false
      ? `Add <code>${x.id.toUpperCase()}_API_KEY</code> and <code>${x.id.toUpperCase()}_API_SECRET</code> in Vercel, then redeploy.` : '');
    const r = lastSyncResults[x.id];
    setText(`set-ex-${x.id}-last`, !r ? ''
      : r.ok ? `last sync ${r.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}: ${r.imported} imported, ${r.updated} updated`
      : `last sync failed: ${r.error}`);
  }
}

// Ticks are saved with the rest of Settings
EXCHANGES.forEach(x => { CHANGE_HANDLERS[`set-ex-${x.id}-sync`] = () => { settingsDirty = true; }; });

function exchangePrefsFromForm() {
  const out = {};
  for (const x of EXCHANGES) {
    const sync = document.getElementById(`set-ex-${x.id}-sync`);
    out[x.id] = { sync: sync ? sync.checked : exchangePref(x.id, 'sync') };
  }
  return out;
}

ACTIONS['sync-exchanges'] = () => syncExchanges();
// Binance keeps 3 months of fills; read them all once (e.g. after linking it)
ACTIONS['sync-history'] = () => syncExchanges({ lookbackDays: 90 });

// ─── AUTO-SYNC ───────────────────────────────────────────────────────────────
// Syncs on open, when the tab comes back into view (if >1 min since the last
// sync) and every 3 minutes while it's visible — near real-time without a
// server running all the time. Turn off in Settings. Stops for the session
// if the sync endpoint or exchange keys aren't available.
const AUTO_SYNC_EVERY_MS = 3 * 60 * 1000;
let autoSyncTimer = null;
let autoSyncUnavailable = false;
let lastAutoSyncAttempt = 0;

function autoSyncWanted() {
  return !isDemoMode && !!currentUser && PREFS.autoSync !== false && !autoSyncUnavailable;
}

async function autoSyncTick() {
  if (!autoSyncWanted() || document.visibilityState !== 'visible') return;
  if (Date.now() - lastAutoSyncAttempt < 60 * 1000) return;
  lastAutoSyncAttempt = Date.now();
  const outcome = await syncExchanges({ silent: true });
  if (outcome === 'unavailable') {
    autoSyncUnavailable = true;
    stopAutoSync();
    log.warn('[auto-sync] exchange sync not available here — auto-sync off for this session');
  }
}

function startAutoSync() {
  if (!autoSyncWanted() || autoSyncTimer) return; // already running (loadAllData re-calls this)
  autoSyncTimer = setInterval(autoSyncTick, AUTO_SYNC_EVERY_MS);
  autoSyncTick();
}

function stopAutoSync() {
  if (autoSyncTimer) clearInterval(autoSyncTimer);
  autoSyncTimer = null;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') autoSyncTick();
});

RENDER_HOOKS.push(() => updateLastSyncLabel());
