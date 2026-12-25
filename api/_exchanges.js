// ═══════════════════════════════════════════════════════════════════════════
// Exchange registry: every exchange TradeLog can sync, and one call that syncs
// the linked ones. Adding an exchange = one adapter file + one line here (and
// its name in public/js/features/exchange-sync.js).
// An exchange is "linked" when its API key + secret are set in Vercel.
// ═══════════════════════════════════════════════════════════════════════════

const { syncExchange } = require('./_exchange-engine');

const ADAPTERS = [
  require('./_exchange-bybit'),
  require('./_exchange-binance'),
];

function exchangeList() {
  return ADAPTERS.map(a => ({ id: a.id, name: a.name, linked: a.linked() }));
}

// only: ids to sync (default: every linked exchange). One exchange failing
// (bad key, rate limit, outage) never stops the others.
async function syncExchanges(dbFetch, userId, { tzOffsetMinutes = 0, only, lookbackDays } = {}) {
  const targets = ADAPTERS.filter(a => a.linked() && (!only || only.includes(a.id)));
  const exchanges = [];
  for (const a of targets) {
    try {
      const r = await syncExchange(a, dbFetch, userId, { tzOffsetMinutes, lookbackDays });
      exchanges.push({ id: a.id, name: a.name, ok: true, ...r });
    } catch (e) {
      // Never include keys or signatures — the adapters' messages don't.
      console.error(`[exchange-sync] ${a.name} failed:`, e.message);
      exchanges.push({ id: a.id, name: a.name, ok: false, error: e.message, imported: 0, updated: 0 });
    }
  }
  return {
    exchanges,
    imported: exchanges.reduce((n, r) => n + r.imported, 0),
    updated: exchanges.reduce((n, r) => n + r.updated, 0),
  };
}

module.exports = { ADAPTERS, exchangeList, syncExchanges };
