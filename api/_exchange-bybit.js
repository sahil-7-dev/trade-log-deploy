// ═══════════════════════════════════════════════════════════════════════════
// Bybit adapter (USDT perpetuals): reads open positions and the closed-P&L
// list from the Bybit v5 API and hands them to the sync engine in its common
// shape (see _exchange-engine.js). Keys: BYBIT_API_KEY / BYBIT_API_SECRET.
// ═══════════════════════════════════════════════════════════════════════════

const crypto = require('crypto');
const { envKey } = require('./_exchange-engine');

const BYBIT_BASE = 'https://api.bybit.com';
const RECV_WINDOW = '5000';

function signBybit(queryString, secret, timestamp, apiKey) {
  const payload = timestamp + apiKey + RECV_WINDOW + queryString;
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

async function bybitGet(path, queryParams) {
  const apiKey = envKey('BYBIT_API_KEY');
  const apiSecret = envKey('BYBIT_API_SECRET');
  if (!apiKey || !apiSecret) {
    throw new Error('BYBIT_API_KEY / BYBIT_API_SECRET not configured on the server');
  }

  const timestamp = Date.now().toString();
  const query = new URLSearchParams(queryParams).toString();
  const signature = signBybit(query, apiSecret, timestamp, apiKey);

  const res = await fetch(`${BYBIT_BASE}${path}?${query}`, {
    headers: {
      'X-BAPI-API-KEY': apiKey,
      'X-BAPI-SIGN': signature,
      'X-BAPI-TIMESTAMP': timestamp,
      'X-BAPI-RECV-WINDOW': RECV_WINDOW,
    },
  });

  if (!res.ok) throw new Error(`Bybit API error: ${res.status}`);
  const data = await res.json();
  if (data.retCode !== 0) throw new Error(`Bybit API rejected request: ${data.retMsg || data.retCode}`);
  return data.result;
}

// position/list's "side" is the position's own direction (Buy = Long).
// closed-pnl's "side" is the order that CLOSED it — closing a Long means
// placing a Sell order, so "Sell" there means the position was Long.
const positionSide = side => side === 'Buy' ? 'Long' : 'Short';
const closedPositionSide = closingSide => closingSide === 'Buy' ? 'Short' : 'Long';

async function snapshot() {
  // Open positions FIRST (the engine relies on that order).
  const openResult = await bybitGet('/v5/position/list', { category: 'linear', settleCoin: 'USDT' });
  const open = (openResult.list || [])
    .filter(p => p.size && parseFloat(p.size) !== 0) // Bybit can list zero-size/flat entries here
    .map(p => ({
      symbol: p.symbol,
      side: positionSide(p.side),
      idx: String(p.positionIdx || '0'),
      qty: parseFloat(p.size),
      notional: parseFloat(p.positionValue),
      avgPrice: parseFloat(p.avgPrice),
      openedAt: parseInt(p.createdTime, 10),
      openedAtExact: true,
    }));

  // The 50 most recent closes (Bybit's own window); the engine skips the ones
  // already in the journal.
  const closedResult = await bybitGet('/v5/position/closed-pnl', { category: 'linear', limit: '50' });
  const closed = (closedResult.list || []).map(t => ({
    id: t.orderId,
    symbol: t.symbol,
    side: closedPositionSide(t.side),
    idx: String(t.positionIdx || '0'),
    closedAt: parseInt(t.updatedTime, 10),
    entryValue: parseFloat(t.cumEntryValue),
    exitValue: parseFloat(t.cumExitValue),
    avgEntry: parseFloat(t.avgEntryPrice),
    avgExit: parseFloat(t.avgExitPrice),
    netPnl: parseFloat(t.closedPnl), // Bybit's closedPnl is net of trading + funding fees
    mergeRef: t.avgEntryPrice,       // every close of one position reports the same entry
  }));

  return { open, closed };
}

module.exports = {
  id: 'bybit',
  name: 'Bybit',
  linked: () => !!(envKey('BYBIT_API_KEY') && envKey('BYBIT_API_SECRET')),
  snapshot,
  bybitGet,
};
