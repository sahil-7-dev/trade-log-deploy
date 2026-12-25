// ═══════════════════════════════════════════════════════════════════════════
// Landing page (/): theme toggle, phone menu, and two hand-offs to the app —
// a password-reset or sign-up email link that lands here (Supabase falls back
// to the Site URL) goes on to /app, and a signed-in visitor gets a link
// straight into their journal.
// ═══════════════════════════════════════════════════════════════════════════

(function () {
  // Auth email links carry their tokens in the hash: the app handles them
  if (/(^|[#&])(access_token|error_description|type=recovery)=?/.test(location.hash)) {
    location.replace('app.html' + location.search + location.hash);
    return;
  }

  let signedIn = false;
  try { signedIn = !!(localStorage.getItem('sb_token') && localStorage.getItem('sb_user')); } catch (e) { /* storage blocked */ }
  if (signedIn) {
    const signin = document.getElementById('lp-signin');
    if (signin) { signin.textContent = 'Open your journal'; signin.href = 'app.html'; }
  }

  const themeBtn = document.getElementById('lp-theme');
  if (themeBtn) themeBtn.addEventListener('click', () => window.toggleTheme());

  const menuBtn = document.getElementById('lp-menu');
  const nav = document.getElementById('lp-nav');
  if (menuBtn && nav) {
    const setOpen = open => { nav.classList.toggle('open', open); menuBtn.setAttribute('aria-expanded', String(open)); };
    menuBtn.addEventListener('click', () => setOpen(!nav.classList.contains('open')));
    nav.addEventListener('click', e => { if (e.target.closest('a')) setOpen(false); });
  }

  const year = document.getElementById('lp-year');
  if (year) year.textContent = new Date().getFullYear();
})();
