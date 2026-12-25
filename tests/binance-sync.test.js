// Binance sync tests: simulates the Binance USDⓈ-M API (with its real limits:
// 7-day windows, 1000-row pages, 3 months of history) and Supabase in memory,
// and runs the sync engine with the Binance adapter through opens, partial and
// final closes, fees + funding, flips, hedge mode, old positions and paging.
// Run: npm test
const assert = require('assert');
process.env.BINANCE_API_KEY = 'k';
process.env.BINANCE_API_SECRET = 's';
const { syncExchange } = require('../api/_exchange-engine');
const binance = require('../api/_exchange-binance');

const DAY = 86400e3;
const NOW = Date.now();
let bn, nextFill, nextOrder, requests;
function reset() {
  bn = { positions: [], fills: [], income: [] };
  rows = []; nextId = 1; nextFill = 1; nextOrder = 1; requests = [];
}

// One fill, plus the income rows Binance writes for it (commission, P&L)
function fill(symbol, side, qty, price, time, { pnl = 0, fee = 0, orderId, positionSide = 'BOTH', asset = 'USDT' } = {}) {
  const f = { id: nextFill++, orderId: orderId || nextOrder++, symbol, side, qty: String(qty), price: String(price),
    realizedPnl: String(pnl), commission: String(fee), commissionAsset: asset, positionSide, time };
  bn.fills.push(f);
  bn.income.push({ symbol, incomeType: 'COMMISSION', income: String(-fee), asset, time, tranId: f.id * 10 });
  if (pnl) bn.income.push({ symbol, incomeType: 'REALIZED_PNL', income: String(pnl), asset: 'USDT', time, tranId: f.id * 10 + 1 });
  return f;
}
const funding = (symbol, amount, time) => bn.income.push({ symbol, incomeType: 'FUNDING_FEE', income: String(amount), asset: 'USDT', time, tranId: 900000 + bn.income.length });
const position = (symbol, amt, entry, positionSide = 'BOTH') => ({ symbol, positionAmt: String(amt), entryPrice: String(entry), positionSide });

global.fetch = async (url, opts) => {
  const u = new URL(url);
  const q = Object.fromEntries(u.searchParams);
  requests.push({ path: u.pathname, q });
  assert.ok(opts.headers['X-MBX-APIKEY'] === 'k' && q.signature && q.timestamp, 'signed request');
  const s = Number(q.startTime), e = Number(q.endTime);
  const inRange = r => (!q.startTime || r.time >= s) && (!q.endTime || r.time <= e);
  const page = list => list.sort((a, b) => a.time - b.time).slice(0, Number(q.limit) || 500);
  let body;
  if (u.pathname === '/fapi/v3/positionRisk') body = bn.positions;
  else if (u.pathname === '/fapi/v1/userTrades') {
    assert.ok(e - s <= 7 * DAY, 'userTrades window must be ≤ 7 days');
    assert.ok(s >= NOW - 90 * DAY, 'userTrades only keeps 3 months');
    body = page(bn.fills.filter(f => f.symbol === q.symbol && inRange(f)));
  } else if (u.pathname === '/fapi/v1/income') {
    body = page(bn.income.filter(r => inRange(r) && (!q.symbol || r.symbol === q.symbol) && (!q.incomeType || r.incomeType === q.incomeType)));
  } else throw new Error('unexpected ' + u.pathname);
  return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(body)) };
};

// In-memory Supabase (same as the Bybit tests)
let rows = [], nextId = 1;
const pnl = r => r.exit == null ? 0 : (r.dir === 'Long' ? (r.exit - r.entry) : (r.entry - r.exit)) / r.entry * r.size;
function parse(path) {
  const q = new URLSearchParams(path.split('?')[1]);
  return Object.fromEntries([...q].filter(([k]) => k !== 'select' && k !== 'on_conflict'));
}
function match(row, filters) {
  return Object.entries(filters).every(([k, v]) => {
    if (v.startsWith('eq.')) return String(row[k]) === v.slice(3);
    if (v.startsWith('like.')) {
      const re = new RegExp('^' + v.slice(5).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      return row[k] != null && re.test(row[k]);
    }
    throw new Error('unsupported filter ' + v);
  });
}
async function dbFetch(method, path, body) {
  const f = parse(path);
  if (method === 'GET') return rows.filter(r => match(r, f)).map(r => ({ ...r }));
  if (method === 'PATCH') { rows.filter(r => match(r, f)).forEach(r => Object.assign(r, body)); return []; }
  if (method === 'POST') {
    for (const b of body) {
      const dup = rows.find(r => r.user_id === b.user_id && r.external_id === b.external_id);
      if (dup) Object.assign(dup, b);
      else rows.push({ id: String(nextId++), created_at: new Date(NOW).toISOString(), notes: null, closes: [], ...b });
    }
    return null;
  }
}
const sync = (opts = {}) => syncExchange(binance, dbFetch, 'u1', opts);
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 0.011, `${msg}: ${a} ≠ ${b}`);

(async () => {
  // 1. Long opens → one Open row; partial close; funding; final close → same row
  reset();
  const tOpen = NOW - 2 * DAY;
  fill('BTCUSDT', 'BUY', 0.1, 60000, tOpen, { fee: 2.4 });
  bn.positions = [position('BTCUSDT', 0.1, 60000)];
  await sync();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].external_id, 'binance-open:BTCUSDT:Buy:BOTH');
  assert.strictEqual(rows[0].source, 'binance');
  assert.strictEqual(rows[0].dir, 'Long');
  assert.strictEqual(rows[0].entry, 60000);
  assert.strictEqual(rows[0].size, 6000);
  assert.strictEqual(rows[0].opened_at, new Date(tOpen).toISOString());
  rows[0].notes = 'my setup';
  console.log('✓ open long → one tracked Open row with the exact open time');

  funding('BTCUSDT', -3, NOW - 1.5 * DAY);
  fill('BTCUSDT', 'SELL', 0.04, 61000, NOW - DAY, { pnl: 40, fee: 1.22 });
  bn.positions = [position('BTCUSDT', 0.06, 60000)];
  for (let i = 0; i < 3; i++) await sync();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].exit, null, 'partial close keeps it Open');
  assert.strictEqual(rows[0].size, 3600);
  assert.strictEqual(rows[0].original_size, 6000);
  assert.strictEqual(rows[0].closes.length, 1);
  assert.strictEqual(rows[0].closes[0].pnl, 40);
  near(rows[0].closes[0].fee, 1.22 + (2.4 + 3) * 0.4, 'partial close fee = own commission + 40% of opening fee + funding');
  console.log('✓ partial close → same Open row, fee includes its share of opening fee + funding, survives re-syncs');

  fill('BTCUSDT', 'SELL', 0.06, 62000, NOW - 0.5 * DAY, { pnl: 120, fee: 1.86 });
  bn.positions = [];
  await sync(); await sync();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].exit, 61600, 'blended exit: 0.04 @61000 + 0.06 @62000');
  assert.strictEqual(rows[0].size, 6000);
  near(pnl(rows[0]), 160, 'gross P&L');
  near(rows[0].fees, 2.4 + 1.22 + 1.86 + 3, 'every fee and the funding counted exactly once');
  assert.ok(rows[0].external_id.startsWith('binance-closed:BTCUSDT-'));
  assert.ok(rows[0].notes.startsWith('my setup\nSynced from Binance'), 'user notes kept');
  console.log('✓ final close → same row closed, blended exit, all fees + funding counted once');

  // 2. Short opened and closed (in 2 parts) entirely between syncs → one trade
  reset();
  fill('ETHUSDT', 'SELL', 1, 3000, NOW - 3 * DAY, { fee: 1.5 });
  fill('ETHUSDT', 'BUY', 0.5, 2900, NOW - 2 * DAY, { pnl: 50, fee: 0.725 });
  fill('ETHUSDT', 'BUY', 0.5, 2800, NOW - DAY, { pnl: 100, fee: 0.7 });
  await sync(); await sync();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].dir, 'Short');
  assert.strictEqual(rows[0].entry, 3000);
  assert.strictEqual(rows[0].exit, 2850);
  assert.strictEqual(rows[0].size, 3000);
  assert.strictEqual(rows[0].closes.length, 2);
  near(rows[0].fees, 2.925, 'fees');
  near(pnl(rows[0]), 150, 'P&L');
  console.log('✓ short opened + closed in two parts between syncs → one merged closed trade');

  // 3. One fill that closes a long AND opens a short (one-way mode flip)
  reset();
  fill('SOLUSDT', 'BUY', 10, 100, NOW - 2 * DAY, { fee: 1 });
  const flip = fill('SOLUSDT', 'SELL', 15, 110, NOW - DAY, { pnl: 100, fee: 1.65 });
  bn.positions = [position('SOLUSDT', -5, 110)];
  await sync();
  const closedLong = rows.find(r => r.dir === 'Long');
  const openShort = rows.find(r => r.dir === 'Short');
  assert.ok(closedLong && closedLong.exit === 110 && closedLong.entry === 100 && closedLong.size === 1000);
  near(closedLong.fees, 1 + 1.65 * 10 / 15, 'closed part pays its share of the flip fill');
  assert.ok(openShort && openShort.exit === null && openShort.entry === 110 && openShort.size === 550);
  assert.strictEqual(openShort.opened_at, new Date(flip.time).toISOString(), 'new short opened at the flip');
  console.log('✓ flip fill → closed long + new open short, fee split by quantity');

  // 4. Hedge mode: a long and a short on the same symbol at once
  reset();
  fill('ETHUSDT', 'BUY', 1, 3000, NOW - DAY, { positionSide: 'LONG', fee: 1.2 });
  fill('ETHUSDT', 'SELL', 2, 3100, NOW - DAY + 1000, { positionSide: 'SHORT', fee: 2.4 });
  bn.positions = [position('ETHUSDT', 1, 3000, 'LONG'), position('ETHUSDT', -2, 3100, 'SHORT')];
  await sync();
  assert.ok(rows.find(r => r.external_id === 'binance-open:ETHUSDT:Buy:LONG' && r.size === 3000));
  assert.ok(rows.find(r => r.external_id === 'binance-open:ETHUSDT:Sell:SHORT' && r.size === 6200));
  fill('ETHUSDT', 'SELL', 1, 3200, NOW - 1000, { positionSide: 'LONG', pnl: 200, fee: 1.28 });
  bn.positions = [position('ETHUSDT', -2, 3100, 'SHORT')];
  await sync();
  const hedgeLong = rows.find(r => r.dir === 'Long');
  assert.ok(hedgeLong.exit === 3200 && rows.find(r => r.dir === 'Short').exit === null, 'closing the long leaves the short open');
  console.log('✓ hedge mode: long and short tracked separately');

  // 5. Position opened 20 days ago (before the 7-day window) → walk back to find the open
  reset();
  const tOld = NOW - 20 * DAY;
  fill('XRPUSDT', 'BUY', 1000, 0.5, tOld, { fee: 0.2 });
  fill('XRPUSDT', 'SELL', 400, 0.6, NOW - DAY, { pnl: 40, fee: 0.1 });
  bn.positions = [position('XRPUSDT', 600, 0.5)];
  await sync();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].opened_at, new Date(tOld).toISOString(), 'open found 20 days back');
  assert.strictEqual(rows[0].original_size, 500, 'full original size, before the partial close');
  assert.strictEqual(rows[0].size, 300);
  near(rows[0].closes[0].fee, 0.1 + 0.2 * 0.4, 'opening fee share found too');
  console.log('✓ position opened before the window: older fills fetched in ≤7-day steps');

  // 6. More fills than one page returns → windows split, nothing missed
  reset();
  const t6 = NOW - 3 * DAY;
  for (let i = 0; i < 1500; i++) fill('DOGEUSDT', 'BUY', 10, 0.1, t6 + i * 1000, { fee: 0.001 });
  bn.positions = [position('DOGEUSDT', 15000, 0.1)];
  await sync();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].opened_at, new Date(t6).toISOString(), 'first of 1,500 fills found');
  assert.strictEqual(rows[0].size, 1500);
  console.log('✓ 1,500 fills (more than a page) → split requests, every fill seen');

  // 7. lookbackDays: a close 30 days ago only comes in when asked for
  reset();
  fill('ADAUSDT', 'BUY', 100, 1, NOW - 31 * DAY, { fee: 0.04 });
  fill('ADAUSDT', 'SELL', 100, 1.2, NOW - 30 * DAY, { pnl: 20, fee: 0.05 });
  await sync();
  assert.strictEqual(rows.length, 0, 'default 7 days: not imported');
  await sync({ lookbackDays: 90 });
  assert.strictEqual(rows.length, 1);
  near(pnl(rows[0]), 20, 'P&L');
  assert.ok(requests.filter(r => r.path === '/fapi/v1/userTrades').every(r => Number(r.q.endTime) - Number(r.q.startTime) <= 7 * DAY));
  console.log('✓ 90-day history import brings in older closes, still in ≤7-day requests');

  // 8. Fees paid in BNB count as $0 (no USDT value) and don't break the P&L
  reset();
  fill('BNBUSDT', 'BUY', 1, 600, NOW - 2 * DAY, { fee: 0.0004, asset: 'BNB' });
  fill('BNBUSDT', 'SELL', 1, 630, NOW - DAY, { pnl: 30, fee: 0.0004, asset: 'BNB' });
  await sync();
  assert.strictEqual(rows[0].fees, 0);
  near(pnl(rows[0]), 30, 'P&L');
  console.log('✓ BNB-paid fees counted as $0, P&L intact');

  console.log('\nALL BINANCE SYNC TESTS PASSED');
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
