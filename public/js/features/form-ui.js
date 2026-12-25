// ═══════════════════════════════════════════════════════════════════════════
// Form dialogs (trade / investment): tab-style pickers, the live summary box,
// and folding sections. The tabs drive a hidden <select> with the same id the
// form code always read, so saving works exactly as before.
// syncModalUi(overlay) runs on every openModal() (core/helpers.js), after the
// open function has filled the fields in.
// ═══════════════════════════════════════════════════════════════════════════

// ─── Tab pickers: <div class="seg-tabs" data-for="<select id>"> ──────────────
function syncSegTabs(root) {
  root.querySelectorAll('.seg-tabs[data-for]').forEach(group => {
    const select = document.getElementById(group.dataset.for);
    if (!select) return;
    group.querySelectorAll('[data-value]').forEach(b => {
      const on = b.dataset.value === select.value;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
      b.disabled = select.disabled;
    });
  });
}
ACTIONS['seg-pick'] = el => {
  const group = el.closest('.seg-tabs');
  const select = document.getElementById(group.dataset.for);
  if (!select || select.disabled || select.value === el.dataset.value) return;
  select.value = el.dataset.value;
  select.dispatchEvent(new Event('change', { bubbles: true })); // fee defaults follow the direction
  syncSegTabs(group.parentElement);
  updateFormSummaries();
};

// ─── Live summary box ────────────────────────────────────────────────────────
const fieldNum = id => { const v = parseFloat((document.getElementById(id) || {}).value); return Number.isFinite(v) ? v : null; };
const summaryRow = (label, value, cls = '') => `<div class="sum-row"><span>${label}</span><strong class="${cls}">${value}</strong></div>`;

function tradeSummaryHtml() {
  const entry = fieldNum('t-entry'), size = fieldNum('t-size'), exit = fieldNum('t-exit'), sl = fieldNum('t-sl'), tp = fieldNum('t-tp');
  if (!(entry > 0) || !(size > 0)) return '';
  const long = (document.getElementById('t-dir') || {}).value !== 'Short';
  const move = p => (long ? p - entry : entry - p) / entry * size; // $ gained if price goes to p
  const rows = [summaryRow('Quantity', `${parseFloat((size / entry).toPrecision(6))} units`)];
  const risk = sl > 0 ? -move(sl) : null;
  const reward = tp > 0 ? move(tp) : null;
  if (risk != null) rows.push(summaryRow('Risk at stop', risk > 0 ? fmtMoney(risk) : 'stop is on the wrong side', risk > 0 ? 'red' : 'amber'));
  if (risk > 0 && reward > 0) rows.push(summaryRow('Planned R:R', `1 : ${(reward / risk).toFixed(2)}`));
  if (exit > 0) { const g = move(exit); rows.push(summaryRow('Gross P&L <em>before fees</em>', fmt(g), g > 0 ? 'green' : g < 0 ? 'red' : '')); }
  return rows.join('');
}

function investSummaryHtml() {
  const qty = fieldNum('i-qty'), price = fieldNum('i-price'), cur = fieldNum('i-cur');
  if (!(qty > 0) || !(price > 0)) return '';
  const buying = typeof investModalMode !== 'undefined' && investModalMode === 'buy';
  const rows = [summaryRow(buying ? 'Total spent' : 'Total cost', fmtMoney(qty * price))];
  if (cur > 0) {
    const pnl = (cur - price) * qty;
    rows.push(summaryRow('Value now', fmtMoney(qty * cur)));
    rows.push(summaryRow('P&L', `${fmt(pnl)} (${pnl >= 0 ? '+' : ''}${((cur - price) / price * 100).toFixed(1)}%)`, pnl > 0 ? 'green' : pnl < 0 ? 'red' : ''));
  }
  return rows.join('');
}

function updateFormSummaries() {
  [['t-summary', tradeSummaryHtml], ['i-summary', investSummaryHtml]].forEach(([id, build]) => {
    const el = document.getElementById(id);
    if (!el) return;
    const html = build();
    el.innerHTML = html;
    el.hidden = !html;
  });
}

// ─── Folding sections open by themselves when they hold something ────────────
// Timestamps don't count: synced trades always have them, and "Opened at"
// is filled in with now for a new trade.
function syncFoldSections(root) {
  root.querySelectorAll('details.form-more').forEach(d => {
    d.open = [...d.querySelectorAll('input:not([type="datetime-local"]), select, textarea')].some(f => f.value);
  });
}

function syncModalUi(overlay) {
  if (!overlay || !overlay.querySelector('.form-modal')) return;
  syncSegTabs(overlay);
  syncFoldSections(overlay);
  updateFormSummaries();
}

// After the form's own handlers have run (they can change a picked value too:
// typing a smaller quantity flips "Sell all" to "Sell part")
function onFormEdit(e) {
  const modal = e.target.closest && e.target.closest('.form-modal');
  if (!modal) return;
  setTimeout(() => { syncSegTabs(modal); updateFormSummaries(); }, 0);
}
document.addEventListener('input', onFormEdit);
document.addEventListener('change', onFormEdit);
