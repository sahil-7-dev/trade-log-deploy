// ═══════════════════════════════════════════════════════════════════════════
// Binance adapter (USDⓈ-M futures): hands the sync engine the same shape the
// Bybit adapter does (see _exchange-engine.js). Keys: BINANCE_API_KEY /
// BINANCE_API_SECRET — a read-only key is enough for syncing.
//
// Binance has no "closed positions" list like Bybit's closed-P&L, so this
// rebuilds positions from the account's fills (userTrades):
//   - Start from the open position Binance reports NOW and walk the fills
//     backwards to know the position before the first fill fetched; fetch
//     older weeks until every position was flat at the start (or 89 days,
//     the limit of what Binance keeps).
//   - Replay the fills forwards. A fill against the position closes (part
//     of) it; the rest opens or adds. One order's fills at one moment are one
//     close, so a close order that fills slowly is never counted twice.
//   - The entry price of each close comes from Binance's own realizedPnl
//     (gross, before fees): Long pnl = (exit − entry) × qty.
//   - Fees of a close = its own commission + its share of the opening
//     commission + funding paid while the position was open, so a close's
//     net P&L means the same thing as Bybit's closedPnl.
// Commission paid in BNB (the "pay fees with BNB" discount) has no USDT value
// here and counts as $0.
// ═══════════════════════════════════════════════════════════════════════════

const crypto = require('crypto');
const { envKey } = require('./_exchange-engine');

const BINANCE_BASE = 'https://fapi.binance.com';
const DAY = 86400e3;
const CHUNK = 7 * DAY;          // userTrades refuses windows longer than 7 days
const MAX_HISTORY = 89 * DAY;   // fills and income are kept for 3 months
const PAGE = 1000;              // max rows per request
const STABLE = new Set(['USDT', 'USDC', 'BUSD', 'FDUSD']);

async function binanceGet(path, params = {}) {
  const apiKey = envKey('BINANCE_API_KEY');
  const apiSecret = envKey('BINANCE_API_SECRET');
  if (!apiKey || !apiSecret) {
    throw new Error('BINANCE_API_KEY / BINANCE_API_SECRET not configured on the server');
  }
  const query = new URLSearchParams({ ...params, recvWindow: '10000', timestamp: String(Date.now()) }).toString();
  const signature = crypto.createHmac('sha256', apiSecret).update(query).digest('hex');
  const res = await fetch(`${BINANCE_BASE}${path}?${query}&signature=${signature}`, {
    headers: { 'X-MBX-APIKEY': apiKey },
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const why = data && data.msg ? `${data.msg} (code ${data.code})` : `HTTP ${res.status}`;
    throw new Error(`Binance API rejected request: ${why}`);
  }
  return data;
}

// Every row in [start, end], in ≤7-day windows. A full page means the window
// may hold more rows than one request returns, so it is split in half until
// nothing can be cut off.
async function fetchRange(fetchPage, start, end) {
  const rows = [];
  for (let s = start; s <= end; s += CHUNK) rows.push(...await fetchSplit(fetchPage, s, Math.min(s + CHUNK - 1, end)));
  return rows;
}
async function fetchSplit(fetchPage, s, e) {
  const rows = await fetchPage(s, e) || [];
  if (rows.length < PAGE || e - s < 60e3) return rows;
  const mid = Math.floor((s + e) / 2);
  return [...await fetchSplit(fetchPage, s, mid), ...await fetchSplit(fetchPage, mid + 1, e)];
}

const userTrades = symbol => (s, e) => binanceGet('/fapi/v1/userTrades', { symbol, startTime: s, endTime: e, limit: PAGE });
const income = extra => (s, e) => binanceGet('/fapi/v1/income', { ...extra, startTime: s, endTime: e, limit: PAGE });

// Signed position amount: + long, − short. Hedge mode reports LONG and SHORT
// sides separately (normalised here in case a SHORT amount comes unsigned).
function signedAmt(p) {
  const amt = parseFloat(p.positionAmt);
  if (p.positionSide === 'LONG') return Math.abs(amt);
  if (p.positionSide === 'SHORT') return -Math.abs(amt);
  return amt;
}
const signedQty = f => (f.side === 'BUY' ? 1 : -1) * parseFloat(f.qty);
// Float sums of quantities: "zero" within rounding noise of their size
const flat = (v, scale = 1) => Math.abs(v) <= Math.max(1e-9, Math.abs(scale) * 1e-9);

// Position per side (BOTH / LONG / SHORT) just before the first fill, given
// where it is now.
function positionsBefore(fills, nowBySide) {
  const at = new Map(nowBySide);
  for (const f of fills) at.set(f.positionSide, (at.get(f.positionSide) || 0) - signedQty(f));
  return at;
}

async function mapLimit(items, limit, fn) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

// Rebuild one symbol: returns its closes (since windowStart) and, per side,
// when the position still open now was opened.
function replay(symbol, fills, fundings, startBySide, from, windowStart) {
  const state = new Map(); // side → { pos, openedAt, exact, pool, life, scale }
  const fillScale = Math.max(0, ...fills.map(f => Math.abs(signedQty(f))));
  for (const [side, pos] of startBySide) {
    if (!flat(pos, fillScale)) state.set(side, { pos, openedAt: from, exact: false, pool: 0, life: `${side}:before`, scale: Math.max(fillScale, Math.abs(pos)) });
  }
  const get = side => {
    if (!state.has(side)) state.set(side, { pos: 0, openedAt: from, exact: false, pool: 0, life: null, scale: 0 });
    return state.get(side);
  };

  const events = [
    ...fills.map(f => ({ t: f.time, k: 0, id: f.id, f })),
    ...fundings.map(r => ({ t: r.time, k: 1, id: r.tranId, r })),
  ].sort((a, b) => a.t - b.t || a.k - b.k || a.id - b.id);

  const buckets = new Map();
  for (const ev of events) {
    if (ev.r) {
      // Funding is charged per symbol; share it between the sides open now.
      const open = [...state.values()].filter(s => !flat(s.pos, s.scale));
      const total = open.reduce((n, s) => n + Math.abs(s.pos), 0);
      const cost = -parseFloat(ev.r.income); // paid funding is negative income
      for (const s of open) s.pool += cost * Math.abs(s.pos) / total;
      continue;
    }
    const f = ev.f;
    const s = get(f.positionSide);
    const q = signedQty(f), price = parseFloat(f.price);
    const fee = STABLE.has(f.commissionAsset) ? parseFloat(f.commission) : 0;
    s.scale = Math.max(s.scale, Math.abs(q));
    let rest = Math.abs(q);

    if (!flat(s.pos, s.scale) && Math.sign(s.pos) !== Math.sign(q)) {
      const closeQty = Math.min(rest, Math.abs(s.pos));
      const share = closeQty / Math.abs(q);
      const side = s.pos > 0 ? 'Long' : 'Short';
      const pnl = parseFloat(f.realizedPnl) || 0;
      const entry = side === 'Long' ? price - pnl / closeQty : price + pnl / closeQty;
      const poolShare = s.pool * closeQty / Math.abs(s.pos);
      s.pool -= poolShare;

      const key = `${f.positionSide}|${f.orderId}|${f.time}`;
      const b = buckets.get(key) || { id: `${symbol}-${f.orderId}-${f.time}`, symbol, side, idx: f.positionSide,
        closedAt: f.time, qty: 0, entryValue: 0, exitValue: 0, gross: 0, fee: 0, mergeRef: s.life };
      b.qty += closeQty;
      b.entryValue += closeQty * entry;
      b.exitValue += closeQty * price;
      b.gross += pnl;
      b.fee += fee * share + poolShare;
      buckets.set(key, b);

      s.pos += Math.sign(q) * closeQty;
      rest -= closeQty;
      if (flat(s.pos, s.scale)) { s.pos = 0; s.pool = 0; }
      if (!flat(rest, s.scale)) {
        // One fill closed the position and opened the other way (one-way mode)
        s.pos = Math.sign(q) * rest;
        s.openedAt = f.time; s.exact = true; s.pool = fee * (1 - share); s.life = `${f.positionSide}:${f.time}:${f.id}`;
      }
    } else {
      if (flat(s.pos, s.scale)) { s.pos = 0; s.openedAt = f.time; s.exact = true; s.pool = 0; s.life = `${f.positionSide}:${f.time}:${f.id}`; }
      s.pos += q;
      s.pool += fee;
    }
  }

  const closed = [...buckets.values()]
    .filter(b => b.closedAt >= windowStart && b.qty > 0)
    .map(b => ({
      id: b.id, symbol: b.symbol, side: b.side, idx: b.idx, closedAt: b.closedAt,
      entryValue: b.entryValue, exitValue: b.exitValue,
      avgEntry: b.entryValue / b.qty, avgExit: b.exitValue / b.qty,
      netPnl: b.gross - b.fee,
      mergeRef: b.mergeRef,
    }));
  return { closed, state };
}

async function snapshot({ lookbackDays } = {}) {
  const now = Date.now();
  const days = Math.min(Math.max(Math.round(Number(lookbackDays)) || 7, 1), 89);
  const windowStart = now - days * DAY;
  const oldest = now - MAX_HISTORY;

  // Open positions FIRST (the engine relies on that order).
  const risk = await binanceGet('/fapi/v3/positionRisk');
  const positions = (risk || []).filter(p => !flat(parseFloat(p.positionAmt)));

  // Every symbol traded in the window leaves income rows (commission on each
  // fill, realized P&L, funding); open positions are added in case a
  // position was untouched all window.
  const windowIncome = await fetchRange(income({}), windowStart, now);
  const symbols = [...new Set([...windowIncome.map(r => r.symbol), ...positions.map(p => p.symbol)].filter(Boolean))];

  const perSymbol = await mapLimit(symbols, 3, async symbol => {
    const mine = positions.filter(p => p.symbol === symbol);
    const nowBySide = new Map(mine.map(p => [p.positionSide, signedAmt(p)]));
    let from = windowStart;
    let fills = await fetchRange(userTrades(symbol), from, now);
    // Walk back until every side was flat at `from`, so each close is matched
    // to the position (and fees) it really belongs to.
    const scale = () => Math.max(0, ...fills.map(f => Math.abs(signedQty(f))), ...[...nowBySide.values()].map(Math.abs));
    while (from > oldest && [...positionsBefore(fills, nowBySide).values()].some(v => !flat(v, scale()))) {
      const earlier = Math.max(oldest, from - CHUNK);
      fills = [...await fetchRange(userTrades(symbol), earlier, from - 1), ...fills];
      from = earlier;
    }
    const fundings = windowIncome.filter(r => r.symbol === symbol && r.incomeType === 'FUNDING_FEE');
    if (from < windowStart) {
      fundings.unshift(...await fetchRange(income({ symbol, incomeType: 'FUNDING_FEE' }), from, windowStart - 1));
    }
    fills.sort((a, b) => a.time - b.time || a.id - b.id);
    const { closed, state } = replay(symbol, fills, fundings, positionsBefore(fills, nowBySide), from, windowStart);

    const open = mine.map(p => {
      const amt = signedAmt(p), avgPrice = parseFloat(p.entryPrice);
      const s = state.get(p.positionSide);
      // The replay must land on what Binance reports; if it doesn't (a fill
      // not visible yet), the open time is only a lower bound.
      const agrees = s && !flat(s.pos) && flat(s.pos - amt, amt);
      return {
        symbol, side: amt > 0 ? 'Long' : 'Short', idx: p.positionSide,
        qty: Math.abs(amt), notional: Math.abs(amt) * avgPrice, avgPrice,
        openedAt: agrees ? s.openedAt : from,
        openedAtExact: !!(agrees && s.exact),
      };
    });
    return { open, closed };
  });

  return {
    open: perSymbol.flatMap(r => r.open),
    closed: perSymbol.flatMap(r => r.closed),
  };
}

module.exports = {
  id: 'binance',
  name: 'Binance',
  linked: () => !!(envKey('BINANCE_API_KEY') && envKey('BINANCE_API_SECRET')),
  snapshot,
  binanceGet,
  replay, // exported for tests
};
