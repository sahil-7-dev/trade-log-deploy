// ═══════════════════════════════════════════════════════════════════════════
// Appearance: the light / dark / system theme controls (status strip button,
// Settings, L shortcut, command palette). The theme itself is applied by
// js/theme.js in <head>; here charts and heat cells are redrawn in the new
// colors when it changes.
// ═══════════════════════════════════════════════════════════════════════════

ACTIONS['toggle-theme'] = () => toggleTheme();
ACTIONS['set-theme'] = el => setThemeMode(el.dataset.mode);

// Settings → Display: highlight the stored choice (light / dark / system)
function syncThemeControls() {
  const mode = themeMode();
  document.querySelectorAll('[data-action="set-theme"]').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
}

// ─── Summary bar (the status strip above the menu): collapsible ─────────────
// Remembered per browser until you open it again. Collapsed, its controls
// (currency, hide balances, theme, account menu) move into the menu bar so
// they stay one click away.
function summaryCollapsed() {
  try { return localStorage.getItem('summary_collapsed') === '1'; } catch (e) { return false; }
}
function applySummaryCollapsed(on) {
  document.body.classList.toggle('summary-collapsed', on);
  const tools = document.getElementById('account-tools');
  const home = document.querySelector('.statusbar-inner');
  const header = document.querySelector('.header-actions');
  if (tools && home && header) {
    if (on && tools.parentElement !== header) header.appendChild(tools);
    if (!on && tools.parentElement !== home) home.appendChild(tools);
  }
  const btn = document.getElementById('summary-toggle');
  if (btn) {
    const label = on ? 'Show the summary bar (B)' : 'Hide the summary bar (B)';
    btn.title = label;
    btn.setAttribute('aria-label', label.replace(' (B)', ''));
    btn.setAttribute('aria-expanded', String(!on));
  }
  const box = document.getElementById('set-summary-collapsed');
  if (box) box.checked = on;
}
function toggleSummaryBar(force) {
  const on = typeof force === 'boolean' ? force : !document.body.classList.contains('summary-collapsed');
  try { localStorage.setItem('summary_collapsed', on ? '1' : '0'); } catch (e) { /* convenience only */ }
  applySummaryCollapsed(on);
}
ACTIONS['toggle-summary'] = () => toggleSummaryBar();
CHANGE_HANDLERS['set-summary-collapsed'] = el => toggleSummaryBar(el.checked);

window.addEventListener('themechange', () => {
  refreshChartPalette();
  applyChartTheme();
  syncThemeControls();
  // Charts are canvas and heat cells carry inline colors: draw them again
  if (typeof renderCtx !== 'undefined' && renderCtx) renderAll();
});
