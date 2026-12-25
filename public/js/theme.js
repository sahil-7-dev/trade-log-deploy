// ═══════════════════════════════════════════════════════════════════════════
// Theme: light, dark or system, remembered per browser. Loaded in <head> on
// every page (landing + app) BEFORE the stylesheets paint, so the page never
// flashes the wrong theme. Sets <html data-theme="light|dark">; tokens.css
// does the rest. Fires "themechange" on window when it changes.
// ═══════════════════════════════════════════════════════════════════════════

(function () {
  const KEY = 'theme';
  const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function storedMode() {
    try { return localStorage.getItem(KEY) || 'system'; } catch (e) { return 'system'; }
  }
  function resolve(mode) {
    return mode === 'system' ? (media && media.matches ? 'dark' : 'light') : mode;
  }
  function apply(mode) {
    const theme = resolve(mode);
    const root = document.documentElement;
    if (root.dataset.theme === theme) return;
    root.dataset.theme = theme;
    window.dispatchEvent(new CustomEvent('themechange', { detail: { mode, theme } }));
  }

  window.themeMode = storedMode;
  window.setThemeMode = function (mode) {
    if (!['light', 'dark', 'system'].includes(mode)) mode = 'system';
    try { localStorage.setItem(KEY, mode); } catch (e) { /* convenience only */ }
    apply(mode);
  };
  window.toggleTheme = function () {
    window.setThemeMode(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  };

  if (media && media.addEventListener) media.addEventListener('change', () => { if (storedMode() === 'system') apply('system'); });
  apply(storedMode());
})();
