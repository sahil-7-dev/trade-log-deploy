// ═══════════════════════════════════════════════════════════════════════════
// Router: page registry, sidebar navigation, HTML partial loading, URL
// routing and lazy rendering.
//
// Adding a page = public/pages/<id>.html + public/js/pages/<id>.js that calls
//   registerPage('<id>', { title, subtitle, icon, section, order, path, render(ctx) })
// The sidebar, routing (/app/<path>), command palette and rendering pick it
// up. icon is a name from the sprite in app.html; path defaults to the id; '' is the app's home (/app).
//
// Only the page on screen renders. renderAll() (after any data change, and
// every price refresh) re-renders the visible page and marks the rest stale;
// a stale page re-renders when it's opened. Charts belong to their page.
// ═══════════════════════════════════════════════════════════════════════════

const PAGES = {};
const NAV_SECTIONS = ['Trading', 'Investing', 'Money', 'Tools'];
// Modal markup, one file per modal under public/partials/modals/
const MODAL_PARTIALS = ['trade', 'close-trade', 'trade-detail', 'calculator', 'invest', 'close-position',
  'funds', 'profile', 'import', 'report', 'shortcuts'];

let activePage = 'dashboard';
const stalePages = new Set();
let renderCtx = null;

function registerPage(id, def) {
  PAGES[id] = { id, section: 'Tools', order: 99, nav: true, path: id, render: () => {}, ...def };
}

// ─── URLs ────────────────────────────────────────────────────────────────────
// Every page has a real address (/app/trades, /app/net-worth) — the server
// sends every /app/* URL to app.html (vercel.json rewrites, public/serve.json).
// A plain static server (VS Code Live Server, python -m http.server) only
// knows /app.html, so there the pages fall back to #/<id> in the hash.
const APP_BASE = '/app';
const PATH_ROUTING = location.protocol !== 'file:' && !/\.html$/.test(location.pathname);

function pageUrl(id) {
  const page = PAGES[id];
  if (!page) return PATH_ROUTING ? APP_BASE : '#/dashboard';
  if (!PATH_ROUTING) return '#/' + id;
  return page.path ? `${APP_BASE}/${page.path}` : APP_BASE;
}

// The page the address points at, or null. Old #/<id> links still work.
function pageFromUrl() {
  const hashId = (location.hash.match(/^#\/([\w-]+)/) || [])[1];
  if (hashId && PAGES[hashId]) return hashId;
  if (!PATH_ROUTING) return null;
  const path = location.pathname.replace(/\/+$/, '');
  if (path !== APP_BASE && !path.startsWith(APP_BASE + '/')) return null;
  const slug = path.slice(APP_BASE.length + 1);
  return Object.keys(PAGES).find(id => PAGES[id].path === slug) || null;
}

// Back-compat for code that looked titles up directly
const PAGE_TITLES = new Proxy({}, { get: (_, id) => PAGES[id] && PAGES[id].title });

// ─── Partials ────────────────────────────────────────────────────────────────
async function loadPartials() {
  const get = async (url) => {
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    return res.text();
  };
  const pageIds = Object.keys(PAGES);
  // Vercel's cleanUrls and \`npx serve\` serve "pages/x" directly (and redirect
  // "x.html" to it), so the short form saves a redirect per file. Plain static
  // servers — VS Code Live Server, python -m http.server — only know "x.html".
  // One probe decides which form this server understands. Paths are relative,
  // so the app also runs from a sub-folder (Live Server at /public/app.html);
  // at /app/<page> they resolve under /app/, which the server maps back
  // (vercel.json / serve.json rewrites).
  let ext = '';
  try {
    const probe = await fetch(`pages/${pageIds[0]}`, { cache: 'no-cache' });
    // must be the real partial, not a 404 page or an SPA fallback to index.html
    if (!probe.ok || !(await probe.text()).includes(`id="page-${pageIds[0]}"`)) ext = '.html';
  } catch (e) { ext = '.html'; }
  const [pages, modals] = await Promise.all([
    Promise.all(pageIds.map(id => get(`pages/${id}${ext}`))),
    Promise.all(MODAL_PARTIALS.map(m => get(`partials/modals/${m}${ext}`))),
  ]);
  document.getElementById('page-root').innerHTML = pages.join('\n');
  document.getElementById('modal-root').innerHTML = modals.join('\n');
}

// ─── Navigation ──────────────────────────────────────────────────────────────
// One group per section in the sidebar; each item is a real link (so it can be
// opened in a new tab) that the click handler turns into an in-app navigation.
function buildNav() {
  const nav = document.getElementById('nav');
  if (!nav) return;
  const list = Object.values(PAGES).filter(p => p.nav).sort((a, b) => a.order - b.order);
  nav.innerHTML = `<div class="drawer-head"><span class="logo-text">Trade<span>Log</span></span>
      <button class="icon-btn" data-action="toggle-sidebar" aria-label="Close menu">${icon('x')}</button></div>` +
    NAV_SECTIONS.map(section => {
      const items = list.filter(p => p.section === section);
      if (!items.length) return '';
      return `<div class="nav-group" data-section="${esc(section)}">
        <div class="nav-group-title">${esc(section)}</div>
        <div>` + items.map(p => `
          <a class="nav-item" data-action="show-page" data-page="${p.id}" href="${pageUrl(p.id)}" title="${esc(p.subtitle || '')}">
            ${icon(p.icon || 'overview')}
            <span class="nav-label">${esc(p.title)}</span>
            <span class="nav-badge" id="nav-badge-${p.id}" hidden></span>
          </a>`).join('') + `</div></div>`;
    }).join('');
  // Other page links in the shell (logo, phone tab bar), and links to the landing
  // page: the right address for this server
  document.querySelectorAll('a[data-action="show-page"][data-page]').forEach(a => { a.href = pageUrl(a.dataset.page); });
  document.querySelectorAll('a[data-home]').forEach(a => { a.href = PATH_ROUTING ? '/' : 'index.html'; });
}

// Esc closes the drawer
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeSidebar(); });

function setNavBadge(pageId, text) {
  const el = document.getElementById('nav-badge-' + pageId);
  if (!el) return;
  el.hidden = !text;
  el.textContent = text || '';
}

// el: optional nav element (kept for older callers)
// push: add a history entry for the new URL; replace: rewrite the current one
function showPage(id, el, { push = true, replace = false } = {}) {
  if (!PAGES[id] || !document.getElementById('page-' + id)) id = 'dashboard';
  // Free the page we're leaving: its charts are destroyed and it re-renders
  // (cheaply) when opened again — memory stays flat however many pages exist.
  if (activePage !== id) { destroyPageCharts(activePage); stalePages.add(activePage); }
  activePage = id;
  document.querySelectorAll('.page').forEach(p => p.classList.toggle('active', p.id === 'page-' + id));
  document.querySelectorAll('.nav-item[data-page], .tab-item[data-page]').forEach(n => {
    const on = n.dataset.page === id;
    n.classList.toggle('active', on);
    if (on) n.setAttribute('aria-current', 'page'); else n.removeAttribute('aria-current');
  });
  const page = PAGES[id];
  setText('crumb-section', page.section);
  setText('page-title', page.title);
  document.title = `${page.title} · TradeLog`;
  const url = pageUrl(id);
  const here = PATH_ROUTING ? location.pathname : location.hash;
  if (replace) history.replaceState(null, '', url);
  else if (push && here !== url) history.pushState(null, '', url);
  if (stalePages.has(id) && renderCtx) renderPage(id);
  if (page.onShow) page.onShow(renderCtx);
  window.scrollTo(0, 0);
  closeSidebar(); // no-op on desktop; closes the mobile drawer after navigating
}

window.addEventListener('popstate', () => { showPage(pageFromUrl() || 'dashboard', null, { push: false }); });

// Phone / tablet: the navigation slides in as a drawer
function toggleSidebar() {
  const nav = document.getElementById('nav');
  const open = !nav.classList.contains('mobile-open');
  nav.classList.toggle('mobile-open', open);
  document.querySelector('.sidebar-backdrop').classList.toggle('open', open);
  const btn = document.querySelector('.hamburger-btn');
  if (btn) btn.setAttribute('aria-expanded', String(open));
}
function closeSidebar() {
  const nav = document.getElementById('nav');
  if (nav) nav.classList.remove('mobile-open');
  const b = document.querySelector('.sidebar-backdrop');
  if (b) b.classList.remove('open');
  const btn = document.querySelector('.hamburger-btn');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

// ─── CURRENCY ─────────────────────────────────────────────────────────────────
function setCurrency(c, btn) {
  currency = c;
  document.querySelectorAll('[data-action="set-currency"]').forEach(b => b.classList.toggle('active', b.dataset.currency === c));
  renderAll();
}

// ─── RENDERING ───────────────────────────────────────────────────────────────
// ctx: { ranged, stats } — the date-ranged trades and their stats, computed
// once per render and shared by every page.
function renderAll() {
  recomputeBalances(); // balances follow the history (core/balances.js)
  const ranged = tradesInRange();
  renderCtx = { ranged, stats: computeStats(ranged) };
  renderShared(renderCtx);
  Object.keys(PAGES).forEach(id => stalePages.add(id));
  renderPage(activePage);
  RENDER_HOOKS.forEach(fn => {
    try { fn(renderCtx.stats, ranged); } catch (e) { log.error('[renderAll] hook failed:', e); }
  });
}

function renderPage(id) {
  const page = PAGES[id];
  if (!page || !renderCtx) return;
  destroyPageCharts(id);
  renderingPage = id;
  try { page.render(renderCtx); }
  catch (e) { log.error(`[render ${id}]`, e); }
  finally { renderingPage = null; }
  stalePages.delete(id);
}

// Things outside any page: the status strip, nav badges
function renderShared(ctx) {
  // Status strip: total net worth across both accounts, then today's realized
  // P&L, open trades, and the date range's win rate and closed trades
  const nw = computeNetWorth();
  setHtml('sidebar-equity', bv(fmtVal(nw.total)));
  setHtml('sidebar-change', nw.returnPct != null
    ? `${bv(fmt(nw.gains))} · ${nw.returnPct >= 0 ? '+' : ''}${nw.returnPct.toFixed(1)}% return`
    : nw.gains ? bv(fmt(nw.gains)) + ' gains' : 'No data');
  const change = document.getElementById('sidebar-change');
  if (change) change.style.color = nw.gains < 0 ? 'var(--red)' : '';
  const openCount = TRADES.filter(t => t.status === 'Open').length;
  setNavBadge('trades', openCount ? `${openCount} open` : '');
  const today = realizedOn(localToday());
  setHtml('tick-today', `<span class="${today > 0 ? 'green' : today < 0 ? 'red' : ''}">${bv(fmt(today))}</span>`);
  setText('tick-open', String(openCount));
  setText('tick-winrate', ctx.stats.winRate != null ? `${ctx.stats.winRate}%` : '—');
  setText('tick-trades', String(ctx.stats.closed.length));
}
